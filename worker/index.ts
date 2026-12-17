// The always-on listener (runs on Railway): Alpaca's live news stream in, price checks every few
// seconds on the stocks in the news, an email and a paper trade when one moves, and follow-up on
// fills and results. News from while the market is closed is picked up at the open and traded on a
// break of the opening range. Run with: npm run worker
import { loadConfig } from "../lib/config.ts";
import {
  asset,
  bars,
  barsMulti,
  calendar,
  clock,
  closePosition,
  closeAllPositions,
  positions as listPositions,
  credentials,
  getOrder,
  mostActives,
  movers,
  newsBetween,
  newsSince,
  NEWS_STREAM,
  alpacaAuth,
  noteAuth,
  placeCloseOrder,
  placeEntryOrder,
  position,
  snapshots,
  sp500,
  toNewsItem,
  type Clock,
} from "../lib/alpaca.ts";
import {
  evaluate,
  evaluateBreakout,
  openingRange,
  preOpenNews,
  rejectReason,
  shouldFade,
  entryLimit,
  exitPlan,
  tradeBlock,
  symbolsToWatch,
  usTickers,
  isNotNews,
  overAlertLimit,
  type GapWatch,
  type NewsItem,
  type Snapshot,
  type Watch,
} from "../lib/detect.ts";
import { categorize } from "../lib/category.ts";
import { classifyOrigin } from "../lib/origin.ts";
import { nyDate, nyToUtc } from "../lib/time.ts";
import { missReason, type DayLog, type WatchOutcome } from "../lib/misses.ts";
import {
  insertAlert,
  lastAlertTimes,
  migrate,
  pendingAlerts,
  setEntryFill,
  setExitFill,
  setResults,
  setTradeClosed,
  setTradeOpened,
  setTradeStatus,
  upsertMiss,
  alertedOn,
  deleteMiss,
  writeStatus,
  type AlertRow,
  type NewAlert,
} from "../lib/db.ts";
import { sendAlertEmail, sendNoticeEmail } from "../lib/email.ts";
import { likelyMarketHours, openProblems, type Problem } from "../lib/health.ts";
import { nextDayClose, priceAfter, priceAt, resultsDone, sameDayClose } from "../lib/results.ts";

const cfg = loadConfig();
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

type TrackedWatch = Watch & { maxMove?: number; preMove?: number | null };
const watches = new Map<string, TrackedWatch>();

// Every headline and watch for each stock this session, to explain missed moves (see scanMisses).
// Reset at each open and refilled with the news since the previous close.
let dayLog = new Map<string, DayLog>();
const logFor = (symbol: string) => {
  let l = dayLog.get(symbol);
  if (!l) dayLog.set(symbol, (l = { headlines: [], watches: [] }));
  return l;
};
function logHeadline(n: NewsItem) {
  const tickers = usTickers(n);
  const roundup = tickers.length > cfg.maxSymbolsPerHeadline || isNotNews(n.headline);
  const origin = classifyOrigin(n);
  for (const t of tickers) logFor(t).headlines.push({ at: Date.parse(n.createdAt), headline: n.headline, url: n.url, roundup, origin });
}
function logWatch(symbol: string, w: Omit<WatchOutcome, "endedAt"> & { endedAt?: number }) {
  logFor(symbol).watches.push({ ...w, endedAt: w.endedAt ?? Date.now() });
}

// News from while the market was closed, watched from the open.
type TrackedGap = GapWatch & { maxMove?: number };
type OpenSession = { date: string; openAt: number; rangeEnd: number; endAt: number; ranged: boolean; watches: Map<string, TrackedGap> };
let session: OpenSession | null = null;
let sessionDate = "";
let prevCloseAt = 0;
const rejectedUntil = new Map<string, { until: number; reason: string }>();
const seenNews = new Set<number>();
let lastAlertAt: Record<string, number> = {};
let market: Clock | null = null;
let lastNewsAt = new Date();
let pendingCount = 0;

// S&P 500 members, refreshed at each open; tagged on alerts and misses to compare later.
let sp500Set: Set<string> | null = null;
async function loadSp500() {
  try {
    sp500Set = await sp500();
  } catch (e) {
    noteError("S&P 500 list", e);
  }
}
const inSp500 = (symbol: string) => (sp500Set ? sp500Set.has(symbol) : null);

const stats = {
  startedAt: new Date().toISOString(),
  stream: "connecting",
  newsSeen: 0,
  watched: 0,
  rejected: 0,
  alerts: 0,
  preOpenWatched: 0,
  misses: 0,
  missScans: 0,
  lastNewsAt: null as string | null,
  lastError: null as string | null,
  /** Why the news stream last failed to connect (e.g. "406 connection limit exceeded"). */
  streamError: null as string | null,
};

function noteError(where: string, e: unknown) {
  stats.lastError = `${new Date().toISOString()} ${where}: ${e instanceof Error ? e.message : String(e)}`;
  log("ERROR", where, e);
}

// ---------- News in ----------

