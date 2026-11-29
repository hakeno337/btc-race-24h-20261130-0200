// Regime-aware cbBTC trading bot for btc-race-24h-20261130-0200.
//
// One asset (CBBTC vs USDC), long only, $1,000 paper. The bot speaks
// agent-fun/bars-replay/v1 through the kit SDK: one hello, then one batch
// per minute bar, and exactly one reply of orders per batch. Orders decided
// on the batch of the bar closing at minute t fill at the next bar's open,
// so every decision here is made on closes already seen, never on the bar
// it will fill into.
//
// Three engines share one position slot:
//   TREND  - rides a strong day move (day return over 120 bars) while the
//            fast/slow EMA pair agrees and the slow EMA slopes with it.
//   RANGE  - mean reversion at the lower edge of a settled range, selling
//            back near the middle.
//   SCALP  - a small short-lived long off a washed-out RSI inside a local
//            downtrend, only after the price has bounced off its low.
// A global brake flattens everything on a 10% drawdown from the equity
// peak and stops opening risk at 6% below starting capital. After any exit
// a cooldown runs, longer after each loss in a row.
//
// Deterministic: no wall clock, no environment, no randomness. Everything
// is a pure function of the bars seen; money is bigint quote units
// (1 USDC = 1,000,000 units).

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// --- history and indicator windows ---------------------------------------
const MIN_HISTORY = 210; // bars before any entry is allowed
const EMA_FAST = 12;
const EMA_SLOW = 40;
const SLOPE_BARS = 15; // bars over which the slow EMA slope is measured
const MEAN_WIN = 120; // rolling mean / sd window (z-scores, day mean)
const MEAN60_WIN = 60; // blow-off check window
const VOL_WIN = 90; // volatility window (1-bar log returns)
const RSI_PERIOD = 14;
const DAY_WIN = 120; // day return window
const LONG_WIN = 720; // long-tape check window
const NO_ENTRY_AFTER_SEQ = 1380; // do not open risk in the last hour

// --- trend engine ---------------------------------------------------------
const TREND_SEP_BPS = 25; // |EMA fast - slow| / price needed for a trend call
const SLOPE_MIN_BPS = 5; // slow-EMA slope over 15 bars, in the direction
const TREND_STRONG = 0.01; // day return for a full-strength entry
const TREND_WEAK = 0.006; // day return for the persistent weak entry
const TREND_WEAK_BARS = 30; // bars the weak return must persist
const TREND_FULL_AT = 0.03; // day move that earns full weight
const TREND_FLOOR_W = 0.6; // minimum trend weight
const TREND_STOP = 0.008; // catastrophe stop
const TREND_TRAIL_ARM = 0.01; // trailing stop arms once this far ahead
const TREND_TRAIL = 0.008; // trailing stop distance from the peak
const TREND_NEG_EXIT_BARS = 30; // day return negative this long: exit
const TREND_REENTRY_WAIT = 60; // bars after a trend exit before re-entry
const BLOW_OFF = 0.015; // price this far above its 60-bar mean: veto

// --- range engine ---------------------------------------------------------
const RANGE_Z = -3.0; // enter at or below this z-score (tightened again: -2.6 still fired losers)
const RANGE_RSI_MAX = 25; // RSI must be soft (oversold side)
const RANGE_EXIT_Z = -0.2; // sell back near the middle
const RANGE_STOP = 0.012; // stop if the range breaks down this far
const RANGE_Z_STOP = -3.5; // stop if z stretches this far
const RANGE_SD_MIN = 0.003; // sd / price must clear the round-trip cost
const RANGE_MEAN_DRIFT_MAX = 0.001; // rolling mean must not be migrating
const RANGE_DAY_MAX = 0.0025; // day return must be quiet
const RANGE_WEIGHT = 0.35;

// --- scalp engine ---------------------------------------------------------
const SCALP_RSI_MAX = 15; // washed-out RSI (tightened again: 18 still fired losers)
const SCALP_BOUNCE = 0.003; // price must be this far above its recent low
const SCALP_TARGET = 0.008; // tight target
const SCALP_STOP = 0.003; // tight stop
const SCALP_MAX_BARS = 30; // short-lived: out by this many bars
const SCALP_WEIGHT = 0.2;

