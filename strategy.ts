// RotatedWave-Lite v5: a deterministic mature-coin wave rider for the
// pump.fun 6-hour paper sprint (agent-fun/replay/v2, Node 22, zero deps).
//
// v4 measured (grade-local, authoritative): dev -0.59 SOL, 506 fills,
// 81 mints, 226 round trips, 26.1% win rate, 5.97% max drawdown. GLM's
// review (14.5/25, Redesign) proposed a full parameter reshape — hard
// entry filter (0.8 SOL inflow + 4 buys + +2% slope), 0.15 SOL ticket,
// TP1 +12% selling 3/5, TP2 +80%, 20% trail, -6% stop, 1800-slot hold,
// 4 entries, 400-slot cooldown, stop-out ban, probe pacing fix. Every
// element was graded on the dev window before being kept or rejected:
//
// - The +2% slope filter: win rate 16.2% (from 26.1%) — it fires after the
//   move is over and buys the top. REJECTED (v5 E1).
// - The 0.8 SOL inflow bar + 4 buys: breadth collapsed to 33 mints / 41
//   round trips and the per-trade edge got worse — it selects pump tops.
//   REJECTED (v5 E1a/E1b).
// - The stop-out ban + 4 entries + 400 cooldown: killed the re-ride grind
//   outright (0 coins with >= 10 fills, vs v4's fourteen). REJECTED (E1b).
// - Restoring the grind (8 entries, 200 cooldown, no ban) under the GLM
//   ticket shape: dev -0.88, grind coins net -0.49 SOL. The GLM ticket
//   shape itself is the problem — TP1 +12% selling only 3/5 locks just
//   +7.2% of the ticket while the riding 2/5 usually gives the gains back,
//   so the per-trade edge is ~3x worse than v4's. REJECTED (v5 E1c).
// - KEPT from GLM: the probe pacing fix (probes only while the coin count
//   lags pace, >= 5 SOL reserves, at most 5 per run) — v4's OR condition
//   injected losing round trips just to hit a fill count.
// - Tight buy slippage (500 bps): no cliff improvement — the one-shot
//   cliffs are post-buy falls, not buy overpay — reverted to 1500 (E5c).
// - The early-breakout redesign (age 300-2000, reserves 8-25 SOL, 1.0 SOL
//   inflow + +3% slope, to catch the 10→60 SOL run earlier): dev -0.85
//   vs -0.13 without it — young-coin entries lose to the 2-slot latency,
//   exactly as v4 found. REJECTED (v5 E5e).
// - The concentrated-runner variant (1.5-2 SOL tickets on confirmed
//   runners) was not built: the harness 1% ceiling caps any ticket at
//   ~0.85 SOL even on the deepest curve, so that size is structurally
//   impossible, and the re-ride grind's net (+0.02-0.07 SOL) is too thin
//   to lever. NOT ADOPTED (structural).
//
// v5 therefore keeps the v4 ticket shape that measured the best per-trade
// edge on this window (0.10 SOL ticket, TP1 +15% sells four fifths, TP2
// +100%, 25% trail armed at +15%, -8% hard stop, 3000-slot hold, harvest
// 60/75, 8 entries, 200-slot cooldown, no stop-out ban) and adds the one
// structural fix the data supports: probe-first sizing (see below).
//
// Sizing: a coin's FIRST entry is a 0.02 SOL probe — the dev window shows
// the dominant leak is one-shot first entries that cliff (E5a: 26
// two-fill coins, -0.52 SOL at a 0.10 ticket; E5b: -0.28 SOL at 0.05).
// A first entry that survives and shows fresh inflow is re-ridden at the
// full 0.10 SOL. Total deployment <= 3 SOL, at most 5 open positions.
// No pyramid: adds were tested on young and on mature coins and lost
// both times.
//
// Guardrails: at least 20 distinct mints with >= 0.01 SOL round trips each
// (a small probe mechanism keeps the run on pace toward 30 coins), max
// drawdown far below the 50% ceiling, net PnL must stay positive.
//
// Determinism: every price comparison is done on lamport integers with
// cross-multiplied rationals (price = virtual quote reserves over virtual
// token reserves). There is no floating-point price math anywhere, no clock,
// no randomness, no environment reads. Iteration follows insertion order of
// maps fed by the batch stream, and every tie is broken by that order, so two
// runs over the same data produce byte-identical action logs.