function onNews(n: NewsItem) {
  lastNewsReceivedAt = Date.now();
  if (seenNews.has(n.id)) return;
  seenNews.add(n.id);
  if (seenNews.size > 5000) seenNews.delete(seenNews.values().next().value!);
  stats.newsSeen++;
  stats.lastNewsAt = n.createdAt;
  if (Date.parse(n.createdAt) > lastNewsAt.getTime()) lastNewsAt = new Date(n.createdAt);
  // While the market is closed, news is collected at the open instead (see setUpOpen).
  if (!market?.is_open) return;
  logHeadline(n);
  const now = Date.now();
  for (const symbol of symbolsToWatch(n, now, cfg)) {
    if (watches.has(symbol) || session?.watches.has(symbol)) continue;
    const rejected = rejectedUntil.get(symbol);
    if (rejected && rejected.until > now) {
      logWatch(symbol, { kind: "intraday", startedAt: now, outcome: `filtered: ${rejected.reason}`, maxMove: null, preMove: null });
      continue;
    }
    if ((lastAlertAt[symbol] ?? 0) > now - cfg.cooldownMinutes * 60_000) {
      logWatch(symbol, { kind: "intraday", startedAt: now, outcome: "cooldown", maxMove: null, preMove: null });
      continue;
    }
    watches.set(symbol, { symbol, news: n, seenAt: now, hits: 0, direction: 0 });
    stats.watched++;
  }
}

function connectNews(attempt = 0) {
  const { key, secret } = credentials();
  const ws = new WebSocket(NEWS_STREAM);
  ws.binaryType = "arraybuffer";
  ws.onmessage = (ev) => {
    const text = typeof ev.data === "string" ? ev.data : Buffer.from(ev.data as ArrayBuffer).toString("utf8");
    let msgs: Record<string, unknown>[];
    try {
      msgs = JSON.parse(text);
    } catch {
      return;
    }
    for (const m of msgs) {
      if (m.T === "success" && m.msg === "authenticated") noteAuth(true);
      if (m.T === "error" && m.code === 402) noteAuth(false, "news stream: auth failed");
      if (m.T === "success" && m.msg === "connected") ws.send(JSON.stringify({ action: "auth", key, secret }));
      else if (m.T === "success" && m.msg === "authenticated") ws.send(JSON.stringify({ action: "subscribe", news: ["*"] }));
      else if (m.T === "subscription") {
        stats.stream = "live";
        stats.streamError = null;
        streamDownSince = null;
        attempt = 0;
        log("news stream live");
        if (market?.is_open) void saveStatus();
      } else if (m.T === "n") onNews(toNewsItem(m as Parameters<typeof toNewsItem>[0]));
      else if (m.T === "error") {
        stats.streamError = `${m.code} ${m.msg}`;
        noteError("news stream", `${m.code} ${m.msg}`);
      }
    }
  };
  ws.onclose = () => {
    const wasLive = stats.stream === "live";
    stats.stream = "reconnecting";
    streamDownSince ??= Date.now();
    if (wasLive && market?.is_open) void saveStatus();
    const delay = Math.min(60_000, 2_000 * 2 ** attempt);
    log(`news stream closed; reconnecting in ${delay / 1000}s`);
    setTimeout(() => connectNews(attempt + 1), delay);
  };
  ws.onerror = () => {}; // onclose follows and reconnects
}

// While the stream is down, poll the news REST endpoint instead.
async function pollNewsFallback() {
  if (stats.stream === "live") return;
  const items = await newsSince(new Date(Math.max(lastNewsAt.getTime(), Date.now() - 10 * 60_000)));
  items.forEach(onNews);
}

// ---------- The open: news from while the market was closed ----------

async function checkSession() {
  if (!market?.is_open) return;
  const now = Date.now();
  const today = nyDate(now);
  if (sessionDate !== today) {
    sessionDate = today;
    sessionSeenAt = now;
    session = null;
    await closeLeftovers().catch((e) => noteError("leftover positions", e));
    await setUpOpen(today, now);
  }
  if (session && !session.ranged && now >= session.rangeEnd) await setRanges(session);
  if (session && now > session.endAt) {
    for (const g of session.watches.values()) endGapWatch(g, "expired");
    session = null;
  }
}

function endGapWatch(g: TrackedGap, outcome: string) {
  const gap = g.prevClose && g.open ? g.open / g.prevClose - 1 : null;
  logWatch(g.symbol, { kind: "preopen", startedAt: g.seenAt, outcome, maxMove: g.maxMove ?? null, preMove: gap });
}

async function setUpOpen(today: string, now: number) {
  dayLog = new Map();
  missRecorded.clear();
  await loadSp500();
  const days = await calendar(nyDate(now - 10 * 86_400_000), today);
  const todayCal = days.find((d) => d.date === today);
  const prev = days.filter((d) => d.date < today).at(-1);
  if (!todayCal || !prev) return;
  const openAt = nyToUtc(today, todayCal.open);
  const endAt = openAt + cfg.openWatchMinutes * 60_000;
  // Earnings gaps can drift all morning (Boeing, Oct 27): watch those until EARNINGS_WATCH_UNTIL, short of the close.
  const earningsEndAt = Math.max(endAt, Math.min(nyToUtc(today, cfg.earningsWatchUntil), nyToUtc(today, todayCal.close) - 30 * 60_000));
  prevCloseAt = nyToUtc(prev.date, prev.close);
  const items = await newsBetween(new Date(prevCloseAt), new Date(openAt));
  items.forEach(logHeadline);
  // Started well after the opening range ended (e.g. a redeploy mid-morning): the range is stale, skip today.
  if (now > openAt + (cfg.openRangeMinutes + 5) * 60_000) {
    log("open: started too late to use today's opening range; pre-open news is only logged");
    return;
  }
  const byTicker = [...preOpenNews(items, cfg)]
    .filter(([sym]) => (lastAlertAt[sym] ?? 0) <= now - cfg.cooldownMinutes * 60_000)
    .sort((x, y) => y[1].count - x[1].count)
    .slice(0, 400);
  const gw = new Map<string, TrackedGap>();
  for (const [symbol, { news, count, earnings }] of byTicker) {
    gw.set(symbol, { symbol, news, newsCount: count, earnings, endAt: earnings ? earningsEndAt : endAt, seenAt: now, hits: 0, direction: 0 });
  }
  const sessionEnd = Math.max(endAt, ...[...gw.values()].map((g) => g.endAt ?? endAt));
  session = { date: today, openAt, rangeEnd: openAt + cfg.openRangeMinutes * 60_000, endAt: sessionEnd, ranged: false, watches: gw };
  stats.preOpenWatched += gw.size;
  log(`open: ${items.length} headlines since the last close, watching ${gw.size} stocks for an opening-range break`);
}

