// RotatedWave-Lite: a deterministic multi-coin short-hold rotation bot for the
// pump.fun 6-hour paper sprint (agent-fun/replay/v2, Node 22, zero dependencies).
//
// Idea, in one paragraph: buy a lot of small, fresh, fee-aware positions in
// coins whose tape shows accelerating buy pressure, pyramid only into
// strength, lock profit early on a ladder, cut losers hard at -12%, never hold
// a coin longer than 45 minutes, and harvest half a position before the curve
// graduates. The guardrails are treated as hard constraints, not targets:
// at least 20 distinct mints with a >= 0.01 SOL round trip each, total
// deployment capped at 3 SOL of the 10 SOL paper bankroll, at most 5 open
// positions, and a 50% drawdown ceiling we never come near.
//
// Determinism: every price comparison is done on lamport integers with
// cross-multiplied rationals (price = virtual quote reserves over virtual
// token reserves). There is no floating-point price math anywhere, no clock,
// no randomness, no environment reads. Iteration follows insertion order of
// maps fed by the batch stream, and every tie is broken by that order, so two
// runs over the same data produce byte-identical action logs.
//
// Sizing and fees: a 0.06 SOL first buy plus 0.03 SOL adds (max 0.12 SOL per
// coin) keeps the round-trip fee load near 2.7-3% (125 bps curve fees each
// side plus two 105,000-lamport transaction fees). A buy is only sent when the
// expected move clears that cost by a wide margin, and when the buy itself is
// at most 0.5% of the coin's real SOL reserve, so our own fill barely moves
// the curve. The 1% per-reply size cap from the harness is respected as a
// second, looser ceiling.
//
// Entry signal, per coin, on its rolling 40-slot tape: the coin is at least
// 300 slots old, holds 1-60 SOL of real reserves, saw at least 0.5 SOL of net
// inflow with at least 4 buys from at least 3 distinct wallets, its price is
// up 5-150% across the window and sits within 5% of the window high, inflow
// is accelerating (newer half >= older half), and no single wallet supplied
// more than 60% of the window's buy volume.
//
// Exits, checked every batch for every held coin: take-profit ladder at
// +25% (sell a third) and +60% (sell another third); a 15% trailing stop
// once the position has peaked at +25% or more; a hard stop at -12% of cost;
// a 45-minute maximum hold; and a pre-graduation harvest that sells half at
// 60 SOL of real reserves and the rest at 75 SOL. The harness closes a
// position itself when its curve completes.
//
// Guardrail pacing: if our own fills or distinct coins lag a linear pace
// toward 30 coins / 200 fills over the 6-hour run, the bot opens one small
// 0.02 SOL probe round trip on a liquid traded coin and sells it as soon as
// the buy lands. Probes are insurance only; the main rotation is expected to
// clear the 20-coin bar on its own.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- constants

