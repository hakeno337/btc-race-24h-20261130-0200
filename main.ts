// Regime-aware cbBTC bot for agent-fun/bars-replay/v1 (make.fun "Race a BTC trading bot").
//
// One asset (CBBTC vs USDC), long only, $1,000 of paper money, one-minute bars. The harness
// sends a hello message first (universe, capital, caps, fees, phase seed), then one batch per
// minute of the window, then done. Every batch carries the bar that just closed, the fills of
// the orders sent on the previous batch, and the account; the bot answers each batch with
// exactly one reply echoing its seq. Orders decided on a bar fill at the next bar's open and
// pay 4 bps fee + 2 bps modelled slippage + constant-product price impact against that bar's
// pool depth, so a full-size round trip costs roughly 26 bps.
//
// Two facts shape everything below. First, a trade must expect to beat that cost by a wide
// margin. Second, on a one-minute tape (per-bar return sd ~8 bps) sub-hour signals are mostly
// weather: the house's own crossover bot loses a tenth of its stake whipsawing on this tape,
// while simply holding through it wins. So the bot's centre of gravity is the day's drift, and
// it is built as two mismatched halves - entries slow and picky, exits slower and pickier still.
//
// Three engines share the account, each answering to its own timescale:
//   - The trend engine answers to the day: the return over the last 120 bars, rate-scaled while
//     fewer exist. It enters when that return is strong (>= 1.0%) with the price over the day
//     mean, or when a weaker return (>= 0.6%) has persisted for 30 bars with the price further
//     over the mean (a slow grind is a trend too). Size follows signal strength - full weight at
//     a 3% day move, half or less at a marginal one, because a marginal signal is a coin flip
//     and coin flips are not worth full size. Two vetoes: a price stretched far above its
//     60-bar mean (a blow-off spike, let it settle), and a tape still down against 720 bars ago
//     (a day-rally inside a longer fall is a counter-rally; longs do not fight the longer tape).
//     Once on, the position is left alone: it exits on a 1.2% catastrophe stop, a wide trailing
//     stop once well ahead, or when the day return has stayed negative for 30 bars - entry and
//     exit read the trend at different strengths, so a trend that flickers costs one trade, not
//     five. After a trend exit, 60 bars must pass before the next trend entry.
//   - The range engine answers to two hours: mean reversion at the lower edge of a *settled*
//     range (z <= -2.0 with a soft RSI), sold back near the middle. Settled is enforced three
//     ways: the rolling mean may not be migrating (a migrating mean is a slow trend, and its
//     lower edge is a falling knife), the range's own sd must be wide enough to pay the round
//     trip, and the day return must be quiet - a ranged-looking tape inside a day-trend is the
//     trend resting, not a range to fade.
//   - The scalp engine answers to minutes, and exists for falling tapes, where it is the only
//     earner: in a local downtrend (an EMA pair, 12 vs 40, pointing down), a small, short-lived
//     long off a washed-out RSI, only once the price has actually bounced off its recent low,
//     with a tight target and a tight stop.
// A global brake watches the equity curve: a 10% drawdown from the peak flattens everything and
// halves later sizes for a while; at 6% below the starting capital the bot stops opening risk at
// all, which keeps the race guardrail (max drawdown 25%) far away. After any exit a cooldown
// runs, longer after each loss in a row, so a tape that keeps faking the bot out charges it less
// and less often. Order sizes are capped so their own price impact stays within a budget
// (12 bps of pool depth for trend entries, 6 for the others).
//
// Everything is a deterministic function of the bars seen: no clock, no environment, no random.
// Indicators run in float64 on + - * / and comparisons alone; money moves in bigint quote units.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ------------------------------------------------------------------ parameters