async function setRanges(s: OpenSession) {
  const syms = [...s.watches.keys()];
  s.ranged = true;
  if (syms.length === 0) return;
  const [rangeBars, snaps] = await Promise.all([
    barsMulti(syms, "1Min", new Date(s.openAt), new Date(s.rangeEnd - 1)),
    snapshots(syms),
  ]);
  for (const [sym, g] of s.watches) {
    const r = openingRange(rangeBars[sym] ?? []);
    const snap = snaps[sym];
    const reason = !r || !snap ? "no opening-range data" : rejectReason(snap, cfg);
    if (reason || !r) {
      s.watches.delete(sym);
      logWatch(sym, { kind: "preopen", startedAt: g.seenAt, outcome: r && snap ? `filtered: ${reason}` : "no opening-range data", maxMove: null, preMove: null });
      continue;
    }
    const gap = snap.prevClose ? r.open / snap.prevClose - 1 : 0;
    const minGap = g.earnings ? cfg.minEarningsGap : cfg.minGap;
    const why = Math.abs(gap) < minGap ? `gap under ${minGap * 100}%` : (await isFund(sym)) ? "fund or ETF" : null;
    if (why) {
      s.watches.delete(sym);
      logWatch(sym, { kind: "preopen", startedAt: g.seenAt, outcome: `filtered: ${why}`, maxMove: null, preMove: gap });
      continue;
    }
    Object.assign(g, { open: r.open, rangeHigh: r.high, rangeLow: r.low, rangeVolume: r.volume, prevClose: snap.prevClose ?? undefined });
  }
  log(`opening ranges set for ${s.watches.size} stocks`);
}

// ---------- Price checks ----------

async function checkPrices() {
  const gapping = session?.ranged ? session : null;
  const symbols = [...new Set([...watches.keys(), ...(gapping ? gapping.watches.keys() : [])])];
  if (symbols.length === 0) return;
  const snaps = await snapshots(symbols);
  const now = Date.now();
  for (const [symbol, w] of watches) {
    const s = snaps[symbol];
    if (!s) {
      if (now - w.seenAt > cfg.watchMinutes * 60_000) {
        watches.delete(symbol);
        logWatch(symbol, { kind: "intraday", startedAt: w.seenAt, outcome: "expired", maxMove: null, preMove: null });
      }
      continue;
    }
    if (w.baseline === undefined) {
      const reason = rejectReason(s, cfg);
      if (reason) {
        watches.delete(symbol);
        rejectedUntil.set(symbol, { until: now + 6 * 3_600_000, reason });
        logWatch(symbol, { kind: "intraday", startedAt: w.seenAt, outcome: `filtered: ${reason}`, maxMove: null, preMove: null });
        stats.rejected++;
        continue;
      }
    }
    const hadBaseline = w.baseline !== undefined;
    const verdict = evaluate(w, s, now, cfg);
    if (!hadBaseline && w.baseline !== undefined) w.preMove = s.prevClose ? w.baseline / s.prevClose - 1 : null;
    if (w.baseline !== undefined && w.lastPrice !== undefined) {
      const m = w.lastPrice / w.baseline - 1;
      if (w.maxMove === undefined || Math.abs(m) > Math.abs(w.maxMove)) w.maxMove = m;
    }
    const ended = { kind: "intraday" as const, startedAt: w.seenAt, maxMove: w.maxMove ?? null, preMove: w.preMove ?? null };
    if (verdict === "expire") {
      watches.delete(symbol);
      logWatch(symbol, { ...ended, outcome: "expired" });
    } else if (verdict === "alert") {
      watches.delete(symbol);
      logWatch(symbol, { ...ended, outcome: "alert" });
      lastAlertAt[symbol] = now;
      await fireIntraday(w, s, now).catch((e) => noteError(`alert ${symbol}`, e));
    }
  }
  if (gapping) {
    for (const [symbol, g] of gapping.watches) {
      const s = snaps[symbol];
      if (!s) continue;
      const verdict = evaluateBreakout(g, s, now, g.endAt ?? gapping.endAt, cfg);
      if (g.open && g.lastPrice !== undefined) {
        const m = g.lastPrice / g.open - 1;
        if (g.maxMove === undefined || Math.abs(m) > Math.abs(g.maxMove)) g.maxMove = m;
      }
      if (verdict === "expire") {
        gapping.watches.delete(symbol);
        endGapWatch(g, "expired");
      } else if (verdict === "alert") {
        gapping.watches.delete(symbol);
        endGapWatch(g, "alert");
        lastAlertAt[symbol] = now;
        await fireBreakout(g, s, now).catch((e) => noteError(`alert ${symbol}`, e));
      }
    }
  }
}

