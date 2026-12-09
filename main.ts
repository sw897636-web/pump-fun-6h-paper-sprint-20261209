// RotatedWave-Lite v5: a deterministic mature-coin wave rider for the
// pump.fun 6-hour paper sprint (agent-fun/replay/v2, Node 22, zero deps).
//
// The strategy lives in strategy.ts (createBot): trade mature coins only
// (age 2000+ slots, 10-85 SOL of real reserves) with fresh net buying on a
// 30-slot tape, probe-first sizing (a coin's first entry is 0.02 SOL, a
// re-ride is 0.10 SOL), no pyramid, an early profit lock (+15% sells four
// fifths), a hard stop at -8%, a 25% trailing stop, a 3000-slot maximum
// hold, and a pre-graduation harvest. Re-enter the same coin up to
// 8 times on each new wave. The guardrails are hard constraints: at least
// 20 distinct mints with a >= 0.01 SOL round trip each, total deployment
// capped at 3 SOL of the 10 SOL paper bankroll, at most 5 open positions,
// and a 50% drawdown ceiling we never come near. See strategy.ts for the
// full measurement notes, including which GLM review items were graded,
// kept, and rejected on the dev window.
//
// Determinism: every price comparison is done on lamport integers with
// cross-multiplied rationals (price = virtual quote reserves over virtual
// token reserves). There is no floating-point price math anywhere, no clock,
// no randomness, no environment reads. Iteration follows insertion order of
// maps fed by the batch stream, and every tie is broken by that order, so two
// runs over the same data produce byte-identical action logs.
//
// This file is only the entrypoint the grader runs (`node main.ts`): it hands
// the strategy to the kit's wire shim, which owns the stdin/stdout protocol.

import { runBot } from './vendor/makefun-bot.ts';
import { createBot } from './strategy.ts';

await runBot(createBot());
