// The detection rules, kept free of I/O so they can be tested: which headlines to watch, which
// stocks are worth watching, and when a stock's move after a headline becomes an alert.
//
// Two kinds of alert:
// - Intraday: news while the market is open. The price when the headline arrives is the starting
//   point; a move of MOVE_PCT from it, held for CONFIRM_TICKS checks, is an alert.
// - Pre-open: news from while the market was closed. The stock may already have gapped, so the first
//   minutes after the open form an opening range; a break above its high or below its low, held for
//   CONFIRM_TICKS checks, is an alert.
import type { Config } from "./config.ts";
import { nyDate } from "./time.ts";
import { classifyOrigin } from "./origin.ts";
import { categorize } from "./category.ts";

export type NewsItem = {
  id: number;
  headline: string;
  summary: string;
  url: string;
  source: string;
  author?: string;
  symbols: string[];
  createdAt: string; // ISO
};

type Tracking = {
  symbol: string;
  news: NewsItem;
  /** When we received the headline (ms). */
  seenAt: number;
  /** Consecutive checks beyond the trigger, in the same direction. */
  hits: number;
  direction: 1 | -1 | 0;
  lastPrice?: number;
};

export type Watch = Tracking & {
  /** Price when the headline arrived: the first fresh trade we see after it. */
  baseline?: number;
  /** IEX day volume when the baseline was taken, to measure volume since the headline. */
  baseVolume?: number;
  baseAt?: number;
};

export type GapWatch = Tracking & {
  /** When this watch stops (earnings gaps are watched longer than other pre-open news). */
  endAt?: number;
  /** How many headlines about this stock came out while the market was closed. */
  newsCount: number;
  prevClose?: number;
  open?: number;
  rangeHigh?: number;
  rangeLow?: number;
  rangeVolume?: number;
  /** Set once a price inside the opening range has been seen; only breaks after that count. */
  armed?: boolean;
  /** One of the headlines since the last close was an earnings report or guidance. */
  earnings?: boolean;
};

const US_TICKER = /^[A-Z]{1,5}(\.[A-Z])?$/;

/** Every US ticker a headline is tagged with. */
export const usTickers = (news: NewsItem) => [...new Set(news.symbols.map((s) => s.toUpperCase()))].filter((s) => US_TICKER.test(s));