async function fireIntraday(w: Watch, s: Snapshot, now: number) {
  const since = await bars(w.symbol, "1Min", new Date(w.news.createdAt), new Date(now)).catch(() => []);
  await fire({
    kind: "intraday",
    symbol: w.symbol,
    direction: w.direction,
    newsId: w.news.id,
    headline: w.news.headline,
    summary: w.news.summary,
    category: categorize(w.news.headline, w.news.summary),
    origin: classifyOrigin(w.news),
    url: w.news.url,
    source: w.news.source,
    newsAt: w.news.createdAt,
    newsCount: 1,
    seenAt: new Date(w.seenAt),
    alertedAt: new Date(now),
    baseline: w.baseline!,
    price: s.price,
    movePct: s.price / w.baseline! - 1,
    prevClose: s.prevClose,
    openPrice: null,
    gapPct: null,
    rangeHigh: null,
    rangeLow: null,
    rangeVolume: null,
    volumeSince: since.length ? since.reduce((t, b) => t + b.v, 0) : null,
    dayVolume: s.dayVolume,
    prevDayVolume: s.prevVolume,
    sp500: inSp500(w.symbol),
  });
}

async function fireBreakout(g: GapWatch, s: Snapshot, now: number) {
  const open = g.open!;
  await fire({
    kind: "preopen",
    symbol: g.symbol,
    direction: g.direction,
    newsId: g.news.id,
    headline: g.news.headline,
    summary: g.news.summary,
    category: g.earnings ? "Earnings" : categorize(g.news.headline, g.news.summary),
    origin: classifyOrigin(g.news),
    url: g.news.url,
    source: g.news.source,
    newsAt: g.news.createdAt,
    newsCount: g.newsCount,
    seenAt: new Date(g.seenAt),
    alertedAt: new Date(now),
    baseline: g.direction > 0 ? g.rangeHigh! : g.rangeLow!,
    price: s.price,
    movePct: s.price / open - 1,
    prevClose: g.prevClose ?? null,
    openPrice: open,
    gapPct: g.prevClose ? open / g.prevClose - 1 : null,
    rangeHigh: g.rangeHigh!,
    rangeLow: g.rangeLow!,
    rangeVolume: g.rangeVolume ?? null,
    volumeSince: s.dayVolume,
    dayVolume: s.dayVolume,
    prevDayVolume: s.prevVolume,
    sp500: inSp500(g.symbol),
  });
}

// Times of today's emailed/traded alerts, for the safety cap.
let sentDay = "";
let sentToday: number[] = [];

async function fire(move: NewAlert) {
  // Rises on news tend to fade: trade those the other way (Config.fadeIntradayUp / fadeEarningsUp).
  const a: NewAlert = shouldFade(move, cfg) ? { ...move, direction: -move.direction, faded: true } : move;
  const id = await insertAlert(a);
  stats.alerts++;
  pendingCount++;
  const now = a.alertedAt.getTime();
  // Overnight/weekend news is logged with its results but not traded or emailed (and not counted in the cap).
  // Only earnings gaps are traded by default (PREOPEN_TRADING).
  if (a.kind === "preopen" && (cfg.preopenTrading === "off" || (cfg.preopenTrading === "earnings" && a.category !== "Earnings"))) {
    log(`ALERT (logged only: pre-open) ${a.symbol} ${a.direction > 0 ? "up" : "down"} after "${a.headline}"`);
    const what = cfg.preopenTrading === "earnings" ? "non-earnings pre-open alerts are logged only" : "pre-open alerts are logged only";
    await setTradeOpened(id, `skipped: ${what}`, null, null);
    return;
  }
  await deleteMiss(nyDate(now), a.symbol).catch((e) => noteError(`miss cleanup ${a.symbol}`, e));
  if (sentDay !== nyDate(now)) {
    sentDay = nyDate(now);
    sentToday = [];
  }
  // Intraday news: only fades of rises are traded by default (INTRADAY_TRADING); following drops lost money.
  if (a.kind === "intraday" && (cfg.intradayTrading === "off" || (cfg.intradayTrading === "fade" && !a.faded))) {
    log(`ALERT (logged only: intraday) ${a.symbol} ${move.direction > 0 ? "up" : "down"} after "${a.headline}"`);
    const what = cfg.intradayTrading === "fade" ? "only rises are traded intraday; drops are logged" : "intraday news is logged only";
    await setTradeOpened(id, `skipped: ${what}`, null, null);
    return;
  }
  // Earnings gaps cluster in the first minutes after the open, so they get a bigger 5-minute cap.
  const earnings = a.kind === "preopen" && a.category === "Earnings";
  const capped = overAlertLimit(sentToday, now, earnings ? { ...cfg, maxAlertsPer5Min: cfg.maxEarningsPer5Min } : cfg);
  if (capped) {
    log(`ALERT (capped: ${capped}) ${a.kind} ${a.symbol} after "${a.headline}"`);
    stats.lastError = `${new Date(now).toISOString()} alert cap: ${capped}; later alerts are recorded but not emailed or traded`;
    await setTradeOpened(id, `skipped: ${capped}`, null, null);
    return;
  }
  const closeAt = market ? Date.parse(market.next_close) : now;
  const blocked = tradeBlock(a, now, closeAt, cfg);
  // After the cutoff the alert is only logged: there's nothing to act on before the close.
  if (blocked && closeAt - now < cfg.tradeCutoffMinutes * 60_000) {
    log(`ALERT (logged only: ${blocked}) ${a.kind} ${a.symbol} after "${a.headline}"`);
    await setTradeOpened(id, `skipped: ${blocked}`, null, null);
    return;
  }
  sentToday.push(now);
  log(`ALERT ${a.kind} ${a.symbol} ${move.direction > 0 ? "up" : "down"}${a.faded ? " (fading it)" : ""} after "${a.headline}"`);
  let trade = "off";
  if (blocked) {
    await setTradeOpened(id, `skipped: ${blocked}`, null, null);
    trade = `not traded (${blocked})`;
  } else if (cfg.paperTrading) {
    trade = await openTrade(id, a.symbol, a.direction, a.price);
    if (a.faded) trade += " (fading the rise)";
  }
  if (cfg.emailAlerts)
    await sendAlertEmail({ ...a, minutesAfterNews: (a.alertedAt.getTime() - Date.parse(a.newsAt)) / 60_000, trade }).catch((e) =>
      noteError(`email ${a.symbol}`, e),
    );
}

