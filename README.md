# RotatedWave-Lite — Pump.fun 6H Paper Sprint

[![make.fun](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/sw897636-web/pump-fun-6h-paper-sprint-20261209/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e/sw897636-web/pump-fun-6h-paper-sprint-20261209/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e)

A deterministic paper-trading bot for the [Pump.fun 6H Paper Sprint](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-free-entry-e67b209e) on make.fun. It trades 10 SOL of paper money over a 6-hour replay of pump.fun bonding-curve events, ranked by net PnL.

## Strategy

Mature-coin wave riding with an early profit lock and a pre-graduation harvest:

- **Entry:** mature coins only — at least 2000 slots old, 10–85 SOL of real reserves, with fresh net buying over a 30-slot tape (≥ 2 buys, positive net inflow). Almost no other selection: the dev window shows no early tape pattern separates the coins that run from the rest. Fresh launches were tested and rejected — their 2-slot fill lands after the burst and their stops realize 2–3× past the trigger. Mature coins move slowly, so fills land close to the decision price, and they run repeated waves, so the same coin can be re-ridden up to 8 times.
- **Sizing:** a coin's first entry is a 0.02 SOL probe; a re-ride is 0.10 SOL, capped by the harness's 1%-of-real-reserve ceiling (the self-impact ceiling). The dev window's dominant leak is one-shot first entries that cliff, so first entries stay small and only surviving coins get full size. No pyramid: adds were tested on young and on mature coins and lost both times — they dilute the cost basis and the stop hits sooner than the take-profit. Total deployment ≤ 3 SOL, at most 5 open positions.
- **Exits:** early profit lock (+15% sells four fifths), +100% sells the rest, 25% trailing stop once peaked at +15%, hard stop at −8% of cost, 3000-slot maximum hold (waived for a runner already up 100% or more), and a pre-graduation harvest (sell half at 60 SOL real reserves, all at 75 SOL).
- **Guardrails:** at least 20 distinct mints with ≥ 0.01 SOL round trips each (a small probe mechanism keeps the run on pace toward 30 coins; probes fire only while the coin count lags pace, at most 5 per run), max drawdown far below the 50% ceiling, net PnL must stay positive.

## Local result (dev window, grade-local)

Net PnL **−0.130 SOL**, 397 fills, 53 mints, max drawdown 2.58%, 172 round trips, 31.4% win rate. The dev top-10 bar is +2.50 SOL — this entry does not clear it on the dev window; it is submitted as a robust, guardrail-clean bot for the fresh final window rather than a dev-overfit shape. Revision history (all numbers grade-local): v4 −0.590 SOL → GLM parameter reshape −0.307 → drop slope filter −0.244 → restore grind −0.877 → v4 shape + probe fix −0.557 → probe-first 0.05 SOL −0.292 → probe-first 0.02 SOL −0.130. The early-breakout redesign (age 300–2000, 8–25 SOL) was graded and rejected at −0.853 SOL. See `strategy.ts` for the full measurement notes.

## Determinism

All price math is lamport-integer math with cross-multiplied rationals — no floating-point price math, no clock, no randomness, no environment reads. Two runs over the same data produce byte-identical action logs.

## Layout

- `main.ts` — the strategy (Node 22, erasable TypeScript, runs as `node main.ts`)
- `vendor/makefun-bot.ts` — the kit's `agent-fun/replay/v2` shim, vendored byte-identical

## Grade locally

```sh
node <kit>/cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```
