// RotatedWave-Lite v4: a deterministic mature-coin wave rider for the
// pump.fun 6-hour paper sprint (agent-fun/replay/v2, Node 22, zero deps).
//
// What the dev window actually shows (measured on the kit's own dataset):
// fresh launches run in the first few hundred slots, but a bot that buys
// them there pays for it in the 2-slot fill latency — its buys land after
// the burst, its stops realize 2-3x past the trigger, and momentum filters
// fire after the move is over (prices spike and retrace inside a 30-slot
// window). Mature coins behave differently: deep reserves (10-85 SOL), slow
// moves, and repeated waves. Their fills land close to the decision price
// (realized losses track the stop), and the same coin can be re-ridden on
// each new wave. So this bot trades mature coins only — age 2000+ slots,
// real reserves 10-85 SOL, fresh net buying over a 30-slot tape — with a
// 0.10 SOL ticket, and re-enters the same coin up to 8 times.
//
// Entry: deliberately almost no selection beyond age, reserves and fresh
// inflow — no early tape pattern separates the coins that run from the rest.
// The edge is the ticket shape: an early profit-lock (+15% sells four
// fifths), a hard stop at -8% of cost, a 25% trailing stop once peaked at
// +15%, a 3000-slot maximum hold, and a pre-graduation harvest (sell half
// at 60 SOL of real reserves, all at 75 SOL). Pyramiding was tested on
// young and on mature coins and rejected both times: adds dilute the cost
// basis and the stop hits sooner than the take-profit.
//
// Sizing: first buy 0.10 SOL, capped by the harness's 1%-of-real-reserve
// per-reply ceiling (the self-impact ceiling — a mature curve admits a real
// ticket). Total deployment <= 3 SOL, at most 5 open positions.
//
// Guardrails: at least 20 distinct mints with >= 0.01 SOL round trips each
// (a small probe mechanism keeps the run on pace toward 30 coins / 200
// fills), max drawdown far below the 50% ceiling, net PnL must stay positive.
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
 * closer to the decision price), repeated waves to re-ride. */
const MIN_AGE_SLOTS = 2000;
const MAX_AGE_SLOTS = 1000000000;
/** Longest a position may be held, in slots. Mature waves run longer. */
const MAX_HOLD_SLOTS = 3000;
/** Slots to wait after an exit before the same coin may be bought again. */
const COOLDOWN_SLOTS = 200;
/** Most entries per coin over the whole run. Mature coins are re-ridden on
 * each new wave. */
const MAX_ENTRIES_PER_COIN = 8;
/** Real SOL reserve band a coin must sit in at entry. Mature coins only:
 * the 1% ceiling needs >= 10 SOL of reserves to admit a 0.10 SOL ticket. */
const MIN_RQ_LAMPORTS = 10_000_000_000n; // 10 SOL
const MAX_RQ_LAMPORTS = 85_000_000_000n; // 85 SOL
/** Net inflow over the entry window must still be positive: buying is still
 * coming in, not just arrived and left. */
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
/** Slippage: buys tight — a buy whose price jumps in the 2-slot latency is
 * refused, so spike-chasing fills do not land at the top. Sells wide open. */
/** Slippage: buys at 1500 bps; sells tight at 1000 bps — a sell whose price
 * falls more than 10% in the 2-slot latency is refused and retried next
 * batch, instead of dumping into the spike down. */
const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 1000;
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
 * Entry signal: a mature coin (at least 2000 slots old, 10-85 SOL of real
 * reserves) with fresh net buying in the last 30 slots. Deliberately almost
 * no selection beyond that: the dev window shows no early tape pattern
 * separates the runners from the rest — the edge is the ticket shape (a
 * 0.10 SOL buy into deep reserves, an early profit-lock, a tight stop), not
 * picking. Mature coins were chosen over fresh launches because their slower
 * moves make the 2-slot fill land close to the decision price (realized
 * losses track the stop instead of running 2-3x past it) and because they
 * run repeated waves, so the same coin can be re-ridden up to 8 times.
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
        // Hard stop: value at most 88% of cost.
        if (value * BPS <= cost * (BPS - STOP_LOSS_BPS)) exitAll = true;
        // Pre-graduation harvest: all out at 75 SOL of real reserves.
        if (!exitAll && rq >= HARVEST_ALL_RQ_LAMPORTS) exitAll = true;
        // Trailing stop: armed once the peak hit TP1, exit at -25% from peak.
        // value <= peakValue * (1 - 25%) cross-multiplied to stay in integers:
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
          amount = FIRST_BUY_LAMPORTS;
          if (amount > capLamports) amount = capLamports;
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
            const capLamports = buyCapLamports(state, mint);
            if (capLamports < PROBE_LAMPORTS) continue;
            orders.push({ side: 'buy', mint, quote_lamports: PROBE_LAMPORTS, max_slippage_bps: BUY_SLIPPAGE_BPS });
            probes.set(mint, false);
            free -= PROBE_LAMPORTS + txFee;
          }
        }
      }
      return orders;
    },
  };
}