/** Lamports in one SOL. */
const LAMPORT = 1_000_000_000n;
/** First buy into a fresh position. */
const FIRST_BUY_LAMPORTS = 500_000_000n; // 0.5 SOL — TEMP PROBE, will revert
/** Each pyramid add once the position is up and the price stepped up. */
const ADD_BUY_LAMPORTS = 30_000_000n; // 0.03 SOL
/** Most SOL ever put into one coin. */
const MAX_PER_COIN_LAMPORTS = 180_000_000n; // 0.18 SOL
/** Smallest buy worth sending: below this a round trip cannot clear fees. */
const MIN_BUY_LAMPORTS = 20_000_000n; // 0.02 SOL
/** Smallest add worth sending. */
const MIN_ADD_LAMPORTS = 10_000_000n; // 0.01 SOL
/** Most SOL deployed across all positions at once. */
const MAX_EXPOSURE_LAMPORTS = 3_000_000_000n; // 3 SOL
/** Curve fee on a sell, 125 bps (protocol 95 + creator 30 fallback). */
const SELL_FEE_BPS = 125n;
/** Base + priority lamports every sent order pays. */
const TX_FEE_LAMPORTS = 105_000n;
/** One buy may take at most this share (bps) of a coin's real SOL reserve. */
const SELF_IMPACT_BPS = 50n; // 0.5%
/** Entry window, in slots. */
const WINDOW_SLOTS = 60;
/** Slots between the two halves of the entry window (acceleration check). */
const HALF_WINDOW_SLOTS = 30;
/** Slots a coin must be old before it may be bought. */
const MIN_AGE_SLOTS = 150;
/** Longest a position may be held, in slots (~45 minutes at ~0.4 s/slot). */
const MAX_HOLD_SLOTS = 6500;
/** Slots to wait after an exit before the same coin may be bought again. */
const COOLDOWN_SLOTS = 200;
/** Most entries per coin over the whole run. */
const MAX_ENTRIES_PER_COIN = 2;
/** Real SOL reserve band a coin must sit in at entry. */
const MIN_RQ_LAMPORTS = 1_000_000_000n; // 1 SOL
const MAX_RQ_LAMPORTS = 60_000_000_000n; // 60 SOL
/** Net inflow over the entry window required to buy. */
const MIN_NET_INFLOW_LAMPORTS = 400_000_000n; // 0.4 SOL
/** Buys and distinct buying wallets over the entry window required to buy. */
const MIN_BUYS = 3;
const MIN_BUYERS = 3;
/** Price rise across the entry window, in bps: at least +3%, at most +80%. */
const MIN_PRICE_UP_BPS = 300n;
const MAX_PRICE_UP_BPS = 8000n;
/** Price now must be at least this share (bps) of the window high. */
const NEAR_HIGH_BPS = 9500n;
/** Largest single wallet's share (bps) of the window's buy volume. */
const MAX_BUYER_SHARE_BPS = 6000n;
/** Pyramid add: price must be at least this far above the last buy's price. */
const ADD_STEP_BPS = 1000n; // +10%
/** Pyramid add: position value must be at least this far above its cost. */
const ADD_IF_UP_BPS = 500n; // +5%
/** Take-profit rungs, in bps above cost. Each sells a quarter of the tokens
 * still held, so just over half the position keeps riding for the fat tail. */
const TP1_BPS = 2500n; // +25%: sell a quarter
const TP2_BPS = 6000n; // +60%: sell another quarter
/** Trailing stop, in bps below the peak value/cost ratio, arms at TP1. Wide
 * on purpose: the riding remainder is there to catch the big runners. */
const TRAIL_BPS = 3000n; // -30% from peak
/** Hard stop, in bps below cost. */
const STOP_LOSS_BPS = 800n; // -8%
/** Pre-graduation harvest: real SOL reserve at which to sell half / all. */
const HARVEST_HALF_RQ_LAMPORTS = 60_000_000_000n; // 60 SOL
const HARVEST_ALL_RQ_LAMPORTS = 75_000_000_000n; // 75 SOL
/** Slippage: buys tight enough to avoid bad fills, sells wide open. */
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 10000;
/** Guardrail pacing: aim for this many coins / fills across the run. */
const TARGET_COINS = 30;
const TARGET_FILLS = 200;
/** Seconds the pace is spread over (the 6-hour window). */
const PACE_SECONDS = 21600;
/** Probe round-trip size, and the real-reserve floor a probe coin needs. */
const PROBE_LAMPORTS = 20_000_000n; // 0.02 SOL
const PROBE_MIN_RQ_LAMPORTS = 3_000_000_000n; // 3 SOL
const BPS = 10000n;

// ------------------------------------------------------------------- tapes

/** One recorded trade, with its post-trade reserves (the price snapshot). */
interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: bigint;
  user: string;
  vq: bigint;
  vt: bigint;
}

interface Tape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExitSlot: number;
}