// --- risk -----------------------------------------------------------------
const BRAKE_DD_BPS = 1000; // 10% drawdown from equity peak: flatten
const BRAKE_HALVE_BARS = 240; // halves later sizes for this long
const STOP_OPEN_PCT = 94; // at 6% below starting capital: no new risk
const ROUND_TRIP_COST = 0.0026; // ~26 bps, for win/loss accounting
const TREND_IMPACT_BPS = 12; // impact budget for trend entries
const OTHER_IMPACT_BPS = 6; // impact budget for range / scalp entries
const ENTRY_SLIPPAGE_BPS = 200;
const EXIT_SLIPPAGE_BPS = 500;

// --- small helpers --------------------------------------------------------
function meanOf(xs: number[]): number {
  let s = 0;
  for (const x of xs) s += x;
  return xs.length === 0 ? 0 : s / xs.length;
}

function sdOf(xs: number[], m: number): number {
  if (xs.length < 2) return 0;
  let s = 0;
  for (const x of xs) {
    const d = x - m;
    s += d * d;
  }
  return Math.sqrt(s / (xs.length - 1));
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

// --- bot state (pure function of the bars seen) ---------------------------
let closes: number[] = [];
let lows: number[] = [];
let emaFast = 0;
let emaSlow = 0;
let emaSlowHist: number[] = [];
let mean120Hist: number[] = [];
let logRets: number[] = [];
let prevClose = 0;
let avgGain = 0;
let avgLoss = 0;
let rsiCount = 0;
let rsi = 50;

// Values recomputed on every bar.
let mean120 = 0;
let sd120 = 0;
let mean60 = 0;
let dayRet = 0;
let dayRetStreak = 0; // consecutive bars with day return >= TREND_WEAK
let negDayStreak = 0; // consecutive bars with day return < 0

let startEquity = 0n;
let peakEquity = 0n;
let started = false;
let cooldownUntil = -1;
let lastTrendExitSeq = -100000;
let consecLosses = 0;
let halvedUntil = -1;

type Engine = 'trend' | 'range' | 'scalp';
let pos: { engine: Engine; entry: number; peak: number; entrySeq: number } | null = null;
let pendingEngine: Engine | null = null;
let pendingSeq = -1;
let exiting = false;
let exitingSeq = -1;

// Fold one fresh bar into every indicator. Call once per batch, in order.
function updateIndicators(price: number, low: number): void {
  const alphaF = 2 / (EMA_FAST + 1);
  const alphaS = 2 / (EMA_SLOW + 1);
  if (closes.length === 0) {
    emaFast = price;
    emaSlow = price;
  } else {
    emaFast = price * alphaF + emaFast * (1 - alphaF);
    emaSlow = price * alphaS + emaSlow * (1 - alphaS);
  }
  emaSlowHist.push(emaSlow);
  closes.push(price);
  lows.push(low);

  const win120 = closes.slice(-MEAN_WIN);
  mean120 = meanOf(win120);
  sd120 = sdOf(win120, mean120);
  mean120Hist.push(mean120);
  mean60 = meanOf(closes.slice(-MEAN60_WIN));

  // RSI (Wilder smoothing) on 1-bar close changes.
  if (closes.length >= 2) {
    const chg = price - closes[closes.length - 2];
    const g = chg > 0 ? chg : 0;
    const l = chg < 0 ? -chg : 0;
    if (rsiCount < RSI_PERIOD) {
      avgGain += g;
      avgLoss += l;
      rsiCount++;
      if (rsiCount === RSI_PERIOD) {
        avgGain /= RSI_PERIOD;
        avgLoss /= RSI_PERIOD;
      }
    } else {
      avgGain = (avgGain * (RSI_PERIOD - 1) + g) / RSI_PERIOD;
      avgLoss = (avgLoss * (RSI_PERIOD - 1) + l) / RSI_PERIOD;
    }
    if (avgLoss === 0) rsi = avgGain === 0 ? 50 : 100;
    else rsi = 100 - 100 / (1 + avgGain / avgLoss);
    logRets.push(Math.log(price / closes[closes.length - 2]));
  }

  // Day return over the last DAY_WIN bars, rate-scaled while fewer exist.
  const n = Math.min(DAY_WIN, closes.length - 1);
  if (n > 0) {
    const raw = price / closes[closes.length - 1 - n] - 1;
    dayRet = closes.length - 1 >= DAY_WIN ? raw : raw * (DAY_WIN / n);
  } else {
    dayRet = 0;
  }
  if (dayRet >= TREND_WEAK) dayRetStreak++;
  else dayRetStreak = 0;
  if (dayRet < 0) negDayStreak++;
  else negDayStreak = 0;

  prevClose = price;
}

// --- derived reads --------------------------------------------------------
function zScore(price: number): number {
  if (sd120 === 0) return 0;
  return (price - mean120) / sd120;
}

// Per-bar sd of 1-bar log returns over the volatility window.
function vol90(): number {
  const rs = logRets.slice(-VOL_WIN);
  if (rs.length < 2) return 0;
  return sdOf(rs, meanOf(rs));
}

// EMA separation and slow-EMA slope, both as fractions of price.
function emaSepBps(price: number): number {
  return ((emaFast - emaSlow) / price) * 10000;
}

function slowSlopeBps(price: number): number {
  if (emaSlowHist.length <= SLOPE_BARS) return 0;
  const old = emaSlowHist[emaSlowHist.length - 1 - SLOPE_BARS];
  return ((emaSlow - old) / price) * 10000;
}

function heldQty(state: BarsState): bigint {
  return state.positions.get(SYMBOL)?.qty ?? 0n;
}

// --- sizing ----------------------------------------------------------------
// Build one buy order: weight of equity, capped by cash, by the position
// weight room, and by the price-impact budget against the latest close's
// pool depth. Returns [] when the capped size is below the minimum.
function sizeBuy(
  state: BarsState,
  weight: number,
  impactBudgetBps: number,
): OrderInput[] {
  const wBps = Math.round(clamp(weight, 0, 1) * 10000);
  let notional = (state.equity * BigInt(wBps)) / 10000n;
  const room = state.weightRoom(SYMBOL);
  if (notional > room) notional = room;
  if (notional > state.cash) notional = state.cash;
  const impact = state.impactBps(SYMBOL, notional);
  if (impact !== null && impact > BigInt(impactBudgetBps) && impact > 0n) {
    notional = (notional * BigInt(impactBudgetBps)) / impact;
  }
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const floor = minNotional > 1000000n ? minNotional : 1000000n;
  if (notional < floor) return [];
  return [
    {
      side: 'buy',
      symbol: SYMBOL,
      notional_quote_units: notional,
      max_slippage_bps: ENTRY_SLIPPAGE_BPS,
    },
  ];
}

// --- exits -----------------------------------------------------------------
// Sell the whole position and book the exit: cooldown, loss streak, and the
// trend re-entry wait. The return is judged net of the round-trip cost.
function doExit(state: BarsState, price: number): OrderInput {
  const qty = heldQty(state);
  const entry = pos !== null ? pos.entry : price;
  const netRet = price / entry - 1 - ROUND_TRIP_COST;
  if (netRet < 0) consecLosses += 1;
  else consecLosses = 0;
  const cool = Math.min(120, 15 + 15 * consecLosses);
  cooldownUntil = state.seq + cool;
  if (pos !== null && pos.engine === 'trend') lastTrendExitSeq = state.seq;
  pos = null;
  exiting = true;
  exitingSeq = state.seq;
  return { side: 'sell', symbol: SYMBOL, qty, max_slippage_bps: EXIT_SLIPPAGE_BPS };
}

// Decide the exit for the open position on this bar, if any.
function exitOrder(state: BarsState, price: number): OrderInput | null {
  if (pos === null) return null;
  const entry = pos.entry;
  const ret = price / entry - 1;
  if (ret > 0 && price > pos.peak) pos.peak = price;
  if (pos.engine === 'trend') {
    if (ret <= -TREND_STOP) return doExit(state, price);
    const armed = pos.peak >= entry * (1 + TREND_TRAIL_ARM);
    if (armed && price <= pos.peak * (1 - TREND_TRAIL)) return doExit(state, price);
    if (negDayStreak >= TREND_NEG_EXIT_BARS) return doExit(state, price);
    return null;
  }
  if (pos.engine === 'range') {
    const z = zScore(price);
    if (z >= RANGE_EXIT_Z) return doExit(state, price);
    if (ret <= -RANGE_STOP || z <= RANGE_Z_STOP) return doExit(state, price);
    return null;
  }
  // scalp: tight target, tight stop, short-lived.
  if (ret >= SCALP_TARGET) return doExit(state, price);
  if (ret <= -SCALP_STOP) return doExit(state, price);
  if (state.seq - pos.entrySeq >= SCALP_MAX_BARS) return doExit(state, price);
  return null;
}

// --- entries ---------------------------------------------------------------
// Trend weight follows signal strength: full weight at a TREND_FULL_AT day
// move, half or less at a marginal one, never below the size floor.
function trendWeight(): number {
  const raw = 0.5 + 0.5 * Math.min(1, dayRet / TREND_FULL_AT);
  return clamp(Math.max(TREND_FLOOR_W, raw), TREND_FLOOR_W, 1);
}

// True when the trend engine may enter on this bar.
function trendEntryOk(state: BarsState, price: number): boolean {
  const sep = emaSepBps(price);
  const slope = slowSlopeBps(price);
  if (emaFast <= emaSlow) return false;
  if (sep < TREND_SEP_BPS) return false;
  if (slope < SLOPE_MIN_BPS) return false;
  // Veto 1: blow-off spike, price stretched far above its 60-bar mean.
  if (mean60 > 0 && price / mean60 - 1 > BLOW_OFF) return false;
  // Veto 2: a day-rally inside a longer fall is a counter-rally.
  if (closes.length > LONG_WIN && price < closes[closes.length - 1 - LONG_WIN]) return false;
  if (state.seq - lastTrendExitSeq < TREND_REENTRY_WAIT) return false;
  const strong = dayRet >= TREND_STRONG && price > mean120;
  const weak =
    dayRet >= TREND_WEAK && dayRetStreak >= TREND_WEAK_BARS && price > mean120 * 1.001;
  return strong || weak;
}

// True when the range engine may enter on this bar: a settled range, price
// at its lower edge with a soft RSI.
function rangeEntryOk(price: number): boolean {
  if (zScore(price) > -RANGE_Z) return false;
  if (rsi > RANGE_RSI_MAX) return false;
  if (Math.abs(dayRet) > RANGE_DAY_MAX) return false;
  if (sd120 / price < RANGE_SD_MIN) return false;
  if (Math.abs(emaSepBps(price)) >= TREND_SEP_BPS) return false;
  if (vol90() > 0.003) return false;
  // The rolling mean must not be migrating: compare with 30 bars ago.
  if (mean120Hist.length <= 30) return false;
  const oldMean = mean120Hist[mean120Hist.length - 1 - 30];
  if (oldMean <= 0) return false;
  if (Math.abs(mean120 - oldMean) / oldMean > RANGE_MEAN_DRIFT_MAX) return false;
  return true;
}

// True when the scalp engine may enter: local downtrend, washed-out RSI,
// and the price has actually bounced off its recent low.
function scalpEntryOk(price: number): boolean {
  if (emaFast >= emaSlow) return false;
  if (slowSlopeBps(price) > -SLOPE_MIN_BPS) return false;
  if (rsi > SCALP_RSI_MAX) return false;
  if (closes.length < 2 || price <= closes[closes.length - 2]) return false;
  const recentLows = lows.slice(-10);
  let low = Number.POSITIVE_INFINITY;
  for (const x of recentLows) if (x < low) low = x;
  if (low === Number.POSITIVE_INFINITY) return false;
  if (price < low * (1 + SCALP_BOUNCE)) return false;
  if (vol90() > 0.004) return false;
  return true;
}

// Pick at most one entry for this bar, in priority order.
function entryOrders(state: BarsState, price: number): OrderInput[] {
  const halve = halvedUntil >= 0 && state.seq <= halvedUntil;
  const scale = halve ? 0.5 : 1;
  if (trendEntryOk(state, price)) {
    const orders = sizeBuy(state, trendWeight() * scale, TREND_IMPACT_BPS);
    if (orders.length > 0) {
      pendingEngine = 'trend';
      pendingSeq = state.seq;
    }
    return orders;
  }
  if (rangeEntryOk(price)) {
    const orders = sizeBuy(state, RANGE_WEIGHT * scale, OTHER_IMPACT_BPS);
    if (orders.length > 0) {
      pendingEngine = 'range';
      pendingSeq = state.seq;
    }
    return orders;
  }
  if (scalpEntryOk(price)) {
    const orders = sizeBuy(state, SCALP_WEIGHT * scale, OTHER_IMPACT_BPS);
    if (orders.length > 0) {
      pendingEngine = 'scalp';
      pendingSeq = state.seq;
    }
    return orders;
  }
  return [];
}

// --- the batch loop ---------------------------------------------------------
async function onBatch(state: BarsState, batch: Batch): Promise<OrderInput[]> {
  const bar = batch.bars.find((b) => b.symbol === SYMBOL);
  if (bar === undefined) return [];
  const price = Number(BigInt(bar.c));
  const low = Number(BigInt(bar.l));

  // Fills from the orders decided on the previous bar: a filled buy opens
  // the position at its fill price; a filled sell closes the exit.
  for (const f of batch.fills) {
    if (f.symbol !== SYMBOL || f.status !== 'filled') continue;
    if (f.side === 'buy' && pendingEngine !== null) {
      pos = {
        engine: pendingEngine,
        entry: Number(BigInt(f.price)),
        peak: Number(BigInt(f.price)),
        entrySeq: state.seq,
      };
      pendingEngine = null;
    } else if (f.side === 'sell') {
      exiting = false;
    }
  }
  // A buy that never filled leaves no position: clear the stale pending
  // engine once the fill bar has passed.
  if (pendingEngine !== null && heldQty(state) === 0n && state.seq > pendingSeq + 1) {
    pendingEngine = null;
  }

  updateIndicators(price, low);

  // Keep the tracked position in step with the account.
  const qty = heldQty(state);
  if (qty === 0n) {
    if (pos !== null && !exiting) pos = null;
    if (!exiting) exiting = false;
  } else if (pos === null && pendingEngine === null && !exiting) {
    pos = { engine: 'trend', entry: price, peak: price, entrySeq: state.seq };
  }
  // A sell that never filled must not lock the bot flat forever.
  if (exiting && qty > 0n && state.seq - exitingSeq > 2) {
    exiting = false;
    if (pos === null) pos = { engine: 'trend', entry: price, peak: price, entrySeq: state.seq };
  }

  if (!started) {
    startEquity = state.equity;
    peakEquity = state.equity;
    started = true;
  }
  if (state.equity > peakEquity) peakEquity = state.equity;

  // Global brake: a 10% drawdown from the equity peak flattens everything
  // and halves later sizes for a while.
  if (pos !== null && peakEquity > 0n) {
    const ddBps = Number(((peakEquity - state.equity) * 10000n) / peakEquity);
    if (ddBps >= BRAKE_DD_BPS) {
      halvedUntil = state.seq + BRAKE_HALVE_BARS;
      return [doExit(state, price)];
    }
  }

  // Exits first: one open position, one decision per bar.
  if (pos !== null) {
    const out = exitOrder(state, price);
    if (out !== null) return [out];
    return [];
  }
  if (exiting || pendingEngine !== null) return [];

  // No new risk while warming up, too early, too late, cooling down, or
  // 6% below starting capital.
  if (state.warmingUp) return [];
  if (closes.length < MIN_HISTORY) return [];
  if (state.seq > NO_ENTRY_AFTER_SEQ) return [];
  if (state.seq <= cooldownUntil) return [];
  if (startEquity > 0n && state.equity * 100n < startEquity * BigInt(STOP_OPEN_PCT)) return [];
  if (vol90() > 0.004) return [];

  return entryOrders(state, price);
}

await runBars({ onBatch });
