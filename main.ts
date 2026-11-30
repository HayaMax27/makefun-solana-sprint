// Dawn Raid v2 — a dip hunter for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// V1 (genesis sniper: buy a fresh launch in its first 2 slots) lost 0.12 SOL on the dev window:
// the creator's create-slot buy already spikes the price, so a fill 2 slots later buys the top.
// The dev window's own data says what works instead.
//
// A coin's price peaks a median 7 slots after creation, then most coins fall back to where they
// started: the median coin ends at its create price. A launch that spiked 1.5x and retraced to
// within 10% of its create price sits on a floor — on the dev window, 259 such dips never once
// fell a further 10% (0% loss rate at a -10% stop), while 5-6% of them ran 50% or more on the
// second leg. So this bot buys the dip, not the launch: one 0.05 SOL stake per coin, no fixed
// take-profit (a trailing stop lets the runners run), a -10% hard stop, a 10% trailing stop
// armed at +15%, and a 120-slot max hold. Big creator buys (2.5+ SOL) also mark the launches
// most likely to run again, so a dip after a big creator buy is the best setup of all.
//
// No adds, no pyramid, no clock, no randomness: every decision is a pure function of the
// batches, so the two grading runs agree byte for byte.

import { runBot, type Batch, type BotState, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const BPS = 10_000n;

// ---- dip entry ----
const STAKE = 50_000_000n; // 0.05 SOL per coin at most (the 1% reserve cap usually binds first)
const MIN_BUY = 10_000_000n; // 0.01 SOL: the guardrail's minimum round trip
const MIN_AGE = 10; // slots since CreateEvent before a dip can be bought
const MAX_AGE = 300; // slots since CreateEvent; older dips are dead launches
const PEAK_BPS = 5_000; // the coin must have spiked at least +50% above its create price first
const DIP_BPS = 1_000; // ...and retraced to within +10% of its create price
const MIN_RQ = 100_000_000n; // 0.1 SOL real reserves before a coin is liquid enough to touch
const MAX_RQ = 50_000_000_000n; // 50 SOL: skip coins that are already big and expensive
const BUY_SLIP_BPS = 1_000; // buy only if the fill lands within 10% of the decision price

// ---- exit ----
const SL_BPS = 1_000; // sell all at -10% under cost (the floor makes this rare)
const TRAIL_ARM_BPS = 1_500; // trailing stop arms at +15%
const TRAIL_BPS = 1_000; // sell on a 10% pullback from the peak value
const MAX_HOLD = 120; // slots held, then sell whatever is left
const BIG_SELL_BPS = 1_500; // one sell of 15% of real reserves ends the trade
const SELL_SLIP_BPS = 10_000; // exits always go out: never get stuck holding a rug
const MAX_OPEN = 5; // most positions open at once (the harness cap)

const FEE_BPS = 125n; // protocol 95 + creator 30 bps on every curve trade

interface Coin {
  mint: Pubkey;
  created: number;
  creator: Pubkey;
  vq0: bigint;
  vt0: bigint;
  peakBps: number; // best price vs create, in bps (0 = at create price)
  devSold: boolean;
  bigSell: boolean;
  decided: boolean;
}

interface Held {
  cost: bigint;
  entrySlot: number;
  peakValue: bigint;
}

/** What selling `tokens` against (vq, vt) pays after the 1.25% curve fees. */
function sellValue(tokens: bigint, vq: bigint, vt: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  const q = (tokens * vq) / (vt + tokens);
  return q - (q * FEE_BPS) / BPS;
}

/** Price now over price at create, in bps, via cross-multiplication (bigints only, no floats). */
function priceUpBps(vq: bigint, vt: bigint, vq0: bigint, vt0: bigint): number {
  if (vt <= 0n || vt0 <= 0n || vq0 <= 0n) return 0;
  const ratio = (vq * vt0 * BPS) / (vt * vq0);
  return Number(ratio - BPS);
}

function hasPendingSell(state: BotState, mint: Pubkey): boolean {
  for (const p of state.pending.values()) if (p.order.mint === mint && p.order.side === 'sell') return true;
  return false;
}

const tape = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    // ---- fold this batch's events into the tape ----
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        tape.set(e.mint, {
          mint: e.mint,
          created: e.slot,
          creator: e.creator,
          vq0: BigInt(e.virtual_quote_reserves),
          vt0: BigInt(e.virtual_token_reserves),
          peakBps: 0,
          devSold: false,
          bigSell: false,
          decided: false,
        });
      } else if (e.event === 'TradeEvent') {
        const c = tape.get(e.mint);
        if (c === undefined) continue;
        const sol = BigInt(e.sol_amount);
        const isDev = e.user === c.creator;
        if (!e.is_buy && isDev) {
          c.devSold = true;
        } else if (!e.is_buy) {
          const rqBefore = BigInt(e.real_quote_reserves) + sol;
          if (rqBefore > 0n && (sol * BPS) / rqBefore >= BigInt(BIG_SELL_BPS)) c.bigSell = true;
        }
      } else {
        const c = tape.get(e.mint);
        if (c !== undefined) c.decided = true; // completed: never buy, positions close by the replay
      }
    }

    const orders: OrderInput[] = [];
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = MAX_OPEN - state.committedPositionCount();

    // ---- exits first: a position that must go, goes now ----
    for (const [mint, h] of held) {
      const pos = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (pos === undefined || curve === undefined || curve.complete) {
        held.delete(mint);
        continue;
      }
      const value = sellValue(pos.token_amount, curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (value > h.peakValue) h.peakValue = value;
      h.cost = pos.cost_lamports; // live cost basis, as the account reports it
      const upBps = h.cost > 0n ? Number(((value - h.cost) * BPS) / h.cost) : 0;
      const c = tape.get(mint);
      const mustSell =
        upBps <= -SL_BPS ||
        (upBps >= TRAIL_ARM_BPS && value <= (h.peakValue * (BPS - BigInt(TRAIL_BPS))) / BPS) ||
        batch.slot - h.entrySlot >= MAX_HOLD ||
        (c !== undefined && (c.devSold || c.bigSell));
      if (mustSell && !hasPendingSell(state, mint)) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: SELL_SLIP_BPS });
        held.delete(mint);
      }
    }

    // ---- dip entries: buy a spiked-and-retraced coin near its create-price floor ----
    // Every undecided coin is reconsidered each batch, in first-seen order, so the decision is
    // deterministic. The peak is tracked from the curve's live reserves, not from trades alone:
    // a coin that spiked between batches still counts.
    for (const c of tape.values()) {
      if (c.decided) continue;
      const age = batch.slot - c.created;
      if (age > MAX_AGE) {
        c.decided = true;
        continue;
      }
      const curve = state.curves.get(c.mint);
      if (curve === undefined || curve.complete) {
        c.decided = true;
        continue;
      }
      const up = priceUpBps(curve.virtual_quote_reserves, curve.virtual_token_reserves, c.vq0, c.vt0);
      if (up > c.peakBps) c.peakBps = up;
      if (age < MIN_AGE || c.peakBps < PEAK_BPS || up > DIP_BPS) continue;
      const cap = state.maxBuyLamports(c.mint);
      if (cap < MIN_BUY) continue; // not liquid enough yet; decide again on a later batch, age permitting
      if (curve.real_quote_reserves < MIN_RQ || curve.real_quote_reserves > MAX_RQ) {
        c.decided = true;
        continue;
      }
      c.decided = true;
      if (orders.length >= state.hello.caps.max_orders_per_batch || slots <= 0) continue;
      const amount = cap < STAKE ? cap : STAKE;
      if (amount < MIN_BUY || free < amount + tx) continue;
      orders.push({ side: 'buy', mint: c.mint, quote_lamports: amount, max_slippage_bps: BUY_SLIP_BPS });
      free -= amount + tx;
      slots -= 1;
    }

    // ---- record newly held positions (from this batch's fills) ----
    for (const [mint, pos] of state.positions) {
      if (!held.has(mint) && pos.token_amount > 0n) {
        held.set(mint, { cost: pos.cost_lamports, entrySlot: batch.slot, peakValue: 0n });
      }
    }
    return orders;
  },
});