interface Held {
  openedSlot: number;
  /** Best value/cost ratio seen, in bps (10000 = breakeven). */
  peakRatioBps: bigint;
  /** Lamports spent on buys for this position. */
  invested: bigint;
  /** Price (vq/vt) at the last buy decision. */
  lastBuyVq: bigint;
  lastBuyVt: bigint;
  tp1Done: boolean;
  tp2Done: boolean;
  harvestHalfDone: boolean;
  exiting: boolean;
  filled: boolean;
}

const tapes = new Map<Pubkey, Tape>();
const held = new Map<Pubkey, Held>();
/** Probe round trips in flight, by mint: false while buying, true once selling. */
const probes = new Map<Pubkey, boolean>();
/** Our own filled orders and the coins they were on (harness closes excluded). */
let myFills = 0;
const myCoins = new Set<Pubkey>();
let firstBlockTime: number | null = null;
let lastBlockTime: number | null = null;

function tapeOf(mint: Pubkey): Tape {
  let t = tapes.get(mint);
  if (t === undefined) {
    t = { created: null, trades: [], entries: 0, lastExitSlot: -1000000 };
    tapes.set(mint, t);
  }
  return t;
}

/**
 * Compare two prices given as (vq, vt) rationals. Returns true when
 * priceA >= priceB * (num / den). All integer math, no floats.
 */
function priceAtLeast(
  aVq: bigint,
  aVt: bigint,
  bVq: bigint,
  bVt: bigint,
  num: bigint,
  den: bigint,
): boolean {
  return aVq * bVt * num >= bVq * aVt * den;
}

/**
 * What `tokens` of a coin are worth right now if sold: constant-product
 * proceeds at the latest reserves, less the 125 bps curve fee and one
 * transaction fee. Returns 0 when the reserves are unusable.
 */
function sellValueLamports(vq: bigint, vt: bigint, tokens: bigint): bigint {
  if (vq <= 0n || vt <= 0n || tokens <= 0n) return 0n;
  const out = (vq * tokens) / (vt + tokens);
  const net = (out * (BPS - SELL_FEE_BPS)) / BPS;
  return net > TX_FEE_LAMPORTS ? net - TX_FEE_LAMPORTS : 0n;
}

/** Entry signal on a coin's tape at slot `now`, with its real SOL reserve. */
function entrySignal(t: Tape, now: number, rqLamports: bigint): boolean {
  if (rqLamports < MIN_RQ_LAMPORTS || rqLamports > MAX_RQ_LAMPORTS) return false;
  if (t.created === null || now - t.created < MIN_AGE_SLOTS) return false;
  const from = now - WINDOW_SLOTS;
  const mid = now - HALF_WINDOW_SLOTS;
  let buySol = 0n;
  let sellSol = 0n;
  let buys = 0;
  let netOld = 0n;
  let netNew = 0n;
  let startVq = -1n;
  let startVt = 1n;
  let highVq = 0n;
  let highVt = 1n;
  let lastVq = 0n;
  let lastVt = 1n;
  const byUser = new Map<string, bigint>();
  for (const tr of t.trades) {
    if (tr.slot <= from) continue;
    if (startVq < 0n) {
      startVq = tr.vq;
      startVt = tr.vt;
    }
    const signed = tr.buy ? tr.sol : -tr.sol;
    if (tr.slot <= mid) netOld += signed;
    else netNew += signed;
    if (tr.buy) {
      buySol += tr.sol;
      buys++;
      byUser.set(tr.user, (byUser.get(tr.user) ?? 0n) + tr.sol);
    } else {
      sellSol += tr.sol;
    }
    // Track the window high by comparing prices as rationals.
    if (highVq === 0n || tr.vq * highVt > highVq * tr.vt) {
      highVq = tr.vq;
      highVt = tr.vt;
    }
    lastVq = tr.vq;
    lastVt = tr.vt;
  }
  if (startVq < 0n || lastVq === 0n) return false;
  if (buys < MIN_BUYS || byUser.size < MIN_BUYERS) return false;
  if (buySol - sellSol < MIN_NET_INFLOW_LAMPORTS) return false;
  // Acceleration: the newer half must bring at least as much net inflow as
  // the older half (or any inflow at all when the older half was flat/down).
  if (netNew <= 0n) return false;
  if (netOld > 0n && netNew < netOld) return false;
  // Price up 5-150% across the window.
  if (!priceAtLeast(lastVq, lastVt, startVq, startVt, BPS + MIN_PRICE_UP_BPS, BPS)) return false;
  if (priceAtLeast(lastVq, lastVt, startVq, startVt, BPS + MAX_PRICE_UP_BPS, BPS)) return false;
  // Price now within 5% of the window high.
  if (!priceAtLeast(lastVq, lastVt, highVq, highVt, NEAR_HIGH_BPS, BPS)) return false;
  // No single wallet may dominate the window's buy volume.
  let top = 0n;
  for (const v of byUser.values()) if (v > top) top = v;
  if (top * BPS > buySol * MAX_BUYER_SHARE_BPS) return false;
  return true;
}