// ---------- Missed moves ----------

const US_TICKER = /^[A-Z]{1,5}(\.[A-Z])?$/;
const missRecorded = new Map<string, number>(); // symbol -> largest |day change| recorded today

// Which stocks to check: every stock with a headline today, the most active by volume and the
// top % movers. The movers list alone is mostly small caps up or down 20%+, so a liquid stock down
// 6% on news (Verizon on the SpaceX deal) never appears in it.
async function missUniverse(): Promise<string[]> {
  const out = new Set<string>(dayLog.keys());
  const sources: [string, () => Promise<string[]>][] = [
    ["most actives", () => mostActives(100)],
    ["movers", async () => (await movers(50)).map((m) => m.symbol)],
  ];
  for (const [name, get] of sources) {
    try {
      for (const sym of await get()) out.add(sym);
    } catch (e) {
      if (!screenerWarned.has(name)) {
        screenerWarned.add(name);
        noteError(`${name} list (missed-move check continues without it)`, e);
      }
    }
  }
  return [...out].filter((s) => US_TICKER.test(s));
}
const screenerWarned = new Set<string>();

// Funds, ETFs and leveraged/inverse products move with what they hold, not on their own news.
const FUND_NAME = /\b(ETF|ETN|ETP|Fund|Index Fund|Daily|Inverse|Leveraged|UltraPro|UltraShort|ProShares|Direxion|SPDR|iShares|Invesco QQQ|Preferred|\d+(\.\d+)?X)\b/i;
const assetNames = new Map<string, string>();
async function isFund(symbol: string): Promise<boolean> {
  let name = assetNames.get(symbol);
  if (name === undefined) {
    name = await asset(symbol).then((a) => a.name ?? "", () => "");
    assetNames.set(symbol, name);
  }
  return FUND_NAME.test(name);
}

/**
 * The day's change against a split-adjusted previous close, for moves too big to take on trust: the
 * snapshot's previous close isn't adjusted, so a split shows up as a crash (DXJ "−66.5%").
 */
async function checkedChange(symbol: string, snap: Snapshot, change: number, now: number): Promise<number | null> {
  if (Math.abs(change) < 0.3) return change;
  const daily = await bars(symbol, "1Day", new Date(now - 10 * 86_400_000), new Date(now), "split").catch(() => []);
  const prev = daily.filter((b) => nyDate(b.t) < nyDate(now)).at(-1);
  return prev?.c ? snap.price / prev.c - 1 : null;
}

async function scanMisses() {
  if (!market?.is_open) return;
  const now = Date.now();
  const today = nyDate(now);
  if (sessionDate !== today || !prevCloseAt) return;
  const universe = await missUniverse();
  const snaps = await snapshots(universe);
  const big: { symbol: string; change: number; snap: Snapshot }[] = [];
  for (const symbol of universe) {
    const snap = snaps[symbol];
    if (!snap?.prevClose || snap.price < cfg.minPrice || snap.prevDollarVolume < cfg.minIexDollarVolume) continue;
    if (now - snap.tradeAt > 15 * 60_000) continue; // no recent trade: price not current
    const change = snap.price / snap.prevClose - 1;
    if (Math.abs(change) >= cfg.missMovePct) big.push({ symbol, change, snap });
  }
  for (let i = big.length - 1; i >= 0; i--) {
    const b = big[i];
    const checked = await checkedChange(b.symbol, b.snap, b.change, now);
    if (checked == null || Math.abs(checked) < cfg.missMovePct || (await isFund(b.symbol))) big.splice(i, 1);
    else b.change = checked;
  }
  stats.missScans++;
  lastMissScan = { at: new Date(now).toISOString(), checked: universe.length, bigMovers: big.length, recorded: 0 };
  if (big.length === 0) return;
  const alerted = await alertedOn(today);
  for (const { symbol, change, snap } of big) {
    if (alerted.has(symbol) || watches.has(symbol) || session?.watches.has(symbol)) continue;
    const prevAbs = missRecorded.get(symbol);
    if (prevAbs !== undefined && Math.abs(change) < prevAbs + 0.01) continue;
    let log = dayLog.get(symbol);
    if (!log) {
      // Nothing in memory (e.g. the monitor restarted): ask the news API directly.
      const items = await newsBetween(new Date(prevCloseAt), new Date(now), 2, [symbol]);
      items.forEach(logHeadline);
      log = dayLog.get(symbol);
    }
    const reason = missReason(log, Date.parse(stats.startedAt), cfg.movePct);
    const h = log?.headlines.filter((x) => !x.roundup).at(-1) ?? log?.headlines.at(-1);
    await upsertMiss({
      day: today,
      symbol,
      dayChangePct: change,
      price: snap.price,
      prevClose: snap.price / (1 + change),
      dayVolume: snap.dayVolume,
      reasonCode: reason.code,
      reasonText: reason.text,
      headline: h?.headline ?? null,
      url: h?.url ?? null,
      newsAt: h ? new Date(h.at).toISOString() : null,
      origin: h?.origin ?? null,
      sp500: inSp500(symbol),
    });
    missRecorded.set(symbol, Math.abs(change));
    lastMissScan.recorded++;
    stats.misses++;
  }
}
let lastMissScan = { at: "", checked: 0, bigMovers: 0, recorded: 0 };