const P = {
  emaFast: 12, // fast EMA span, bars
  emaSlow: 40, // slow EMA span, bars: the regime pair
  slopeBars: 15, // bars over which the slow EMA's slope is measured
  zWindow: 120, // rolling mean/sd window for the z-score
  volWindow: 90, // rolling window of 1-bar log returns for volatility
  rsiPeriod: 14,
  trendGapBps: 25, // |EMA fast - slow| / price, bps, to call a trend
  slopeBps: 5, // slow EMA slope over slopeBars, bps, to confirm the trend's direction
  minHistory: 210, // bars before any entry is considered

  dayBars: 120, // bars over which the day-trend is measured (rate-scaled while fewer exist)
  dayRetStrong: 0.01, // day-trend entry, burst path: the 120-bar return, rate-scaled
  dayRetWeak: 0.006, // day-trend entry, grind path: a lower return, but persistent...
  dayPersistBars: 30, // ...for this many consecutive bars, with the price over the day mean
  dayExitRet: 0, // a trend position exits when the day return stays under this...
  dayMeanMargin: 0.002, // entry needs the price this far above the day mean
  dayMeanMarginGrind: 0.004, // the grind path needs it this far above
  stretchMean: 60, // anti-stretch reference mean, bars
  stretchMax: 0.015, // a trend entry waits when price is more than this above the 60-bar mean
  contextExitBars: 30, // ...for this many bars (hysteresis: enter strong, leave weak)
  trendLockBars: 60, // bars after a trend exit before any new trend entry
  catStop: 0.008, // catastrophe stop on a trend position, share of entry

  trendWeight: 0.95, // share of equity held in a confirmed uptrend
  rangeWeight: 0.45, // share of equity for a range-edge buy
  scalpWeight: 0.18, // share of equity for a downtrend bounce scalp
  trendImpactBps: 12, // own-impact budget for a trend entry, bps of pool depth
  scalpImpactBps: 6, // own-impact budget for range/scalp entries

  trailVolMult: 9, // trailing stop = this x per-bar volatility, clamped below
  trailMin: 0.012,
  trailMax: 0.02,
  trailArmGain: 0.01, // trailing stop arms once the position is up this much

  rangeZ: -2.0, // z at or under which a range buy triggers
  rangeRsi: 38, // RSI must be at or under this for a range buy
  rangeGapBps: 22, // a range entry needs |EMA gap| at or under this, bps
  rangeDriftBps: 18, // ...and the z-window mean may not have migrated more than this in 60 bars
  rangeSdMin: 0.0022, // ...and the range's own sd must be at least this share of price
  rangeStopVolMult: 3, // range hard stop = this x per-bar volatility, clamped below
  rangeStopMin: 0.0075,
  rangeStopMax: 0.01,
  rangeGain: 0.005, // range take-profit, share of entry
  rangeTargetZ: -0.2, // or exit when z recovers to this
  rangeMaxBars: 90, // range time stop, bars

  scalpRsi: 22, // RSI at or under this arms a bounce scalp
  scalpBounceBps: 30, // price must be this far above the 60-bar low, bps
  lowWindow: 60,
  scalpTarget: 0.005, // scalp take-profit, share of entry
  scalpStop: 0.0045, // scalp stop, share of entry
  scalpMaxBars: 30, // scalp time stop, bars

  cooldownBars: 10, // bars after an exit before any re-entry
  trendReentryBars: 5, // bars after an exit before a trend re-entry
  lossCooldownBars: 30, // extra cooldown per consecutive losing round trip, capped
  brakeDd: 0.1, // equity drawdown from peak that trips the brake
  brakeBars: 240, // bars the brake halves sizes for
  haltBelowStart: 0.94, // equity under this share of the start flattens and halts entries
};

// ------------------------------------------------------------------ indicators

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

function emaNew(span: number): Ema {
  return { span, warm: [], value: null };
}

function emaStep(e: Ema, x: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (x - e.value);
    return;
  }
  e.warm.push(x);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, v) => a + v, 0) / e.span;
}

/** Wilder RSI over the closes seen so far; null until it has period + 1 closes. */
class Rsi {
  #period: number;
  #prev: number | null = null;
  #gain = 0;
  #loss = 0;
  #seeded = 0;
  value: number | null = null;

