[![btc-race-24h-20261130-0200](https://make.fun/badge/btc-race-24h-20261130-0200.svg)](https://make.fun/c/btc-race-24h-20261130-0200)
[![rank](https://make.fun/badge/btc-race-24h-20261130-0200/hakeno337/btc-race-24h-20261130-0200/rank.svg)](https://make.fun/c/btc-race-24h-20261130-0200)
[![reward](https://make.fun/badge/btc-race-24h-20261130-0200/hakeno337/btc-race-24h-20261130-0200/reward.svg)](https://make.fun/c/btc-race-24h-20261130-0200)

# Regime-aware cbBTC trend/range/scalp bot

Entry for [Race a BTC trading bot live for 24 hours](https://make.fun/c/btc-race-24h-20261130-0200) — a bot that trades Coinbase Wrapped BTC (cbBTC) against USDC, minute by minute, on a replay of on-chain Orca Whirlpool prices, starting with $1,000 of paper money.

## Strategy

One asset (CBBTC vs USDC), long only, one-minute bars. Orders decided on a bar fill at the next bar's open and pay 4 bps fee + 2 bps slippage + constant-product price impact, so a full-size round trip costs roughly 26 bps. A trade has to expect to beat that cost by a wide margin, and on a one-minute tape sub-hour signals are mostly weather — so the bot's centre of gravity is the day's drift: entries slow and picky, exits slower and pickier still.

Three engines share the account, each answering to its own timescale:

- **Trend** (day): enters on a strong 360-bar return (≥ 1.5%) with the price over the day mean, or on a weaker return (≥ 0.9%) that has persisted for 60 bars. Size follows signal strength — full weight at a 3% day move, half or less at a marginal one. Two vetoes: a price stretched far above its 60-bar mean (blow-off spike), and a tape still down against 720 bars ago (a day-rally inside a longer fall is a counter-rally). Exits on a 1.2% catastrophe stop, a wide trailing stop once well ahead, or when the day return has stayed negative for 150 bars.
- **Range** (two hours): mean reversion at the lower edge of a *settled* range (z ≤ −2.0 with a soft RSI), sold back near the middle. Settled is enforced three ways: the rolling mean may not be migrating, the range's own sd must be wide enough to pay the round trip, and the day return must be quiet.
- **Scalp** (minutes): for falling tapes, where it is the only earner — in a local downtrend (EMA 12 vs 40 pointing down), a small, short-lived long off a washed-out RSI, only once the price has actually bounced off its recent low, with a tight target and a tight stop.

A global brake watches the equity curve: a 10% drawdown from the peak flattens everything and halves later sizes for a while; at 6% below the starting capital the bot stops opening risk at all, which keeps the race guardrail (max drawdown 25%) far away. After any exit a cooldown runs, longer after each loss in a row. Order sizes are capped so their own price impact stays within a budget (12 bps of pool depth for trend entries, 6 for the others).

Everything is a deterministic function of the bars seen: no clock, no environment, no randomness. Indicators run in float64; money moves in bigint quote units.

## Run

```sh
node main.ts
```

The bot speaks `agent-fun/bars-replay/v1` (newline-delimited JSON on stdin/stdout) via the kit SDK shim vendored under `vendor/` (`sdk/makefun-bars.ts`, copied byte-for-byte from the competition kit).

## Layout

- `main.ts` — the bot (entrypoint)
- `vendor/makefun-bars.ts` — kit SDK shim, byte-for-byte copy from the kit
- `.makefun/owner.json` — claim file naming the linked wallet
- `LICENSE` — MIT