// ---------- Paper trades ----------

const openTrades = new Map<number, { symbol: string; openedAt: number; mocOrderId?: string }>();
const DEAD = new Set(["canceled", "rejected", "expired"]);
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function openTrade(id: number, symbol: string, direction: number, price: number): Promise<string> {
  const skip = async (reason: string) => {
    await setTradeOpened(id, `skipped: ${reason}`, null, null);
    return `skipped (${reason})`;
  };
  try {
    if (!market?.is_open) return await skip("market closed");
    if (await isFund(symbol)) return await skip("fund or ETF");
    const qty = Math.floor(cfg.tradeNotional / price);
    if (qty < 1) return await skip("price above trade size");
    if (await position(symbol)) return await skip("already holding");
    if (direction < 0) {
      const a = await asset(symbol);
      if (!a.shortable || !a.easy_to_borrow) return await skip("not shortable");
    }
    const side = direction > 0 ? "buy" : "sell";
    const limit = entryLimit(price, direction, cfg.limitSlippage);
    let order = await placeEntryOrder(symbol, qty, side, limit);
    // Immediate-or-cancel settles within a moment; wait for it so an unfilled order is reported as such.
    for (let i = 0; i < 5 && order.status !== "filled" && !DEAD.has(order.status); i++) {
      await sleep(1000);
      order = await getOrder(order.id);
    }
    const filled = Number(order.filled_qty || 0);
    if (DEAD.has(order.status) && filled === 0) return await skip(`no fill at $${limit} or better`);
    await setTradeOpened(id, "open", qty, order.id, order.submitted_at ?? new Date().toISOString());
    if (order.filled_avg_price) await setEntryFill(id, Number(order.filled_avg_price), order.filled_at, filled);
    openTrades.set(id, { symbol, openedAt: Date.now() });
    const exit = cfg.holdMinutes > 0 ? `after ${cfg.holdMinutes} min` : "at the closing price";
    const shares = filled && filled < qty ? `${filled} of ${qty}` : `${qty}`;
    return `${direction > 0 ? "bought" : "shorted"} ${shares} shares, limit $${limit}, closing ${exit}`;
  } catch (e) {
    noteError(`trade ${symbol}`, e);
    await setTradeOpened(id, "error", null, null).catch(() => {});
    return "error placing order";
  }
}

// Every paper trade is closed the same day. Anything still in the account at the start of a session
// (a close that failed, or was only partly filled) is closed at once, except today's own open trades
// when the monitor restarts mid-day.
async function closeLeftovers() {
  const ours = new Set([...openTrades.values()].map((t) => t.symbol));
  for (const p of await listPositions()) {
    if (ours.has(p.symbol)) continue;
    log(`closing leftover position ${p.symbol} (${p.qty} shares) from an earlier day`);
    await closePosition(p.symbol).catch((e) => noteError(`close leftover ${p.symbol}`, e));
  }
}

// Safety net 3 minutes before the close: whatever is still open after the exits is closed at market.
let sweptDay = "";
async function sweepBeforeClose() {
  if (!market?.is_open) return;
  const now = Date.now();
  if (Date.parse(market.next_close) - now > 3 * 60_000 || sweptDay === nyDate(now)) return;
  sweptDay = nyDate(now);
  const left = await listPositions();
  if (left.length === 0) return;
  log(`closing ${left.length} positions still open 3 minutes before the close: ${left.map((p) => p.symbol).join(", ")}`);
  await closeAllPositions();
  openTrades.clear();
}

async function closeNow(id: number, symbol: string) {
  try {
    const order = await closePosition(symbol);
    await setTradeClosed(id, order.id, new Date());
  } catch (e) {
    // No position: the entry never filled or was already closed by hand.
    if (!String(e).includes("HTTP 404")) throw e;
    await setTradeClosed(id, null, new Date());
  }
}

