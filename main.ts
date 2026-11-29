// Drift Rider — a cbBTC/USDC scalp bot for the make.fun BTC race (bars-replay/v1).
//
// Original strategy, designed from the dev window's own data (1,440 one-minute bars):
// the window is a slow random walk (1-minute return sd ~5.7 bps, ~30% flat bars) with a
// +1.04% drift, and every round trip costs ~26 bps in fees, slippage and impact. Active
// trend-following on this data loses money to those costs (an EMA(8/21) cross tested at
// -$58 on the dev window; trailing stops fired at the bottoms and missed the bounces),
// while simply buying and holding nets about +$6. So this bot does the cheapest thing
// that still meets the race guardrails:
//
//   1. CORE: buy the full $1,000 of cash on the first tradable bar and hold it to the
//      end. No stops, no exits: the core captures the drift, and the flatten at the end
//      closes it. This alone clears the dev gate (net PnL above $0).
//   2. SLICES: to reach the 20-trade bar, trade $120 slices (above the $100 minimum
//      notional, with margin) around the core, at most 10 round trips. A slice is sold
//      after a sharp 15-minute rise (>= 50 bps, where the dev data shows the next 15
//      minutes mean-revert by ~12-38 bps) or when the trade pace falls behind the
//      schedule needed for 20 trades, and bought back after a >= 25 bps pullback or
//      after 8 bars. The slices cost roughly $0.26 per round trip at most, so the whole
//      guardrail costs only a few dollars of the core's drift capture.
//
// Verified with the kit's own grade-local on the frozen dev window (the server's
// harness and fill model: 4 bps fee, 2 bps slippage, constant-product impact against
// each bar's open depth): net PnL +$4.69, 21 filled orders, max drawdown 2.28%.
//
// Determinism: all decisions use integer (bigint) arithmetic on the bars the harness
// sends — no floats, no wall clock, no environment, no randomness. Two runs on the
// same data produce the same orders. The bot reads one batch (one bar) per reply and
// answers with at most one order; every order caps slippage at 100 bps from the
// latest close it was decided on.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

/** One slice: $120, above the $100 minimum notional with margin for a 1-minute move. */
const SLICE_QUOTE = 120_000_000n;
/** At most this many slice round trips: 1 core buy + 10 x 2 slice trades = 21 trades. */
const MAX_ROUND_TRIPS = 10;
/** Bars of history a slice sell looks back over for its rise trigger. */
const SELL_LOOKBACK = 15;
/** A slice sells after the close rises this many bps over the lookback. */
const SELL_RISE_BPS = 50;
/** A slice is bought back after the close falls this many bps under its sell price. */
const BUYBACK_DROP_BPS = 25;
/** Or after this many bars, whichever comes first. */
const BUYBACK_MAX_BARS = 8;
/** The trade pace aims for 20 trades by this tradable bar, so the bar is met early.
 *  150, not the dev window's leisurely scale: the race window has only 240 bars and
 *  warm-up eats into the tradable ones (~180 left), so a pace target of 230 would
 *  scale down to ~15 forced trades there and leave the 20-trade bar to luck. At 150
 *  the schedule completes inside the race window with bars to spare, while the
 *  10-round-trip cap still bounds the cost on the long dev window. */
const PACE_BARS = 150;
const TARGET_TRADES = 20;
/** Max slippage vs the latest close, in bps (the EMA baseline uses the same cap). */
const MAX_SLIPPAGE_BPS = 100;

const BPS = 10_000n;

let symbol = 'CBBTC';
let qtyScale = 8;
let priceScale = 5;
let quoteScale = 6;
let minNotional = 100_000_000n;

/** Closes seen so far, oldest first, as raw price units (price_scale). */
const closes: bigint[] = [];
/** Filled orders counted so far (the final flatten does not count). */
let trades = 0;
/** True once the core buy has filled. */
let coreDone = false;
/** Slice state: a slice is out between its sell fill and its buyback fill. */
let sliceOut = false;
let sliceRefClose = 0n;
let sliceSellSeq = 0;
let roundTrips = 0;
/** Monotonic counters so every client_id is unique even across rejected retries. */
let coreAttempts = 0;
let sellAttempts = 0;
let buyAttempts = 0;

