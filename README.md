# RotatedWave-Lite — Pump.fun 6H Paper Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/sw897636-web/pump-fun-6h-paper-sprint-20261209/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/sw897636-web/pump-fun-6h-paper-sprint-20261209/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) on make.fun. It trades 10 SOL of paper money over a 6-hour replay of pump.fun bonding-curve events, ranked by net PnL.

## Strategy

Multi-coin short-hold rotation with early profit locking and a pre-graduation harvest:

- **Entry:** coins at least 300 slots old, 1–60 SOL of real reserves, with accelerating buy pressure over a 40-slot tape (net inflow ≥ 0.5 SOL, ≥ 4 buys from ≥ 3 distinct wallets, price up 5–150% and within 5% of the window high, no single wallet over 60% of buy volume).
- **Sizing:** 0.06 SOL first buy, 0.03 SOL pyramid adds only into strength, max 0.12 SOL per coin; each buy capped at 0.5% of the coin's real reserve so our own fill barely moves the curve. Total deployment ≤ 3 SOL, at most 5 open positions.
- **Exits:** take-profit ladder (+25% sell a third, +60% sell another third), 15% trailing stop once peaked at +25%, hard stop at −12% of cost, 45-minute maximum hold, and a pre-graduation harvest (sell half at 60 SOL real reserves, all at 75 SOL).
- **Guardrails:** at least 20 distinct mints with ≥ 0.01 SOL round trips each (a small probe mechanism keeps the run on pace toward 30 coins / 200 fills), max drawdown far below the 50% ceiling, net PnL must stay positive.

## Determinism

All price math is lamport-integer math with cross-multiplied rationals — no floating-point price math, no clock, no randomness, no environment reads. Two runs over the same data produce byte-identical action logs.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, runs as `node main.ts`)
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` shim, vendored byte-identical

## Grade locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