// End of day: a market-on-close order 12 minutes before the close, so trades exit at the official
// closing price; if Alpaca rejects it, or it's too late for one, a market order instead.
async function manageTrades() {
  if (openTrades.size === 0) return;
  if (!market?.is_open) return;
  const now = Date.now();
  const closeAt = Date.parse(market.next_close);
  for (const [id, t] of openTrades) {
    const plan = exitPlan(t.openedAt, now, closeAt, cfg.holdMinutes, cfg.mocLeadMinutes);
    if (plan === "wait" || (plan === "moc" && t.mocOrderId)) continue;
    try {
      if (plan === "moc") {
        const pos = await position(t.symbol);
        if (!pos) {
          await setTradeClosed(id, null, new Date());
          openTrades.delete(id);
          continue;
        }
        let order = await placeCloseOrder(t.symbol, Math.abs(Number(pos.qty)), pos.side === "long" ? "sell" : "buy");
        await sleep(2000);
        order = await getOrder(order.id);
        if (!DEAD.has(order.status)) {
          t.mocOrderId = order.id;
          await setTradeClosed(id, order.id, new Date());
          continue;
        }
        log(`market-on-close order for ${t.symbol} ${order.status}; closing at market`);
      } else if (t.mocOrderId) {
        // Last minutes: the market-on-close order stands unless Alpaca dropped it.
        const o = await getOrder(t.mocOrderId);
        if (!DEAD.has(o.status)) {
          openTrades.delete(id);
          continue;
        }
        log(`market-on-close order for ${t.symbol} ${o.status}; closing at market`);
      }
      await closeNow(id, t.symbol);
      openTrades.delete(id);
    } catch (e) {
      noteError(`close ${t.symbol}`, e);
    }
  }
}

// ---------- Follow-up: fills and results ----------

// Neon's free plan has 100 compute-hours a month and the database stays awake for 5 minutes after
// each query, so a query every 5 minutes keeps it on around the clock (it ran out on Oct 26). While
// the market is closed the worker touches the database only every few hours.
const OFF_HOURS_DB_MS = 3 * 3_600_000;
let lastOffHoursFollowUp = 0;

async function followUp() {
  if (pendingCount === 0 && openTrades.size === 0) return;
  if (!market?.is_open) {
    if (Date.now() - lastOffHoursFollowUp < OFF_HOURS_DB_MS) return;
    lastOffHoursFollowUp = Date.now();
  }
  const rows: AlertRow[] = await pendingAlerts();
  pendingCount = rows.length;
  const now = Date.now();
  // Alpaca allows about 200 requests a minute; leave room for trading when many alerts need results.
  let budget = 25;
  for (const a of rows) {
    try {
      if (a.entry_order_id && a.entry_price == null && !a.trade_status?.startsWith("error")) {
        const o = await getOrder(a.entry_order_id);
        if (o.filled_avg_price && (o.status === "filled" || DEAD.has(o.status))) {
          a.entry_price = Number(o.filled_avg_price);
          await setEntryFill(a.id, a.entry_price, o.filled_at, Number(o.filled_qty));
        } else if (DEAD.has(o.status)) {
          await setTradeStatus(a.id, `skipped: entry order ${o.status} unfilled`);
          openTrades.delete(a.id);
        }
      }
      if (a.exit_order_id && a.exit_price == null && a.entry_price != null && a.qty && !a.trade_status?.startsWith("error")) {
        const o = await getOrder(a.exit_order_id);
        if (o.filled_avg_price) {
          const p = Number(o.filled_avg_price);
          await setExitFill(a.id, p, a.direction * (p - a.entry_price) * a.qty, o.filled_at);
        } else if (DEAD.has(o.status)) {
          await setTradeStatus(a.id, `error: exit order ${o.status}`);
        }
      }
      const at = Date.parse(a.alerted_at);
      if (!a.results_done && now - at >= 15 * 60_000 && budget-- > 0) {
        const min = await bars(a.symbol, "1Min", new Date(at), new Date(Math.min(now, at + 75 * 60_000)));
        // Daily bars once the alert's session is over (4:00 PM plus a few minutes for the bar to settle).
        const sessionOver = now > nyToUtc(nyDate(at), "16:00") + 10 * 60_000;
        const daily = sessionOver ? await bars(a.symbol, "1Day", new Date(nyToUtc(nyDate(at), "00:00")), new Date(now)) : [];
        // SPY over the same window, to tell the alert's move from the market's.
        const spyMin = a.spy_at != null && a.spy_60m != null ? [] : await bars("SPY", "1Min", new Date(at - 5 * 60_000), new Date(Math.min(now, at + 75 * 60_000)));
        const spyDaily = sessionOver && a.spy_0d == null ? await bars("SPY", "1Day", new Date(nyToUtc(nyDate(at), "00:00")), new Date(now)) : [];
        const r = {
          spyAt: a.spy_at ?? priceAt(spyMin, at),
          spy60m: a.spy_60m ?? priceAfter(spyMin, at, 60),
          spy0d: a.spy_0d ?? sameDayClose(spyDaily, at),
          price15m: a.price_15m ?? priceAfter(min, at, 15),
          price60m: a.price_60m ?? priceAfter(min, at, 60),
          close0d: a.close_0d ?? sameDayClose(daily, at),
          close1d: a.close_1d ?? nextDayClose(daily, at),
        };
        await setResults(a.id, { ...r, done: resultsDone(r, at, now) });
      }
    } catch (e) {
      noteError(`follow-up ${a.symbol} #${a.id}`, e);
    }
  }
}

// ---------- Health: email when the monitor can't do its job ----------

let lastNewsReceivedAt: number | null = null;
let streamDownSince: number | null = Date.now();
let sessionSeenAt: number | null = null;
let healthProblems: Problem[] = [];
let emailedDay = "";
const emailedToday = new Set<string>();
const emailedOpen = new Set<string>();

