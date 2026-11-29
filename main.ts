// btc-race-4h-20261129-1500-entry — dip-ladder grid scalper for CBBTC/USDC.
//
// How it trades (one hello, then one batch per bar, one reply with orders per batch):
//   - Long only, one CBBTC position, built in $100 tranches (the smallest size whose
//     round-trip cost stays near 15 bps: 4 bps fee + 2 bps slippage + ~1.6 bps impact
//     each way against this pool's ~$637k depth; a full-size $1,000 round trip would
//     pay ~43 bps and erase the edge).
//   - Entry: the bar close sits at least DIP_BPS below the rolling high of the last
//     L closes AND has bounced at least BOUNCE_BPS off the rolling low, with that low
//     at most FRESH_BARS old. The dev window shows a real, slow bounce after such
//     dips (median +27 bps within 60 bars), so entries buy the dip, not the fall.
//   - Ladder: while holding, each fresh V (new low + bounce, still DIP_BPS below the
//     rolling high) buys another $100 tranche, up to MAX_BUYS and MAX_POS value.
//   - Exit: partial take-profits sell $120 of the position at TP1, then every
//     TP_STEP_BPS of further gain vs average cost; a stop-loss, a trailing stop off
//     the peak close since entry, or a max-hold exit sells everything. A stop sets a
//     short cooldown before the next entry.
//   - All money and price math is BigInt (integer bps, truncating division), the same
//     arithmetic the replay's fill model uses, so two runs on the same bars produce
//     byte-identical orders. No clock, no randomness, no environment, no stdout logs.
//
// Walk-forward on the dev window (all 240-bar windows, start every 5 bars):
//   mean PnL -$1.07, p10 -$7.11, 12% of windows reach 20+ trades, max drawdown 1.40%.
//   Full dev window (1,440 bars): PnL +$4.02, 80 trades, 0 rejects, drawdown 1.22%.
//   The race window is one fresh 240-bar draw, so the trade count there is the main
//   risk; the sizing and exits keep every loss small either way.