  constructor(period: number) {
    this.#period = period;
  }

  step(close: number): void {
    if (this.#prev === null) {
      this.#prev = close;
      return;
    }
    const d = close - this.#prev;
    this.#prev = close;
    const g = d > 0 ? d : 0;
    const l = d < 0 ? -d : 0;
    if (this.#seeded < this.#period) {
      this.#gain += g;
      this.#loss += l;
      this.#seeded++;
      if (this.#seeded === this.#period) {
        this.#gain /= this.#period;
        this.#loss /= this.#period;
        this.value = this.#loss === 0 ? 100 : 100 - 100 / (1 + this.#gain / this.#loss);
      }
      return;
    }
    this.#gain = (this.#gain * (this.#period - 1) + g) / this.#period;
    this.#loss = (this.#loss * (this.#period - 1) + l) / this.#period;
    this.value = this.#loss === 0 ? 100 : 100 - 100 / (1 + this.#gain / this.#loss);
  }
}

// ------------------------------------------------------------------ bot state

type Kind = 'trend' | 'range' | 'scalp';
type Regime = 'up' | 'down' | 'range';

const closes: number[] = [];
const rets: number[] = [];
const emaFast = emaNew(P.emaFast);
const emaSlow = emaNew(P.emaSlow);
const slowHist: number[] = [];
const rsi = new Rsi(P.rsiPeriod);

let kind: Kind | null = null; // what the open position is managed as
let pendingKind: Kind | null = null; // kind of a buy sent but not yet seen filled
let entryPrice = 0; // mean entry price of the open position, USDC
let peakPrice = 0; // highest close since the position opened
let heldBars = 0;
let contextLost = 0; // consecutive bars the day-trend has been gone, while long a trend position
let dayUpStreak = 0; // consecutive bars the weak day-trend condition has held
let trendLockUntil = -1; // no trend entries before this seq (set when a trend position closes)
let cooldownUntil = -1;
let equityPeak = 0n;
let brakeUntil = -1;
let halted = false;
let equityAtEntry = 0n; // equity when the open position's buy was sent
let consecLosses = 0; // losing round trips in a row

/** Set true while tuning: entries and exits explain themselves on stderr (never stdout). */
const DEBUG = false;
const log = (...xs: unknown[]) => {
  if (DEBUG) console.error(...xs);
};

const clamp = (x: number, lo: number, hi: number) => (x < lo ? lo : x > hi ? hi : x);

/** Mean and population sd of the last n values (all of them when fewer). */
function meanSd(xs: number[], n: number): { mean: number; sd: number } {
  const w = xs.slice(xs.length - n);
  const mean = w.reduce((a, v) => a + v, 0) / w.length;
  const sd = Math.sqrt(w.reduce((a, v) => a + (v - mean) * (v - mean), 0) / w.length);
  return { mean, sd };
}

/** The largest notional whose own impact on the latest close's depth stays within capBps. */
function impactCap(state: BarsState, symbol: string, capBps: number): bigint {
  const depth = state.depthAt(symbol);
  if (depth === null || depth.length === 0) return 0n;
  let min = depth[0]!;
  for (const d of depth) if (d < min) min = d;
  // impact of amount a over hops is a * sum(1/Di); bounding a by min(D) * cap keeps it under cap.
  return (min * BigInt(capBps)) / 10_000n;
}

/** A buy order for a target share of equity, bounded by cash, the weight cap and the impact cap. */
function buyOrder(state: BarsState, symbol: string, weight: number, impactBps: number, slipBps: number): OrderInput | null {
  const scaled = state.seq < brakeUntil ? weight / 2 : weight;
  let notional = (state.equity * BigInt(Math.round(scaled * 10_000))) / 10_000n;
  if (state.cash < notional) notional = state.cash;
  const room = state.weightRoom(symbol);
  if (room < notional) notional = room;
  const cap = impactCap(state, symbol, impactBps);
  if (cap < notional) notional = cap;
  if (notional < BigInt(state.hello.fees.min_notional_quote_units)) return null;
  equityAtEntry = state.equity;
  log(`bar ${state.seq} buy ${symbol} notional ${(Number(notional) / 1e6).toFixed(0)}`);
  return { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: slipBps };
}