// Articles that don't explain a move: call transcripts, comparisons, explainers, data roundups.
const NOT_NEWS =
  /\b(transcript|earnings call|conference call|performance comparison|competitors in|in focus|stocks to watch|market (wrap|recap|update)|(unusual )?options activity|whale|short interest|technical analysis|price (prediction|forecast)|p\/e ratio|insights? into|analyzing|a look at|peeling back|deep dive|here'?s how much|if you invested|\d+ (stocks|etfs)|what to expect|earnings preview|ahead of earnings|key takeaways)\b/i;
export const isNotNews = (headline: string) => NOT_NEWS.test(headline);

/** The US tickers a headline is about, or [] for roundups tagged with too many and for non-news articles. */
export function tickersOf(news: NewsItem, cfg: Pick<Config, "maxSymbolsPerHeadline">): string[] {
  if (isNotNews(news.headline)) return [];
  const syms = usTickers(news);
  return syms.length > cfg.maxSymbolsPerHeadline ? [] : syms;
}

/** Tickers to watch for a headline that just arrived during the session, or [] to ignore it. */
export function symbolsToWatch(news: NewsItem, now: number, cfg: Pick<Config, "maxSymbolsPerHeadline"> & { skipReactive?: boolean }): string[] {
  // The stream replays a little history on connect; only act on fresh news.
  const age = now - Date.parse(news.createdAt);
  if (!(age < 10 * 60_000)) return [];
  // A reactive article ("X stock hits 52-week high after...") reports a move that already happened.
  if (cfg.skipReactive && classifyOrigin(news) === "Reactive (after the move)") return [];
  return tickersOf(news, cfg);
}

/** An earnings report or guidance update (the catalyst the earnings strategy trades). */
// Previews mention earnings without reporting any ("Snowflake ... Ahead of Earnings").
const EARNINGS_PREVIEW = /\b(ahead of|preview|to report|will report|set to report|scheduled to report|earnings date|what to (watch|expect))\b/i;
export const isEarningsNews = (n: Pick<NewsItem, "headline" | "summary">) =>
  !EARNINGS_PREVIEW.test(n.headline) && ["Earnings", "Guidance"].includes(categorize(n.headline, n.summary));

/** Whether to trade against this alert's move (see Config.fadeIntradayUp / fadeEarningsUp). */
export function shouldFade(a: { kind: string; direction: number; category: string }, cfg: Pick<Config, "fadeIntradayUp" | "fadeEarningsUp">): boolean {
  if (a.direction <= 0) return false;
  if (a.kind === "intraday") return cfg.fadeIntradayUp;
  return a.kind === "preopen" && a.category === "Earnings" && cfg.fadeEarningsUp;
}

/**
 * Latest headline and headline count per ticker, for news published while the market was closed.
 * When one of them is an earnings report or guidance, that's the headline kept and `earnings` is set.
 */
export function preOpenNews(
  items: NewsItem[],
  cfg: Pick<Config, "maxSymbolsPerHeadline">,
): Map<string, { news: NewsItem; count: number; earnings: boolean }> {
  const out = new Map<string, { news: NewsItem; count: number; earnings: boolean }>();
  for (const n of items) {
    const e = isEarningsNews(n);
    for (const s of tickersOf(n, cfg)) {
      const prev = out.get(s);
      if (!prev) {
        out.set(s, { news: n, count: 1, earnings: e });
        continue;
      }
      // Prefer the latest earnings headline, else the latest headline.
      const better = e !== prev.earnings ? e : n.createdAt >= prev.news.createdAt;
      out.set(s, { news: better ? n : prev.news, count: prev.count + 1, earnings: prev.earnings || e });
    }
  }
  return out;
}

export type Snapshot = {
  price: number;
  /** Time of the latest trade (ms). */
  tradeAt: number;
  /** Previous day's close × volume on IEX. */
  prevDollarVolume: number;
  prevClose: number | null;
  /** Shares traded today / yesterday on IEX. */
  dayVolume: number | null;
  prevVolume: number | null;
  /** Yesterday's (high - low) / close. */
  prevRange: number | null;
};

/** Why a stock shouldn't be watched, or null if it should. */
export function rejectReason(s: Snapshot, cfg: Pick<Config, "minPrice" | "minIexDollarVolume">): string | null {
  if (!(s.price >= cfg.minPrice)) return `price under $${cfg.minPrice}`;
  if (!(s.prevDollarVolume >= cfg.minIexDollarVolume)) return "too thinly traded";
  return null;
}

export type Verdict = "wait" | "alert" | "expire";

/** Count a check that is past the trigger in direction `dir` (0 = not past it). */
function countHit(w: Tracking, dir: 1 | -1 | 0, confirmTicks: number): Verdict {
  if (dir !== 0 && dir === w.direction) w.hits++;
  else w.hits = dir === 0 ? 0 : 1;
  w.direction = dir;
  return w.hits >= confirmTicks ? "alert" : "wait";
}

// Ignore stale prices (halts, illiquid names, outside trading hours).
const isStale = (s: Snapshot, now: number) => now - s.tradeAt > 5 * 60_000;

/** The move an intraday alert needs: MOVE_PCT, or a quarter of yesterday's range if that's bigger. */
export const moveThreshold = (s: Pick<Snapshot, "prevRange">, cfg: Pick<Config, "movePct" | "rangeFraction">) =>
  Math.max(cfg.movePct, (s.prevRange ?? 0) * cfg.rangeFraction);

/**
 * Volume since the headline relative to the stock's normal pace (yesterday's IEX volume spread over
 * the 390-minute session). Null when there isn't the data to tell.
 */
export function volumeRatio(w: Pick<Watch, "baseVolume" | "baseAt">, s: Pick<Snapshot, "dayVolume" | "prevVolume">, now: number): number | null {
  if (w.baseVolume == null || w.baseAt == null || s.dayVolume == null || !s.prevVolume) return null;
  const minutes = Math.max(1, (now - w.baseAt) / 60_000);
  return (s.dayVolume - w.baseVolume) / ((s.prevVolume / 390) * minutes);
}

/**
 * Checks a move must hold for: CONFIRM_TICKS, or `thinConfirmSeconds` worth of checks for thinly
 * traded stocks, where a single sweep of the book can print far from the real price (CABO).
 */
export function confirmChecks(s: Pick<Snapshot, "prevDollarVolume">, cfg: Pick<Config, "confirmTicks"> & Partial<Pick<Config, "thinDollarVolume" | "thinConfirmSeconds" | "pollSeconds">>): number {
  if (!cfg.thinDollarVolume || !cfg.thinConfirmSeconds || !(s.prevDollarVolume < cfg.thinDollarVolume)) return cfg.confirmTicks;
  return Math.max(cfg.confirmTicks, Math.ceil(cfg.thinConfirmSeconds / (cfg.pollSeconds || 5)));
}

/** Advance an intraday watch with a new price. Mutates the watch. */
export function evaluate(
  w: Watch,
  s: Snapshot,
  now: number,
  cfg: Pick<Config, "movePct" | "confirmTicks" | "watchMinutes"> &
    Partial<Pick<Config, "rangeFraction" | "minVolumeRatio" | "minDollarsSinceNews" | "thinDollarVolume" | "thinConfirmSeconds" | "pollSeconds">>,
): Verdict {
  if (now - w.seenAt > cfg.watchMinutes * 60_000) return "expire";
  if (isStale(s, now)) return "wait";
  if (w.baseline === undefined) {
    w.baseline = s.price;
    w.baseVolume = s.dayVolume ?? undefined;
    w.baseAt = now;
    return "wait";
  }
  w.lastPrice = s.price;
  const move = s.price / w.baseline - 1;
  const bigEnough = Math.abs(move) >= moveThreshold(s, { movePct: cfg.movePct, rangeFraction: cfg.rangeFraction ?? 0 });
  // A news-driven move comes with a burst of trading; without one it's ordinary noise.
  const ratio = volumeRatio(w, s, now);
  const paceOk = !cfg.minVolumeRatio || ratio == null || ratio >= cfg.minVolumeRatio;
  // ...and a real amount of it: 900 shares can be "2x normal" on a stock that barely trades (CABO).
  const since = w.baseVolume != null && s.dayVolume != null ? (s.dayVolume - w.baseVolume) * s.price : null;
  const dollarsOk = !cfg.minDollarsSinceNews || since == null || since >= cfg.minDollarsSinceNews;
  return countHit(w, bigEnough && paceOk && dollarsOk ? (move > 0 ? 1 : -1) : 0, confirmChecks(s, cfg));
}

/** Advance a pre-open watch once its opening range is set. Mutates the watch. */
export function evaluateBreakout(g: GapWatch, s: Snapshot, now: number, endAt: number, cfg: Pick<Config, "confirmTicks" | "breakoutBuffer">): Verdict {
  if (now > endAt) return "expire";
  if (g.rangeHigh === undefined || g.rangeLow === undefined || isStale(s, now)) return "wait";
  g.lastPrice = s.price;
  let dir: 1 | -1 | 0 = s.price > g.rangeHigh * (1 + cfg.breakoutBuffer) ? 1 : s.price < g.rangeLow * (1 - cfg.breakoutBuffer) ? -1 : 0;
  // Only a break in the gap's direction is the news continuing; the other way is the gap fading.
  if (g.open && g.prevClose && Math.sign(g.open - g.prevClose) !== dir) dir = 0;
  // A stock already outside its range when we first look (e.g. the monitor started late) hasn't
  // broken out in front of us: wait until it trades back inside, then count a fresh break.
  if (!g.armed) {
    if (dir === 0) g.armed = true;
    return "wait";
  }
  return countHit(g, dir, cfg.confirmTicks);
}

/** Open, high, low and volume of the opening range from its 1-minute bars. */
export function openingRange(bars: { o: number; h: number; l: number; v: number }[]) {
  if (bars.length === 0) return null;
  return {
    open: bars[0].o,
    high: Math.max(...bars.map((b) => b.h)),
    low: Math.min(...bars.map((b) => b.l)),
    volume: bars.reduce((s, b) => s + b.v, 0),
  };
}

/** Return in the direction of the alert: positive means riding the move would have made money. */
export function rideReturn(direction: number, from: number | null, to: number | null): number | null {
  if (from == null || to == null || !(from > 0)) return null;
  return direction * (to / from - 1);
}

/**
 * What to do with an open paper trade now (call only while the market is open):
 * - "now": close at market. It was opened on an earlier day and missed its close, or its fixed
 *   `holdMinutes` are up, or it's too late for a market-on-close order (under 2 minutes left).
 * - "moc": send a market-on-close order, `mocLeadMinutes` before the close, so it exits at the
 *   official closing price.
 * - "wait": keep holding.
 */
export function exitPlan(openedAt: number, now: number, closeAt: number, holdMinutes: number, mocLeadMinutes: number): "now" | "moc" | "wait" {
  if (nyDate(openedAt) !== nyDate(now)) return "now";
  if (holdMinutes > 0 && now - openedAt >= holdMinutes * 60_000) return "now";
  if (mocLeadMinutes > 0 && closeAt - now <= mocLeadMinutes * 60_000) return closeAt - now < 2 * 60_000 ? "now" : "moc";
  if (closeAt - now < 5 * 60_000) return "now";
  return "wait";
}

/** Why an alert shouldn't be paper-traded, or null to trade it. */
export function tradeBlock(
  a: { kind: string; baseline: number; prevClose: number | null },
  now: number,
  closeAt: number,
  cfg: Pick<Config, "tradeCutoffMinutes" | "maxDayMoveToTrade">,
): string | null {
  if (closeAt - now < cfg.tradeCutoffMinutes * 60_000) return `after the cutoff (${cfg.tradeCutoffMinutes} min before the close)`;
  // A stock already far off the previous close is stretched: thin books and violent snap-backs (CABO, −25% when the news hit).
  if (a.kind === "intraday" && a.prevClose && cfg.maxDayMoveToTrade > 0) {
    const day = a.baseline / a.prevClose - 1;
    if (Math.abs(day) >= cfg.maxDayMoveToTrade) return `already ${day > 0 ? "+" : "−"}${Math.abs(day * 100).toFixed(0)}% on the day`;
  }
  return null;
}

/** Limit price for an entry: `slippage` past the alert price, in whole cents (sub-penny below $1). */
export function entryLimit(price: number, direction: number, slippage: number): number {
  const p = price * (1 + Math.sign(direction) * slippage);
  const tick = price >= 1 ? 100 : 10_000;
  return (direction > 0 ? Math.floor(p * tick) : Math.ceil(p * tick)) / tick;
}

/**
 * Safety cap against bursts (a bug, a market-wide shock): given the times of today's emailed/traded
 * alerts, whether another one now would exceed the limits.
 */
export function overAlertLimit(sentToday: number[], now: number, cfg: Pick<Config, "maxAlertsPer5Min" | "maxAlertsPerDay">): string | null {
  if (sentToday.length >= cfg.maxAlertsPerDay) return `daily limit of ${cfg.maxAlertsPerDay} alerts reached`;
  if (sentToday.filter((t) => now - t < 5 * 60_000).length >= cfg.maxAlertsPer5Min) return `limit of ${cfg.maxAlertsPer5Min} alerts per 5 minutes reached`;
  return null;
}