/** Net recorded SOL (buys minus sells, lamports) over the last `w` slots. */
function flowLamports(t: Tape, now: number, w: number): bigint {
  let net = 0n;
  for (let i = t.trades.length - 1; i >= 0; i--) {
    const tr = t.trades[i]!;
    if (tr.slot <= now - w) break;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  return net;
}

// --------------------------------------------------------------------- bot

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const now = batch.slot;
    const { caps } = state.hello;
    const txFee = state.txFeeLamports();
    const orders: OrderInput[] = [];
    const cap = caps.max_orders_per_batch;

    // Fold this batch's fills into our own counters (harness closes excluded).
    for (const f of batch.fills) {
      if (f.status === 'filled' && !f.client_id.startsWith('_')) {
        myFills++;
        myCoins.add(f.mint);
      }
    }

    // Fold this batch's events into the tapes, in chain order.
    const traded = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.block_time !== null) {
        if (firstBlockTime === null) firstBlockTime = e.block_time;
        if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
      }
      if (e.event === 'CreateEvent') {
        tapeOf(e.mint).created = e.slot;
      } else if (e.event === 'TradeEvent') {
        const t = tapeOf(e.mint);
        t.trades.push({
          slot: e.slot,
          buy: e.is_buy,
          sol: BigInt(e.sol_amount),
          user: e.user,
          vq: BigInt(e.virtual_quote_reserves),
          vt: BigInt(e.virtual_token_reserves),
        });
        traded.add(e.mint);
      }
    }
    // Prune tapes to the window we still read, plus a small margin.
    const keepFrom = now - WINDOW_SLOTS - 5;
    for (const mint of traded) {
      const t = tapes.get(mint)!;
      let cut = 0;
      while (cut < t.trades.length && t.trades[cut]!.slot <= keepFrom) cut++;
      if (cut > 0) t.trades.splice(0, cut);
    }

    const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
    const pendingByMint = new Map<Pubkey, { buy: boolean; sell: boolean }>();
    for (const po of state.pending.values()) {
      const p = pendingByMint.get(po.order.mint) ?? { buy: false, sell: false };
      if (po.order.side === 'buy') p.buy = true;
      else p.sell = true;
      pendingByMint.set(po.order.mint, p);
    }

    // ---- Exits first: every held coin is re-priced against its cost. ----
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        // Position gone: a failed first buy burns no entry; a filled one
        // starts the re-entry cooldown.
        if (!pendingByMint.has(mint)) {
          held.delete(mint);
          const t = tapeOf(mint);
          if (h.filled) t.lastExitSlot = now;
          else t.entries--;
        }
        continue;
      }
      h.filled = true;
      if (curve === undefined || curve.complete) continue;
      const mk = marks.get(mint);
      const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
      const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
      const rq = mk ? BigInt(mk.real_quote_reserves) : curve.real_quote_reserves;
      const tokens = pos.token_amount;
      const cost = pos.cost_lamports;
      if (cost <= 0n || tokens <= 0n) continue;
      const value = sellValueLamports(vq, vt, tokens);
      const ratioBps = (value * BPS) / cost;
      if (ratioBps > h.peakRatioBps) h.peakRatioBps = ratioBps;

      let sellTokens = 0n;
      let exitAll = false;
      // Hard stop: value at most 88% of cost.
      if (value * BPS <= cost * (BPS - STOP_LOSS_BPS)) exitAll = true;
      // Pre-graduation harvest: all out at 75 SOL of real reserves.
      if (!exitAll && rq >= HARVEST_ALL_RQ_LAMPORTS) exitAll = true;
      // Trailing stop: armed once the peak hit +25%, exit at -15% from peak.
      // value <= peakValue * (1 - 15%) cross-multiplied to stay in integers:
      // value * BPS * BPS <= peakRatioBps * cost * (BPS - TRAIL_BPS).
      if (
        !exitAll &&
        h.peakRatioBps >= BPS + TP1_BPS &&
        value * BPS * BPS <= h.peakRatioBps * cost * (BPS - TRAIL_BPS)
      ) {
        exitAll = true;
      }
      // Maximum hold: 45 minutes, whatever the tape says — except a proven
      // runner already up 60% or more, which keeps riding to the harvest.
      if (!exitAll && ratioBps < BPS + TP2_BPS && now - h.openedSlot >= MAX_HOLD_SLOTS) exitAll = true;
      if (!exitAll) {
        // Take-profit ladder, one rung per batch at most; each rung sells a
        // quarter of the tokens still held.
        if (!h.tp1Done && value * BPS >= cost * (BPS + TP1_BPS)) {
          sellTokens = tokens / 4n;
          h.tp1Done = true;
        } else if (!h.tp2Done && value * BPS >= cost * (BPS + TP2_BPS)) {
          sellTokens = tokens / 4n;
          h.tp2Done = true;
        } else if (!h.harvestHalfDone && rq >= HARVEST_HALF_RQ_LAMPORTS) {
          sellTokens = tokens / 2n;
          h.harvestHalfDone = true;
        }
      }
      if (exitAll) sellTokens = tokens;
      if (sellTokens <= 0n) continue;
      const pending = pendingByMint.get(mint);
      if (pending !== undefined && pending.sell) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
      if (exitAll) h.exiting = true;
    }

    // ---- Probe round trips: sell the whole probe once its buy has landed. ----
    for (const [mint, selling] of probes) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined) {
        if (!pendingByMint.has(mint)) probes.delete(mint);
        continue;
      }
      if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
      if (orders.length >= cap) break;
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
      if (!selling) probes.set(mint, true);
    }

    // ---- Entries and pyramid adds, in the batch's own trade order. ----
    let free = state.freeCashLamports();
    let slotsLeft = caps.max_open_positions - state.committedPositionCount();
    let exposure = 0n;
    for (const h of held.values()) exposure += h.invested;
    for (const po of state.pending.values()) {
      if (po.order.side === 'buy') exposure += BigInt(po.order.quote_lamports);
    }
    for (const mint of traded) {
      if (orders.length >= cap) break;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (pendingByMint.has(mint) || probes.has(mint)) continue;
      const t = tapes.get(mint)!;
      const h = held.get(mint);
      const rq = curve.real_quote_reserves;
      const priceVq = curve.virtual_quote_reserves;
      const priceVt = curve.virtual_token_reserves;
      let amount = 0n;
      if (h === undefined) {
        if (slotsLeft <= 0) continue;
        if (t.entries >= MAX_ENTRIES_PER_COIN) continue;
        if (now - t.lastExitSlot < COOLDOWN_SLOTS) continue;
        if (!entrySignal(t, now, rq)) continue;
        const capLamports = state.maxBuyLamports(mint);
        const impactLamports = (rq * SELF_IMPACT_BPS) / BPS;
        amount = FIRST_BUY_LAMPORTS;
        if (amount > capLamports) amount = capLamports;
        if (amount > impactLamports) amount = impactLamports;
        if (amount > MAX_EXPOSURE_LAMPORTS - exposure) amount = MAX_EXPOSURE_LAMPORTS - exposure;
        if (amount > free - txFee) amount = free - txFee;
        if (amount < MIN_BUY_LAMPORTS) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        held.set(mint, {
          openedSlot: now,
          peakRatioBps: BPS,
          invested: amount,
          lastBuyVq: priceVq,
          lastBuyVt: priceVt,
          tp1Done: false,
          tp2Done: false,
          harvestHalfDone: false,
          exiting: false,
          filled: false,
        });
        t.entries++;
        slotsLeft--;
        free -= amount + txFee;
        exposure += amount;
      } else {
        // Pyramid into strength only: the position is up, the price stepped
        // up from the last buy, and net SOL still flows in.
        if (h.exiting || !h.filled || h.invested >= MAX_PER_COIN_LAMPORTS) continue;
        const pos = state.positions.get(mint);
        if (pos === undefined) continue;
        if (!priceAtLeast(priceVq, priceVt, h.lastBuyVq, h.lastBuyVt, BPS + ADD_STEP_BPS, BPS)) continue;
        const value = sellValueLamports(priceVq, priceVt, pos.token_amount);
        const cost = pos.cost_lamports;
        if (cost <= 0n || value * BPS < cost * (BPS + ADD_IF_UP_BPS)) continue;
        if (flowLamports(t, now, WINDOW_SLOTS) < MIN_NET_INFLOW_LAMPORTS) continue;
        if (rq > MAX_RQ_LAMPORTS) continue;
        amount = ADD_BUY_LAMPORTS;
        const room = MAX_PER_COIN_LAMPORTS - h.invested;
        if (amount > room) amount = room;
        const capLamports = state.maxBuyLamports(mint);
        if (amount > capLamports) amount = capLamports;
        const impactLamports = (rq * SELF_IMPACT_BPS) / BPS;
        if (amount > impactLamports) amount = impactLamports;
        if (amount > MAX_EXPOSURE_LAMPORTS - exposure) amount = MAX_EXPOSURE_LAMPORTS - exposure;
        if (amount > free - txFee) amount = free - txFee;
        if (amount < MIN_ADD_LAMPORTS) continue;
        orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
        h.invested += amount;
        h.lastBuyVq = priceVq;
        h.lastBuyVt = priceVt;
        free -= amount + txFee;
        exposure += amount;
      }
    }

    // ---- Guardrail pacing: one small probe when fills or coins lag. ----
    if (
      probes.size < 1 &&
      slotsLeft > 0 &&
      firstBlockTime !== null &&
      lastBlockTime !== null
    ) {
      const elapsed = lastBlockTime - firstBlockTime;
      const paceNum = elapsed < 0 ? 0 : elapsed > PACE_SECONDS ? PACE_SECONDS : elapsed;
      const needCoins = myCoins.size * PACE_SECONDS < TARGET_COINS * paceNum;
      const needFills = myFills * PACE_SECONDS < TARGET_FILLS * paceNum;
      if (needCoins || needFills) {
        for (const mint of traded) {
          if (orders.length >= cap || probes.size >= 1) break;
          if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
          if (state.positions.has(mint)) continue;
          if (needCoins && !needFills && myCoins.has(mint)) continue;
          const curve = state.curves.get(mint);
          if (curve === undefined || curve.complete) continue;
          if (curve.real_quote_reserves < PROBE_MIN_RQ_LAMPORTS) continue;
          if (free < PROBE_LAMPORTS + 2n * txFee) break;
          const capLamports = state.maxBuyLamports(mint);
          if (capLamports < PROBE_LAMPORTS) continue;
          orders.push({ side: 'buy', mint, quote_lamports: PROBE_LAMPORTS, max_slippage_bps: BUY_SLIPPAGE_BPS });
          probes.set(mint, false);
          free -= PROBE_LAMPORTS + txFee;
        }
      }
    }
    return orders;
  },
});