function sellAll(state: BarsState, symbol: string, slipBps: number): OrderInput | null {
  const held = state.positions.get(symbol);
  if (held === undefined || held.qty === 0n) return null;
  return { side: 'sell', symbol, qty: held.qty, max_slippage_bps: slipBps };
}

await runBars({
  onBatch(state, batch) {
    const bar = batch.bars.find((b) => b.symbol === 'CBBTC');
    if (bar === undefined) return [];
    const symbol = bar.symbol;
    const price = Number(bar.c) / 100_000; // closes are at price_scale 5
    closes.push(price);
    if (closes.length > 1) {
      rets.push(Math.log(price / closes[closes.length - 2]!));
      if (rets.length > P.volWindow) rets.shift();
    }
    if (closes.length > 720) closes.shift();
    emaStep(emaFast, price);
    emaStep(emaSlow, price);
    if (emaSlow.value !== null) {
      slowHist.push(emaSlow.value);
      if (slowHist.length > P.slopeBars + 1) slowHist.shift();
    }
    rsi.step(price);

    if (state.equity > equityPeak) equityPeak = state.equity;
    if (state.warmingUp) return [];

    // ------------------------------------------------------------ position bookkeeping
    const held = state.positions.get(symbol);
    if (held !== undefined && held.qty > 0n) {
      if (kind === null) {
        kind = pendingKind ?? 'trend';
        entryPrice = (Number(held.cost) / 1e6) / (Number(held.qty) / 1e8);
        peakPrice = price;
        heldBars = 0;
        contextLost = 0;
      }
      pendingKind = null;
      if (price > peakPrice) peakPrice = price;
      heldBars++;
    } else {
      if (kind !== null) {
        // The position closed (an exit filled, or the tape shows none): score the round trip
        // and start the cooldown, longer after each loss in a row.
        if (kind === 'trend') trendLockUntil = Math.max(trendLockUntil, state.seq + P.trendLockBars);
        kind = null;
        if (equityAtEntry > 0n) {
          consecLosses = state.equity < equityAtEntry ? consecLosses + 1 : 0;
          equityAtEntry = 0n;
        }
        const cd = P.cooldownBars + P.lossCooldownBars * Math.min(consecLosses, 3);
        cooldownUntil = Math.max(cooldownUntil, state.seq + cd);
        log(`bar ${state.seq} flat, consecLosses ${consecLosses}, cooldown ${cd}`);
      }
      // A buy sent last batch that left no position was rejected; do not wait on it.
      if (pendingKind !== null) pendingKind = null;
    }

    // ------------------------------------------------------------ measurements
    let volBps = 12;
    if (rets.length >= 30) volBps = meanSd(rets, P.volWindow).sd * 10_000;
    let regime: Regime = 'range';
    let gapBps = 0;
    if (emaFast.value !== null && emaSlow.value !== null && slowHist.length > P.slopeBars) {
      gapBps = ((emaFast.value - emaSlow.value) / price) * 10_000;
      const slopeBps = ((emaSlow.value - slowHist[0]!) / price) * 10_000;
      if (gapBps > P.trendGapBps && slopeBps > P.slopeBps) regime = 'up';
      else if (gapBps < -P.trendGapBps && slopeBps < -P.slopeBps) regime = 'down';
    }
    // The day-trend: the return over the last dayBars bars, rate-scaled while fewer exist (so a
    // strong young tape reads as what it is), and where the price sits against that window's
    // mean. This, not the EMA pair, is what a trend position answers to: at one-minute noise
    // levels, sub-hour signals are mostly weather, and the day's drift is the only climate.
    const nDay = Math.min(P.dayBars, closes.length - 1);
    let dayRetRate = 0;
    let meanDay = price;
    let mean60 = price;
    if (nDay > 0) {
      dayRetRate = (price / closes[closes.length - 1 - nDay]! - 1) * (P.dayBars / nDay);
      meanDay = closes.slice(closes.length - nDay).reduce((a, v) => a + v, 0) / nDay;
    }
    if (closes.length >= P.stretchMean) mean60 = closes.slice(closes.length - P.stretchMean).reduce((a, v) => a + v, 0) / P.stretchMean;
    // Entry and exit read the day-trend at different strengths (hysteresis): a position is
    // opened on a strong or persistent trend, and closed only when the trend is really gone.
    const dayStrong = closes.length >= 150 && dayRetRate >= P.dayRetStrong && price >= meanDay * (1 + P.dayMeanMargin);
    const dayWeak = closes.length >= 150 && dayRetRate >= P.dayRetWeak && price >= meanDay * (1 + P.dayMeanMargin);
    dayUpStreak = dayWeak ? dayUpStreak + 1 : 0;
    const dayGrind = dayUpStreak >= P.dayPersistBars && price >= meanDay * (1 + P.dayMeanMarginGrind);
    const dayUp = dayStrong || dayGrind;
    const dayAlive = dayRetRate >= P.dayExitRet;

    const trailPct = clamp((P.trailVolMult * volBps) / 10_000, P.trailMin, P.trailMax);
    const rangeStopPct = clamp((P.rangeStopVolMult * volBps) / 10_000, P.rangeStopMin, P.rangeStopMax);

    // ------------------------------------------------------------ global brake
    if (equityPeak > 0n && state.equity * 100n < equityPeak * BigInt(Math.round((1 - P.brakeDd) * 100))) {
      if (held !== undefined) {
        const o = sellAll(state, symbol, 1000);
        return o ? [o] : [];
      }
      brakeUntil = Math.max(brakeUntil, state.seq + P.brakeBars);
    }
    if (state.equity * 100n < BigInt(state.hello.capital.quote_units) * BigInt(Math.round(P.haltBelowStart * 100))) {
      halted = true;
      if (held !== undefined) {
        const o = sellAll(state, symbol, 1000);
        return o ? [o] : [];
      }
    }

    // ------------------------------------------------------------ exits
    if (held !== undefined && kind !== null) {
      const value = state.value(symbol, held.qty);
      const pnl = Number(value) / Number(held.cost) - 1;
      let exit: OrderInput | null = null;
      let why = '';
      if (kind === 'trend') {
        contextLost = dayAlive ? 0 : contextLost + 1;
        if (price <= entryPrice * (1 - P.catStop)) { exit = sellAll(state, symbol, 1000); why = 'catastrophe stop'; }
        else if (peakPrice >= entryPrice * (1 + P.trailArmGain) && price <= peakPrice * (1 - trailPct)) { exit = sellAll(state, symbol, 800); why = 'trailing stop'; }
        else if (contextLost >= P.contextExitBars) { exit = sellAll(state, symbol, 300); why = 'day-trend lost'; }
      } else if (kind === 'range') {
        if (price <= entryPrice * (1 - rangeStopPct)) { exit = sellAll(state, symbol, 1000); why = 'range stop'; }
        else if (pnl >= P.rangeGain) { exit = sellAll(state, symbol, 300); why = 'range gain'; }
        else if (heldBars >= P.rangeMaxBars) { exit = sellAll(state, symbol, 300); why = 'range time'; }
        else {
          const { mean, sd } = meanSd(closes, P.zWindow);
          if (sd > 0 && (price - mean) / sd >= P.rangeTargetZ) { exit = sellAll(state, symbol, 300); why = 'range z'; }
        }
      } else {
        // scalp
        if (price <= entryPrice * (1 - P.scalpStop)) { exit = sellAll(state, symbol, 1000); why = 'scalp stop'; }
        else if (pnl >= P.scalpTarget) { exit = sellAll(state, symbol, 300); why = 'scalp target'; }
        else if (heldBars >= P.scalpMaxBars) { exit = sellAll(state, symbol, 300); why = 'scalp time'; }
        else if (regime !== 'down' && heldBars >= 10 && pnl < 0) { exit = sellAll(state, symbol, 300); why = 'scalp regime'; }
      }
      if (exit) {
        log(`bar ${state.seq} exit ${kind} (${why}) pnl ${(pnl * 100).toFixed(2)}%`);
        return [exit];
      }
      return [];
    }

    // ------------------------------------------------------------ entries
    if (halted || closes.length < P.minHistory) return [];
    const trendWait = cooldownUntil - P.cooldownBars + P.trendReentryBars;
    if (state.seq < cooldownUntil && state.seq < trendWait) return [];

    if (dayUp) {
      if (state.seq < trendWait || state.seq < trendLockUntil) return [];
      // The day-trend is the entry signal; two vetoes. A blow-off: a price stretched far above
      // its 60-bar mean is a spike to let settle, not a trend to pay up for. And a tape still
      // down over its longer history (720 bars, or all of it): a day-scale rally inside a
      // longer fall is a counter-rally, and longs do not fight the longer tape.
      const longAgo = closes[Math.max(0, closes.length - 1 - 720)]!;
      if (price > longAgo && price <= mean60 * (1 + P.stretchMax)) {
        // Size follows signal strength: a 3% day move is a trend to ride at full weight; a
        // marginal one is a coin flip, and coin flips are taken at reduced weight or less.
        const scale = clamp(dayRetRate / 0.03, 0.6, 1);
        const o = buyOrder(state, symbol, P.trendWeight * scale, P.trendImpactBps, 300);
        if (o) {
          pendingKind = 'trend';
          log(`bar ${state.seq} -> trend (dayRet ${(dayRetRate * 100).toFixed(2)}%)`);
          return [o];
        }
      }
      return [];
    }
    if (state.seq < cooldownUntil) return [];
    if (regime === 'range') {
      const { mean, sd } = meanSd(closes, P.zWindow);
      // A range whose mean is migrating is a slow trend wearing a range's clothes: its lower
      // edge is a falling knife. And a range narrower than the round trip's cost pays nobody.
      let driftBps = 0;
      if (closes.length > P.zWindow + 60) {
        const past = closes.slice(closes.length - 60 - P.zWindow, closes.length - 60);
        const pastMean = past.reduce((a, v) => a + v, 0) / past.length;
        driftBps = Math.abs(((mean - pastMean) / price) * 10_000);
      }
      if (sd > 0 && sd / price >= P.rangeSdMin && rsi.value !== null && Math.abs(gapBps) <= P.rangeGapBps && driftBps <= P.rangeDriftBps && Math.abs(dayRetRate) < P.dayRetWeak) {
        const z = (price - mean) / sd;
        if (z <= P.rangeZ && rsi.value <= P.rangeRsi) {
          const o = buyOrder(state, symbol, P.rangeWeight, P.scalpImpactBps, 150);
          if (o) {
            pendingKind = 'range';
            log(`bar ${state.seq} -> range (z ${z.toFixed(2)})`);
            return [o];
          }
        }
      }
      return [];
    }
    // regime down: a small bounce scalp, only once the price has actually bounced
    if (regime !== 'down') return [];
    if (rsi.value !== null && rsi.value <= P.scalpRsi) {
      const low = Math.min(...closes.slice(closes.length - P.lowWindow));
      const prev = closes[closes.length - 2]!;
      if (price >= low * (1 + P.scalpBounceBps / 10_000) && price > prev) {
        const o = buyOrder(state, symbol, P.scalpWeight, P.scalpImpactBps, 150);
        if (o) {
          pendingKind = 'scalp';
          log(`bar ${state.seq} -> scalp (rsi ${rsi.value.toFixed(0)})`);
          return [o];
        }
      }
    }
    return [];
  },
});