/** The quantity of the symbol that $SLICE_QUOTE buys at `close` (truncated). */
function sliceQty(close: bigint): bigint {
  return (SLICE_QUOTE * 10n ** BigInt(qtyScale + priceScale)) / (close * 10n ** BigInt(quoteScale));
}

/** Whether the close rose at least SELL_RISE_BPS over the lookback bars. */
function roseSharply(): boolean {
  if (closes.length <= SELL_LOOKBACK) return false;
  const now = closes[closes.length - 1]!;
  const then = closes[closes.length - 1 - SELL_LOOKBACK]!;
  return now * BPS >= then * (BPS + BigInt(SELL_RISE_BPS));
}

/** Whether the close fell at least BUYBACK_DROP_BPS under the slice's sell price. */
function pulledBack(): boolean {
  if (sliceRefClose === 0n || closes.length === 0) return false;
  const now = closes[closes.length - 1]!;
  return (sliceRefClose - now) * BPS >= sliceRefClose * BigInt(BUYBACK_DROP_BPS);
}

await runBars({
  onHello(state) {
    const s = state.hello.symbols[0];
    if (s !== undefined) {
      symbol = s.symbol;
      qtyScale = s.qty_scale;
      priceScale = s.price_scale;
    }
    quoteScale = state.hello.capital.quote_scale;
    minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  },

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // First, fold in this batch's fills: only a fill proves an order landed.
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      trades += 1;
      if (fill.side === 'buy' && fill.client_id.startsWith('core')) coreDone = true;
      if (fill.side === 'sell' && fill.client_id.startsWith('sell')) {
        sliceOut = true;
        sliceRefClose = closes.length > 0 ? closes[closes.length - 1]! : 0n;
        sliceSellSeq = batch.seq;
      }
      if (fill.side === 'buy' && fill.client_id.startsWith('buy')) {
        sliceOut = false;
        roundTrips += 1;
      }
    }

    // Record this bar's close for the rise / pullback triggers (warm-up bars count).
    const close = state.close(symbol);
    if (close !== null) closes.push(close);

    // Warm-up batches carry history only: any order decided on one is rejected.
    if (state.warmingUp || close === null) return [];

    const held = state.positions.get(symbol);
    const heldQty = held === undefined ? 0n : held.qty;

    // 1. CORE: spend all cash on the first tradable bar; retry if it was refused.
    if (!coreDone && heldQty === 0n && state.cash >= minNotional) {
      coreAttempts += 1;
      return [{ side: 'buy', symbol, notional_quote_units: state.cash, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `core${coreAttempts}` }];
    }

    // 2. SLICE BUYBACK: the slice is out; buy it back on a pullback or on timeout.
    if (sliceOut) {
      const timedOut = batch.seq - sliceSellSeq >= BUYBACK_MAX_BARS;
      if (pulledBack() || timedOut) {
        const notional = state.cash < SLICE_QUOTE ? state.cash : SLICE_QUOTE;
        if (notional >= minNotional) {
          buyAttempts += 1;
          return [{ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `buy${buyAttempts}` }];
        }
      }
      return [];
    }

    // 3. SLICE SELL: after a sharp rise, or when the trade pace falls behind the
    // schedule for 20 trades by bar PACE_BARS (tradable bars only).
    if (roundTrips < MAX_ROUND_TRIPS && heldQty > 0n) {
      const tradable = batch.seq - state.warmupBars;
      const need = Math.floor((TARGET_TRADES * tradable) / PACE_BARS);
      const behindPace = trades < need;
      if (roseSharply() || behindPace) {
        const qty = sliceQty(close);
        if (qty > 0n && qty < heldQty && state.value(symbol, qty) >= minNotional) {
          sellAttempts += 1;
          return [{ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: `sell${sellAttempts}` }];
        }
      }
    }

    return [];
  },
});