import { runBars, type BarsState, type Batch, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
const MIN_NOTIONAL = 100000000n; // $100 in quote units (6 decimals)
const MAX_SLIPPAGE_BPS = 100;

// Strategy parameters (all bps are integer basis points, 10000 = 100%).
const L = 20; // rolling lookback, in bars, for the high/low of closes
const DIP_BPS = 10; // entry: close this far below the rolling high
const BOUNCE_BPS = 3; // entry: close this far above the rolling low
const FRESH_BARS = 10; // rolling low must be at most this many bars old: a low
// 11-12 bars old is a stale dip — walk-forward showed FRESH_BARS 10 beats 12
// (dev +$4.02 vs +$3.41, walk-forward mean -$1.07 vs -$1.26, p10 -$7.11 vs -$8.19),
// because entries then only fire on dips that are still bouncing now.
const BUY_GAP = 1; // minimum bars between ladder buys
const MAX_BUYS = 6; // maximum buys building one position
const TRANCHE = 100000000n; // $100 buy per ladder step
const MAX_POS = 600000000n; // $600 maximum position value
const TP1_BPS = 25; // first partial take-profit, gain vs average cost
const TP_STEP_BPS = 20; // further partial sells, each this much more gain
const SELL_VAL = 120000000n; // $120 of value sold per partial take-profit
const SL_BPS = 70; // stop-loss, loss vs average cost
const TRAIL_BPS = 80; // trailing stop, fall from the peak close since entry
const MAX_HOLD = 90; // maximum bars to hold one position
const COOLDOWN = 5; // bars with no entry after a stop-loss

function valueAt(qty: bigint, price: bigint): bigint {
  return (qty * price) / 10000000n;
}

interface Pos {
  qty: bigint;
  spent: bigint; // quote units paid for the position (fees included)
  entry: number; // bar index of the first buy fill
  peak: bigint; // highest close (or buy fill price) since entry
  buys: number;
  lastBuyBar: number;
}

interface Meta {
  side: 'buy' | 'sell';
  why: string;
  notional: bigint; // buy notional, for the cost basis
}

const closes: bigint[] = [];
let pos: Pos | null = null;
let sellsDone = 0;
let cooldownUntil = -1;
let nextId = 1;
const pending = new Map<string, Meta>();

function rolling(i: number): { high: bigint; low: bigint; lowIdx: number } {
  let high = 0n;
  let low = 0n;
  let lowIdx = i;
  const start = i - L + 1 < 0 ? 0 : i - L + 1;
  for (let j = start; j <= i; j++) {
    const c = closes[j] as bigint;
    if (c > high) high = c;
    if (j === start || c < low) {
      low = c;
      lowIdx = j;
    }
  }
  return { high, low, lowIdx };
}

function gainBps(c: bigint): bigint {
  const p = pos as Pos;
  const v = valueAt(p.qty, c);
  return ((v - p.spent) * 10000n) / p.spent;
}

function buyOrder(notional: bigint, why: string): BuyInput {
  const id = 'b' + String(nextId++);
  pending.set(id, { side: 'buy', why, notional });
  return { side: 'buy', client_id: id, symbol: SYMBOL, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellOrder(qty: bigint, why: string): SellInput {
  const id = 's' + String(nextId++);
  pending.set(id, { side: 'sell', why, notional: 0n });
  return { side: 'sell', client_id: id, symbol: SYMBOL, qty: qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function decide(state: BarsState, i: number, c: bigint): (BuyInput | SellInput)[] {
  if (pos !== null) {
    if (c > pos.peak) pos.peak = c;
    const g = gainBps(c);
    const tpLevel = BigInt(TP1_BPS + TP_STEP_BPS * sellsDone);
    if (g >= tpLevel) {
      let q = (SELL_VAL * 10000000n) / c;
      if (q <= 0n) q = 1n;
      if (q >= pos.qty) {
        sellsDone++;
        return [sellOrder(pos.qty, 'tp')];
      }
      const rem = pos.qty - q;
      if (valueAt(q, c) >= MIN_NOTIONAL && valueAt(rem, c) >= MIN_NOTIONAL) {
        sellsDone++;
        return [sellOrder(q, 'tp')];
      }
      return [sellOrder(pos.qty, 'tp')];
    }
    if (g <= BigInt(-SL_BPS)) return [sellOrder(pos.qty, 'sl')];
    if (c * 10000n <= pos.peak * BigInt(10000 - TRAIL_BPS)) return [sellOrder(pos.qty, 'trail')];
    if (i - pos.entry >= MAX_HOLD) return [sellOrder(pos.qty, 'hold')];
    const r = rolling(i);
    if (pos.buys < MAX_BUYS && i - pos.lastBuyBar >= BUY_GAP) {
      const dip = ((r.high - c) * 10000n) / r.high;
      const bnc = ((c - r.low) * 10000n) / r.low;
      if (dip >= BigInt(DIP_BPS) && bnc >= BigInt(BOUNCE_BPS) && i - r.lowIdx <= FRESH_BARS) {
        const heldVal = valueAt(pos.qty, c);
        if (heldVal + TRANCHE <= MAX_POS) {
          const room = state.equity - heldVal;
          const notional = TRANCHE < state.cash ? TRANCHE : state.cash;
          if (notional >= MIN_NOTIONAL && notional <= room) return [buyOrder(notional, 'ladder')];
        }
      }
    }
    return [];
  }
  if (i < L || i <= cooldownUntil) return [];
  const r = rolling(i);
  const dip = ((r.high - c) * 10000n) / r.high;
  const bnc = ((c - r.low) * 10000n) / r.low;
  if (dip >= BigInt(DIP_BPS) && bnc >= BigInt(BOUNCE_BPS) && i - r.lowIdx <= FRESH_BARS) {
    const notional = TRANCHE < state.cash ? TRANCHE : state.cash;
    if (notional >= MIN_NOTIONAL && notional <= state.equity) return [buyOrder(notional, 'entry')];
  }
  return [];
}

await runBars({
  onBatch(state: BarsState, batch: Batch): (BuyInput | SellInput)[] {
    // One bar per batch; a minute with no CBBTC bar reuses the last close so the
    // bar index stays aligned with the batch sequence.
    let barClose: bigint | null = null;
    for (const b of batch.bars) {
      if (b.symbol === SYMBOL) barClose = BigInt(b.c);
    }
    if (barClose === null) {
      if (closes.length === 0) return [];
      barClose = closes[closes.length - 1] as bigint;
    }
    closes.push(barClose);
    const i = closes.length - 1;
    // Fold this batch's fills into the tracked position (fills are priced at this
    // bar's open, decided on the previous bar).
    for (const f of batch.fills) {
      if (f.status !== 'filled') {
        pending.delete(f.client_id);
        continue;
      }
      const m = pending.get(f.client_id);
      pending.delete(f.client_id);
      if (m === undefined) continue;
      if (m.side === 'buy') {
        const qty = BigInt(f.qty);
        const price = BigInt(f.price);
        if (pos === null) pos = { qty: 0n, spent: 0n, entry: i, peak: price, buys: 0, lastBuyBar: i };
        pos.qty += qty;
        pos.spent += m.notional;
        pos.buys++;
        pos.lastBuyBar = i;
        if (price > pos.peak) pos.peak = price;
      } else if (pos !== null) {
        const q = BigInt(f.qty);
        if (q >= pos.qty) {
          if (m.why === 'sl') cooldownUntil = i + COOLDOWN;
          pos = null;
          sellsDone = 0;
        } else {
          const remain = pos.qty - q;
          pos.spent = (pos.spent * remain) / pos.qty;
          pos.qty = remain;
        }
      }
    }
    if (state.warmingUp) return [];
    return decide(state, i, barClose);
  },
});