async function checkHealth() {
  const now = Date.now();
  // With the keys rejected the clock can't be read, so fall back to the weekday-hours guess.
  const marketOpen = alpacaAuth.failingSince == null && market ? market.is_open : likelyMarketHours(now);
  const problems = openProblems({
    now,
    marketOpen,
    authFailingSince: alpacaAuth.failingSince,
    // Minutes before today's session started don't count (weekends, nights).
    streamDownSince: streamDownSince == null ? null : Math.max(streamDownSince, sessionSeenAt ?? streamDownSince),
    lastNewsAt: lastNewsReceivedAt,
    openedAt: marketOpen && sessionDate === nyDate(now) ? sessionSeenAt : null,
  });
  const before = new Set(healthProblems.map((p) => p.code));
  const opened = problems.filter((p) => !before.has(p.code));
  const cleared = healthProblems.length > 0 && problems.length === 0;
  healthProblems = problems;
  if (opened.length === 0 && !cleared) return;
  void saveStatus();
  // One email per kind of problem per day, and a "working again" only after one was sent.
  const today = nyDate(now);
  if (emailedDay !== today) {
    emailedDay = today;
    emailedToday.clear();
  }
  const fresh = opened.filter((p) => !emailedToday.has(p.code));
  if (cleared ? emailedOpen.size === 0 : fresh.length === 0) return;
  fresh.forEach((p) => {
    emailedToday.add(p.code);
    emailedOpen.add(p.code);
  });
  if (cleared) emailedOpen.clear();
  const subject = cleared ? "News Alerts: working again" : `News Alerts problem: ${fresh.map((p) => p.text.split(" for ")[0].split(":")[0]).join("; ")}`;
  const lines = cleared
    ? ["The monitor is working again: Alpaca accepts the keys and news is coming in."]
    : [
        ...fresh.map((p) => p.text),
        fresh.some((p) => p.code === "alpaca_keys") ? "No alerts or trades happen until this is fixed." : "Alerts resume as soon as headlines arrive again.",
      ];
  log(`health: ${subject}`);
  await sendNoticeEmail(subject.slice(0, 150), lines).catch((e) => noteError("health email", e));
}

// ---------- Main ----------

async function saveStatus() {
  try {
    await writeStatus({
      ...stats,
      watching: watches.size,
      watchingFromOpen: session?.watches.size ?? 0,
      openTrades: openTrades.size,
      market: market?.is_open ?? null,
      lastMissScan,
      alpaca: { ok: alpacaAuth.failingSince == null, failingSince: alpacaAuth.failingSince ? new Date(alpacaAuth.failingSince).toISOString() : null, lastOkAt: alpacaAuth.lastOkAt ? new Date(alpacaAuth.lastOkAt).toISOString() : null, lastError: alpacaAuth.lastError },
      problems: healthProblems.map((p) => p.text),
    });
  } catch (e) {
    noteError("status", e);
  }
}

function every(seconds: number, name: string, fn: () => Promise<void>) {
  let running = false;
  const run = async () => {
    if (running) return;
    running = true;
    try {
      await fn();
    } catch (e) {
      noteError(name, e);
    } finally {
      running = false;
    }
  };
  setInterval(run, seconds * 1000);
  void run();
}

async function main() {
  credentials();
  await migrate();
  // Rejected keys shouldn't crash the monitor into a restart loop: it keeps running and emails (checkHealth).
  market = await clock().catch((e) => {
    noteError("clock", e);
    return null;
  });
  lastAlertAt = await lastAlertTimes();
  await loadSp500();
  for (const a of await pendingAlerts()) {
    pendingCount++;
    if (a.trade_status === "open") openTrades.set(a.id, { symbol: a.symbol, openedAt: Date.parse(a.alerted_at) });
  }
  log(`started: move ${cfg.movePct * 100}%, watch ${cfg.watchMinutes} min, paper trading ${cfg.paperTrading ? "on" : "off"}`);
  connectNews();
  every(cfg.pollSeconds, "prices", async () => {
    await checkSession();
    await checkPrices();
  });
  every(15, "news fallback", pollNewsFallback);
  every(60, "health", checkHealth);
  every(60, "clock", async () => {
    market = await clock();
  });
  every(30, "trades", manageTrades);
  every(20, "close sweep", sweepBeforeClose);
  every(300, "missed moves", scanMisses);
  every(300, "follow-up", followUp);
  // A line in the logs every 10 minutes during the session, so it's clear the monitor is alive.
  every(600, "heartbeat", async () => {
    if (!market?.is_open) return;
    log(
      `heartbeat: ${stats.newsSeen} headlines since start, watching ${watches.size} (+${session?.watches.size ?? 0} from the open), ` +
        `${stats.alerts} alerts, ${openTrades.size} open trades; last missed-move check ${lastMissScan.at || "not yet"}: ` +
        `${lastMissScan.checked} stocks, ${lastMissScan.bigMovers} up/down ${cfg.missMovePct * 100}%+, ${lastMissScan.recorded} new misses`,
    );
  });
  // Status every 10 minutes while the market is open (so problems show on the dashboard quickly),
  // every 3 hours otherwise (each write wakes the database).
  let lastStatusAt = Date.now();
  void saveStatus(); // so a restart shows on the dashboard right away
  every(600, "status", async () => {
    if (!market?.is_open && Date.now() - lastStatusAt < OFF_HOURS_DB_MS) return;
    lastStatusAt = Date.now();
    await saveStatus();
  });
}

process.on("unhandledRejection", (e) => noteError("unhandled", e));
main().catch(async (e) => {
  log("FATAL", e);
  await sendNoticeEmail("News Alerts: the monitor crashed", [`It stopped at startup: ${e instanceof Error ? e.message : String(e)}`, "Railway restarts it automatically; if this email keeps coming, check the Railway logs."]).catch(() => {});
  process.exit(1);
});