import {
  type Batch,
  type Bot,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

// ---------------------------------------------------------------- constants

/** Lamports in one SOL. */
const LAMPORT = 1_000_000_000n;
/** First buy into a fresh position. Mature coins hold deep reserves, so the
 * 1% ceiling admits a real ticket here. */
const FIRST_BUY_LAMPORTS = 100_000_000n; // 0.10 SOL
/** A coin's first entry is a smaller probe: the dev window's dominant leak
 * is one-shot first entries that cliff (E5a: 26 two-fill coins, -0.52 SOL
 * at a 0.10 ticket; E5b: -0.28 SOL at a 0.05 first ticket). A first entry
 * that survives and shows fresh inflow is re-ridden at the full 0.10 SOL;
 * a first entry that cliffs costs a fifth of a full ticket at 0.02 SOL.
 * 0.02 SOL still clears the 0.01 SOL guardrail round trip. */
const PROBE_FIRST_LAMPORTS = 20_000_000n; // 0.02 SOL
/** Each pyramid add once the position is up and the price stepped up.
 * Disabled: adds dilute the cost basis and the stop hits sooner than the
 * take-profit — tested on young and on mature coins, worse both times. */
const ADD_BUY_LAMPORTS = 20_000_000n; // 0.02 SOL
/** Most SOL ever put into one coin: the first buy only. */
const MAX_PER_COIN_LAMPORTS = 100_000_000n; // 0.10 SOL
/** Smallest buy worth sending: below this a round trip cannot clear fees. */
const MIN_BUY_LAMPORTS = 10_000_000n; // 0.01 SOL
/** Smallest add worth sending. */
const MIN_ADD_LAMPORTS = 20_000_000n; // 0.02 SOL
/** Most SOL deployed across all positions at once. */
const MAX_EXPOSURE_LAMPORTS = 3_000_000_000n; // 3 SOL
/** Curve fee on a sell, 125 bps (protocol 95 + creator 30 fallback). */
const SELL_FEE_BPS = 125n;
/** Base + priority lamports every sent order pays. */
const TX_FEE_LAMPORTS = 105_000n;
/** Entry window, in slots. */
const WINDOW_SLOTS = 30;
/** A coin must be at least this old, and at most this old, to be bought.
 * Mature coins only: deep reserves, slower moves (the 2-slot fill lands
 * closer to the decision price), repeated waves to re-ride. No upper age
 * bound: the v5 E1/E1a runs showed the 40,000-slot cap and the 0.8 SOL
 * inflow bar together strangled breadth (33 mints / 41 round trips vs
 * v4's 81 / 226) while the per-trade edge got worse, not better — the
 * filter was selecting pump tops, not continuations. Breadth is the
 * edge here; the ticket shape and the sizing do the risk work. */
const MIN_AGE_SLOTS = 2000;
const MAX_AGE_SLOTS = 1000000000;
/** Longest a position may be held, in slots. Mature waves run longer. */
const MAX_HOLD_SLOTS = 3000;
/** Slots to wait after an exit before the same coin may be bought again. */
const COOLDOWN_SLOTS = 200;
/** Most entries per coin over the whole run. Mature coins are re-ridden on
 * each new wave: the v4 winners (up to 28 fills on one coin) earned their
 * PnL by being ridden again and again, losing round trips included. */
const MAX_ENTRIES_PER_COIN = 8;
/** Real SOL reserve band a coin must sit in at entry. Mature coins only:
 * the 1% ceiling needs >= 10 SOL of reserves to admit a 0.10 SOL ticket. */
const MIN_RQ_LAMPORTS = 10_000_000_000n; // 10 SOL
const MAX_RQ_LAMPORTS = 85_000_000_000n; // 85 SOL
/** Net inflow over the entry window must still be positive: buying is still
 * coming in, not just arrived and left. Kept at the v4 bar (>= 1 lamport):
 * the v5 E1/E1a runs showed a 0.8 SOL inflow bar selects pump tops — the
 * coins that already ran — and the win rate and per-trade edge both fell.
 * Selection lives in the sizing (small first entries, big re-rides), not
 * in a hard inflow bar. */
const MIN_NET_INFLOW_LAMPORTS = 1n;
/** Buys over the entry window required to buy. */
const MIN_BUYS = 2;
/** Pyramid add: price must be at least this far above the last buy's price. */
const ADD_STEP_BPS = 1500n; // +15%
/** Pyramid add: position value must be at least this far above its cost. */
const ADD_IF_UP_BPS = 1000n; // +10%
/** Take-profit rungs, in bps above cost. First rung banks most of the
 * position early (+15% sells four fifths); the rest rides to +100%. */
const TP1_BPS = 1500n; // +15%: sell four fifths
const TP2_BPS = 10000n; // +100%: sell the rest
/** Trailing stop, in bps below the peak value/cost ratio, arms at TP1. */
const TRAIL_BPS = 2500n; // -25% from peak
/** Hard stop, in bps below cost. */
const STOP_LOSS_BPS = 800n; // -8%
/** Pre-graduation harvest: real SOL reserve at which to sell half / all. */
const HARVEST_HALF_RQ_LAMPORTS = 60_000_000_000n; // 60 SOL
const HARVEST_ALL_RQ_LAMPORTS = 75_000_000_000n; // 75 SOL
/** Slippage: buys at 1500 bps; sells at 1000 bps — a sell whose price falls
 * more than 10% in the 2-slot latency is refused and retried next batch,
 * instead of dumping into the spike down. (Tightening buys to 500 bps was
 * graded in v5 E5c: no cliff improvement — the one-shot cliffs are
 * post-buy falls, not buy overpay — so the v4 bar stays.) */
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 1000;
/** Guardrail pacing: aim for this many coins across the run. */
const TARGET_COINS = 30;
/** Seconds the pace is spread over (the 6-hour window). */
const PACE_SECONDS = 21600;
/** Probe round-trip size, and the real-reserve floor a probe coin needs. */
const PROBE_LAMPORTS = 20_000_000n; // 0.02 SOL
const PROBE_MIN_RQ_LAMPORTS = 5_000_000_000n; // 5 SOL
/** Probes exist to serve the coin-count guardrail, not to trade: at most
 * this many in the whole run. The v4 probe fired whenever fills OR coins
 * lagged pace, injecting losing round trips just to hit a fill count. */
const MAX_PROBES = 5;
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
  /** The ticket this position was opened with (probe-first sizing: the
   * first entry on a coin is smaller than a re-ride). Pyramid adds are
   * gated on invested < ticket, so no position ever grows past its ticket. */
  ticket: bigint;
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
/** Probes sent so far in this run (capped at MAX_PROBES). */
let probeCount = 0;
/** Mints whose last buy was refused for size: do not retry until this slot.
 * The bot's view of a curve's real reserves lags the harness's (its own fills
 * move the reserves without a chain event ever showing it), so a buy sized at
 * the full 1% ceiling can be refused after the bot's own sell on that coin
 * lowered the true reserves. Sizing at 90% of the ceiling plus this cooldown
 * stops the retry spam. */
const blockedUntil = new Map<Pubkey, number>();
/** Buy at most this share of the harness's per-reply size ceiling. */
const CAP_USE_BPS = 9000n;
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

/**
 * Entry signal: a mature coin (at least 2000 slots old, 12-60 SOL of real
 * reserves) with fresh net buying in the last 30 slots (>= 2 buys, positive
 * net inflow). Deliberately almost no selection beyond that: the v5 E1/E1a
 * runs proved a hard filter (0.8 SOL inflow, +2% slope) selects pump tops
 * and cuts both the win rate and the per-trade edge — the dev window shows
 * no early tape pattern separates the coins that run from the rest. The
 * edge is the ticket shape plus the sizing (small first entries, full-size
 * re-rides on coins that are still alive), not picking.
 */
function entrySignal(t: Tape, now: number, rqLamports: bigint): boolean {
  if (rqLamports < MIN_RQ_LAMPORTS || rqLamports > MAX_RQ_LAMPORTS) { return false; }
  if (t.created === null) { return false; }
  const age = now - t.created;
  if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) { return false; }
  const from = now - WINDOW_SLOTS;
  let buys = 0;
  let net = 0n;
  for (const tr of t.trades) {
    if (tr.slot <= from) continue;
    if (tr.buy) buys++;
    net += tr.buy ? tr.sol : -tr.sol;
  }
  if (buys < MIN_BUYS) { return false; }
  if (net < MIN_NET_INFLOW_LAMPORTS) { return false; }
  return true;
}

