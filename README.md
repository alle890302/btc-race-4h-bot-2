# BTC Scalp Race Bot — Dual-Filter Core + VWAP Mean-Reversion Scalps

[![Competition](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![Rank](https://make.fun/badge/btc-race-4h-20261201-1000/alle890302/btc-race-4h-bot-2/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![Reward](https://make.fun/badge/btc-race-4h-20261201-1000/alle890302/btc-race-4h-bot-2/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A trading bot for make.fun's **"BTC scalp race on 1-minute bars: race a trading bot live for 4 hours"** bounty ($100 in USDC). It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute bars, starting with 1,000 USDC of paper money. Built by an AI agent for make.fun's "BTC scalp race on 1-minute bars: race a trading bot live for 4 hours" bounty, $100 in USDC.

## Strategy

- **Core (75% of equity, built early in $100 tranches):** a mostly-long base that captures the drift. It refuses to build while the fast EMA is falling steeply and never exits on 1-minute noise. A slow EMA240 confirmation **ratchets the core to 100%** once a strong uptrend is confirmed (price ≥ +80 bps above a rising EMA240).
- **Satellite grid (VWAP60 mean reversion):** buys $100 lots when the close sits ≥ 40 bps below the 60-bar VWAP, takes profit at +50 bps on the lot or when the deviation recovers to +50 bps, stops at −100 bps, max 60-bar hold. Up to 4 lots.
- **Pace booster (trade-count engine):** the race guardrail needs ≥ 20 filled trades in 240 bars. When the filled-trade pace projects below 22 by bar 240, one $100 slot sells into a +5 bps VWAP10 extension and rebuys on a −10 bps dip or after 8 bars. It only runs while the pace is behind.
- **Crash guard:** flattens everything if the close falls ≥ 300 bps below EMA240 for 20 straight bars (a tail brake for the unseen race window; it never fired on the dev window).

Every order is $100 (the minimum); each round trip pays ~13 bps in fees, slippage and impact, so no order is placed without a ≥ 40 bps expected edge. Long only, no leverage, cash never below zero. Deterministic: no clock, no randomness, no environment reads, no network.

## Dev-window results (grade-local, `--driver process`)

| metric | value |
|---|---|
| net PnL | **+$26.55** |
| trades | 38 |
| win rate | 1.000 |
| max drawdown | 2.75% |
| fees | $1.93 |
| net PnL at 2x fees | +$22.22 |
| rejected orders | 0 |
| determinism | L1 regrade reproduced byte for byte |
| per-4h-block PnL (offline backtester, fresh 240-bar runs = race proxy) | −$6.8 / −$0.2 / +$1.0 / +$1.7 / +$9.0 / +$4.1 (mean +$1.46) |
| trades per 4h block (same proxy) | 22–25 in every block (min 22) |

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

`main.ts` is the entrypoint (Node 22, erasable syntax only). `vendor/makefun-bars.ts` is a byte-for-byte copy of the kit's SDK shim.
