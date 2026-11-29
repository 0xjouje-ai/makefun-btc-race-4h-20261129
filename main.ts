// Dip-ladder scalper for cbBTC/USDC on 1-minute bars (agent-fun/bars-replay/v1).
//
// Idea: the pool price on 1-minute bars mostly wiggles in a narrow band, with
// sharp dips that bounce back and sharp rips that fade. A grid ladder turns those
// wiggles into trades: buy small fixed-size tranches as the price steps down
// from an anchor, sell each tranche when it has recovered a fixed step up.
//
//   - One tranche is always exactly 100 USDC (the smallest buy the replay counts),
//     so price impact stays tiny (about 1.6 bps a leg) and a round trip costs
//     roughly 15 bps in fee + slippage + impact.
//   - The anchor is the price of the first (seed) fill of a ladder. Buy levels sit
//     at anchor - k * 10 bps, where k is one more than the tranches already held,
//     so the ladder buys deeper the further the price falls, at most 10 tranches
//     (the whole 1,000 USDC of starting capital).
//   - A tranche sells as soon as the close is 20 bps above the price it was
//     bought at. Sells bundle whole tranches, oldest first, until the sale is
//     worth at least 101 USDC at the latest close, because the replay rejects a
//     sell under 100 USDC unless it empties the position; when the whole position
//     is worth less than that, the bot sells everything instead.
//   - When the ladder is flat it re-anchors on the next bar and seeds again, so
//     it keeps trading through calm stretches instead of waiting for a big move.
//
// Long only, no leverage, no shorts. Deterministic: every decision is a pure
// function of the bars seen so far (integer prices compared as float64 ratios);
// it reads no clock, no environment and no randomness, so two runs on the same
// data produce the same orders.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
/** One tranche, in quote units (USDC has 6 decimals). */
const TRANCHE_QUOTE_UNITS = 100_000_000n;
/** The replay refuses a sell under 100 USDC unless it empties the position. */
const MIN_NOTIONAL_QUOTE_UNITS = 100_000_000n;
/** Bundle sells until they are worth at least this much at the latest close. */
const SELL_BUNDLE_TARGET_QUOTE_UNITS = 101_000_000n;
/** Buy step, in basis points below the anchor, per tranche already held. */
const BUY_STEP_BPS = 10;
/** Sell a tranche once the close is this many bps above its buy price. */
const SELL_STEP_BPS = 20;
/** At most this many tranches open at once (10 x 100 USDC = the whole account). */
const MAX_TRANCHES = 10;
/** Cap on the move from the latest close a fill may make, in basis points. */
const MAX_SLIPPAGE_BPS = 100;

interface Tranche {
  /** Fill price of the tranche, as a plain number (price_scale units). */
  buyPrice: number;
  /** Quantity held, in base units (qty_scale). */
  qty: bigint;
}

/** The ladder's tranches, oldest first. */
const tranches: Tranche[] = [];
/** Price the buy levels hang from; null while the ladder is flat and unseeded. */
let anchor: number | null = null;

/** Fold this batch's fills into the tranche ledger. */
function applyFills(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.symbol !== SYMBOL || fill.status !== 'filled') continue;
    if (fill.side === 'buy') {
      const price = Number(fill.price);
      const qty = BigInt(fill.qty);
      if (qty > 0n) {
        tranches.push({ buyPrice: price, qty });
        if (anchor === null) anchor = price;
      }
    } else {
      let left = BigInt(fill.qty);
      while (left > 0n && tranches.length > 0) {
        const first = tranches[0]!;
        if (first.qty <= left) {
          left -= first.qty;
          tranches.shift();
        } else {
          first.qty -= left;
          left = 0n;
        }
      }
    }
  }
}

/** Value of `qty` at the latest close, in quote units. */
function valueAtClose(state: BarsState, qty: bigint): bigint {
  return state.value(SYMBOL, qty);
}

await runBars({
  onBatch(state, batch): OrderInput[] {
    applyFills(batch);
    // Trade only on a fresh bar for our symbol, and never during warm-up.
    if (state.warmingUp) return [];
    if (!batch.bars.some((bar) => bar.symbol === SYMBOL)) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];
    const closeNum = Number(close);

    // Seed a fresh ladder: one tranche at the market.
    if (anchor === null && tranches.length === 0) {
      if (state.cash >= TRANCHE_QUOTE_UNITS && state.weightRoom(SYMBOL) >= TRANCHE_QUOTE_UNITS) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE_QUOTE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Sell when any tranche has recovered its sell step. The sale bundles
    // whole tranches, oldest first, until it is worth at least 101 USDC at
    // the latest close, because the replay rejects a sell under 100 USDC
    // unless it empties the position; when the whole position is worth less
    // than that, the bot sells everything instead.
    const ripeIndex = tranches.findIndex((t) => closeNum >= t.buyPrice * (1 + SELL_STEP_BPS / 10_000));
    if (ripeIndex >= 0) {
      let sellQty = 0n;
      let sellValue = 0n;
      for (const t of tranches) {
        sellQty += t.qty;
        sellValue += valueAtClose(state, t.qty);
        if (sellValue >= SELL_BUNDLE_TARGET_QUOTE_UNITS) break;
      }
      if (sellValue < MIN_NOTIONAL_QUOTE_UNITS) {
        sellQty = tranches.reduce((sum, t) => sum + t.qty, 0n);
      }
      const held = state.positions.get(SYMBOL);
      if (held !== undefined && held.qty < sellQty) sellQty = held.qty;
      if (sellQty > 0n) {
        return [{ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }

    // Buy the next level down when the close has stepped below it.
    if (anchor !== null && tranches.length < MAX_TRANCHES) {
      const level = anchor * (1 - (tranches.length + 1) * (BUY_STEP_BPS / 10_000));
      if (
        closeNum <= level &&
        state.cash >= TRANCHE_QUOTE_UNITS &&
        state.weightRoom(SYMBOL) >= TRANCHE_QUOTE_UNITS
      ) {
        return [{ side: 'buy', symbol: SYMBOL, notional_quote_units: TRANCHE_QUOTE_UNITS, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
    }

    // Flat again: drop the anchor so the next bar seeds a fresh ladder.
    if (tranches.length === 0) anchor = null;
    return [];
  },
});