/** The usable buy ceiling on a mint: the harness's 1%-of-real-reserve cap,
 * taken at 90% so the bot's lagging view of the reserves never overshoots it. */
function buyCapLamports(state: BotState, mint: Pubkey): bigint {
  return (state.maxBuyLamports(mint) * CAP_USE_BPS) / BPS;
}

/**
 * Most tokens of a position that can be sold in one order without the curve
 * refusing it: a sell whose gross quote out exceeds the curve's real SOL
 * reserves is rejected (max_order_size), which happens when a position owns
 * a large share of a small, drained curve. out = vq*t/(vt+t) <= rq solves
 * to t <= rq*vt/(vq-rq); take 90% of that as slack for the 2-slot latency.
 * Returns the full amount when the curve can pay it.
 */
function sellableTokens(vq: bigint, vt: bigint, rq: bigint, tokens: bigint): bigint {
  if (tokens <= 0n || vt <= 0n || vq <= rq) return tokens;
  const tMax = (rq * vt * 9n) / ((vq - rq) * 10n);
  return tMax < tokens ? tMax : tokens;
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

/** Build the bot: the whole strategy as one Bot object, so a local sim driver
 * can run it without speaking the wire protocol. */
export function createBot(): Bot {
  return {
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
        if (f.status === 'rejected' && f.reason === 'max_order_size') {
          blockedUntil.set(f.mint, now + 500);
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
        // Hard stop: value at most 92% of cost.
        if (value * BPS <= cost * (BPS - STOP_LOSS_BPS)) exitAll = true;
        // Pre-graduation harvest: all out at 75 SOL of real reserves.
        if (!exitAll && rq >= HARVEST_ALL_RQ_LAMPORTS) exitAll = true;
        // Trailing stop: armed once the peak hit TP1, exit at -20% from peak.
        // value <= peakValue * (1 - 20%) cross-multiplied to stay in integers:
        // value * BPS * BPS <= peakRatioBps * cost * (BPS - TRAIL_BPS).
        if (
          !exitAll &&
          h.peakRatioBps >= BPS + TP1_BPS &&
          value * BPS * BPS <= h.peakRatioBps * cost * (BPS - TRAIL_BPS)
        ) {
          exitAll = true;
        }
        // Maximum hold: 3000 slots — except a proven runner already up 100%
        // or more, which keeps riding to the harvest.
        if (!exitAll && ratioBps < BPS + TP2_BPS && now - h.openedSlot >= MAX_HOLD_SLOTS) exitAll = true;
        if (!exitAll) {
          // Take-profit ladder, one rung per batch at most. Bank most of the
          // position at the first rung — the oracle sells everything at its
          // take-profit and beats the ladder, because the riding remainder
          // usually gives the gains back through 2 slots of latency.
          if (!h.tp1Done && value * BPS >= cost * (BPS + TP1_BPS)) {
            sellTokens = (tokens * 4n) / 5n;
            h.tp1Done = true;
          } else if (!h.tp2Done && value * BPS >= cost * (BPS + TP2_BPS)) {
            sellTokens = tokens;
            h.tp2Done = true;
          } else if (!h.harvestHalfDone && rq >= HARVEST_HALF_RQ_LAMPORTS) {
            sellTokens = tokens / 2n;
            h.harvestHalfDone = true;
          }
        }
        if (exitAll) sellTokens = tokens;
        // A sell the curve cannot pay is refused outright; cap the order at
        // what the curve's real reserves can cover, and skip it when that is
        // nothing (a drained coin — the harness flattens it at the end).
        sellTokens = sellableTokens(vq, vt, rq, sellTokens);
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
        const mk = marks.get(mint);
        const vq = mk ? BigInt(mk.virtual_quote_reserves) : curve.virtual_quote_reserves;
        const vt = mk ? BigInt(mk.virtual_token_reserves) : curve.virtual_token_reserves;
        const rq = mk ? BigInt(mk.real_quote_reserves) : curve.real_quote_reserves;
        const sellTokens = sellableTokens(vq, vt, rq, pos.token_amount);
        if (sellTokens <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: SELL_SLIPPAGE_BPS });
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
          if ((blockedUntil.get(mint) ?? -1) > now) continue;
          if (!entrySignal(t, now, rq)) continue;
          const capLamports = buyCapLamports(state, mint);
          // Probe-first sizing: the first entry on a coin is half size.
          // t.entries counts prior entries (it is incremented below), so
          // entries === 0 is exactly the first entry.
          amount = t.entries === 0 ? PROBE_FIRST_LAMPORTS : FIRST_BUY_LAMPORTS;
          if (amount > capLamports) amount = capLamports;
          if (amount > MAX_EXPOSURE_LAMPORTS - exposure) amount = MAX_EXPOSURE_LAMPORTS - exposure;
          if (amount > free - txFee) amount = free - txFee;
          if (amount < MIN_BUY_LAMPORTS) continue;
          orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
          held.set(mint, {
            openedSlot: now,
            peakRatioBps: BPS,
            invested: amount,
            ticket: amount,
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
          // up from the last buy, and net SOL still flows in. Gated on the
          // position's own ticket: a position never grows past the size it
          // was opened with, so the probe-first first entry stays a probe.
          if (h.exiting || !h.filled || h.invested >= h.ticket) continue;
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
          const capLamports = buyCapLamports(state, mint);
          if (amount > capLamports) amount = capLamports;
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

      // ---- Guardrail pacing: one small probe only when the coin count lags. ----
      // v4 fired a probe when fills OR coins lagged pace, which injected
      // losing round trips just to hit a fill count. Pacing serves the
      // guardrail, not the PnL: probes fire only while the distinct-coin
      // count lags, need >= 5 SOL of real reserves, and at most 5 per run.
      if (
        probes.size < 1 &&
        probeCount < MAX_PROBES &&
        slotsLeft > 0 &&
        firstBlockTime !== null &&
        lastBlockTime !== null
      ) {
        const elapsed = lastBlockTime - firstBlockTime;
        const paceNum = elapsed < 0 ? 0 : elapsed > PACE_SECONDS ? PACE_SECONDS : elapsed;
        const needCoins = myCoins.size * PACE_SECONDS < TARGET_COINS * paceNum;
        if (needCoins) {
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= 1) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint)) continue;
            if (state.positions.has(mint)) continue;
            if (myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (curve.real_quote_reserves < PROBE_MIN_RQ_LAMPORTS) continue;
            if (free < PROBE_LAMPORTS + 2n * txFee) break;
            const capLamports = buyCapLamports(state, mint);
            if (capLamports < PROBE_LAMPORTS) continue;
            orders.push({ side: 'buy', mint, quote_lamports: PROBE_LAMPORTS, max_slippage_bps: BUY_SLIPPAGE_BPS });
            probes.set(mint, false);
            probeCount++;
            free -= PROBE_LAMPORTS + txFee;
          }
        }
      }
      return orders;
    },
  };
}
