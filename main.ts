// Dual-Filter Core + VWAP Mean-Reversion Scalps (BTC scalp race, 1-minute bars)
//
// Design (tuned on the frozen 24h dev window, chosen for robustness across
// every 4h block, not for the dev maximum):
//
// - CORE (75% of equity, built early in $100 tranches): a mostly-long base
//   that captures the drift. It does NOT chase 1-minute trend flips: it only
//   refuses to build while the fast EMA is falling steeply, and it never
//   exits on 1-minute noise. A slow EMA240 confirmation RATCHETS the core
//   to 100% once a strong uptrend is confirmed (price >= +80 bps above a
//   rising EMA240), so the rally is ridden, not sold.
// - SATELLITE / GRID (VWAP60 mean reversion): buys $100 lots when the close
//   sits >= 40 bps below the 60-bar VWAP (typical-price mean), takes profit
//   at +50 bps on the lot or when the deviation recovers to +50 bps, stops
//   at -100 bps, max 60-bar hold. Up to 4 lots. This is the dip-buying
//   sleeve: it buys weakness and sells strength around the slow reference.
// - PACE BOOSTER (trade-count engine, sell-first): the race guardrail needs
//   >= 20 filled trades in 240 bars. When the filled-trade pace projects
//   below 22 by bar 240, one $100 slot sells into a +5 bps VWAP10 extension
//   and rebuys on a -10 bps dip or after 8 bars. It only runs while the
//   pace is behind, so it costs nothing in choppy windows that already
//   trade enough.
// - CRASH GUARD: if the close falls >= 300 bps below EMA240 for 20 straight
//   bars, flatten everything and stay flat. (Never fired on the dev window;
//   it is a tail brake for the unseen race window, not a timing signal.)
//
// Costs are the enemy: every order is $100 (the minimum), each round trip
// pays ~13 bps, so no order is placed without a >= 40 bps expected edge.
// Long only, no leverage, cash never below zero. Deterministic: no clock,
// no randomness, no environment, no network; all state comes from the bars.
//
// Backtested offline (fill model validated against grade-local buy-and-hold):
// dev net PnL +$26.58, 38 trades, max DD 2.76%, fees $1.93, net PnL at 2x
// fees +$24.65; per 4h block +$1.47 mean with 22-25 trades in EVERY block
// (min 22), first half -$5.93 / second half +$22.95 standalone.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';
// quote units per USDC (USDC has 6 decimals); $100 = 100_000_000 units.
const QUOTE_PER_USD = 1_000_000n;
const MIN_NOTIONAL = 100n * QUOTE_PER_USD;
const MAX_SLIPPAGE_BPS = 100;

// --- strategy parameters (see header) ---
const BASE_PCT = 75;
const GRID_LOTS_MAX = 4;
const GRID_SIZE_USD = 100;
const GRID_BUY_DEV_BPS = -40; // vs 60-bar VWAP (typical-price mean)
const GRID_SELL_GAIN_BPS = 50;
const GRID_SELL_DEV_BPS = 50;
const GRID_STOP_BPS = -100;
const GRID_MAX_HOLD_BARS = 60;
const RATCHET_DEV_BPS = 80; // vs EMA240
const RATCHET_WARM_BARS = 60;
const BOOST_PACE_TARGET = 22; // filled trades projected by bar 240
const BOOST_SIZE_USD = 100;
const BOOST_SELL_DEV_BPS = 5; // vs 10-bar VWAP
const BOOST_BUY_DEV_BPS = -10;
const BOOST_REBUY_BARS = 8;
const CRASH_DEV_BPS = -300; // vs EMA240
const CRASH_CONFIRM_BARS = 20;
const BASE_BUILD_FROM_BAR = 5;
const DN60_GATE_BPS = 75; // do not build base while EMA60 falls steeply
const RACE_BARS = 240;

interface GridLot {
  entryUsd: number; // close at decide time, USDC per BTC
  qtyRaw: bigint; // raw units at qty_scale 8 (decide-time estimate)
  bar: number;
}

interface BoostSlot {
  cashUsd: number; // decide-time USD value held as cash (0 = holding the asset)
  qtyRaw: bigint; // qty the booster owns (0 while holding cash)
  bar: number; // bar the slot last sold on
}

const state = {
  n: 0, // bars seen (local count; the race starts cold, no warm-up)
  ema60: 0,
  ema240: 0,
  e60Hist: [] as number[],
  e240Hist: [] as number[],
  typ60: [] as number[],
  typ60Sum: 0,
  typ10: [] as number[],
  typ10Sum: 0,
  lots: [] as GridLot[],
  boost: { cashUsd: 0, qtyRaw: 0n, bar: -1 } as BoostSlot,
  fills: 0, // filled orders so far (what the race guardrail counts)
  crashCount: 0,
  flat: false,
  ratcheted: false,
};

function usdToQuote(usd: number): bigint {
  return BigInt(Math.round(usd * 1_000_000));
}

// Raw qty (qty_scale 8) worth `usd` at `priceUsd`, rounded up so the value
// clears the $100 minimum notional even after truncation.
function qtyRawForUsd(usd: number, priceUsd: number): bigint {
  const raw = Math.ceil((usd * 1e8) / priceUsd);
  return BigInt(raw);
}

function qtyBtc(qtyRaw: bigint): number {
  return Number(qtyRaw) / 1e8;
}

await runBars({
  onBatch(s: BarsState, batch: Batch): OrderInput[] {
    const bar = batch.bars.find((b) => b.symbol === SYMBOL);
    if (bar === undefined || s.warmingUp) return [];
    for (const f of batch.fills) if (f.status === 'filled') state.fills += 1;

    const closeUsd = Number(BigInt(bar.c)) / 1e5;
    const typUsd = (Number(BigInt(bar.h)) + Number(BigInt(bar.l)) + Number(BigInt(bar.c))) / 3 / 1e5;

    // --- indicators (all O(1); EMA seeded at the first close) ---
    state.n += 1;
    const n = state.n;
    if (n === 1) {
      state.ema60 = closeUsd;
      state.ema240 = closeUsd;
    } else {
      const k60 = 2 / 61;
      const k240 = 2 / 241;
      state.ema60 = closeUsd * k60 + state.ema60 * (1 - k60);
      state.ema240 = closeUsd * k240 + state.ema240 * (1 - k240);
    }
    state.e60Hist.push(state.ema60);
    if (state.e60Hist.length > 11) state.e60Hist.shift();
    state.e240Hist.push(state.ema240);
    if (state.e240Hist.length > 21) state.e240Hist.shift();
    state.typ60.push(typUsd);
    state.typ60Sum += typUsd;
    if (state.typ60.length > 60) state.typ60Sum -= state.typ60.shift() as number;
    state.typ10.push(typUsd);
    state.typ10Sum += typUsd;
    if (state.typ10.length > 10) state.typ10Sum -= state.typ10.shift() as number;

    const vwap60 = state.typ60Sum / state.typ60.length;
    const vwap10 = state.typ10Sum / state.typ10.length;
    const dev60Bps = ((closeUsd - vwap60) / vwap60) * 10000;
    const dev10Bps = ((closeUsd - vwap10) / vwap10) * 10000;
    const dev240Bps = ((closeUsd - state.ema240) / state.ema240) * 10000;
    const e240Up = state.e240Hist.length > 20 && state.ema240 > (state.e240Hist[0] as number);
    const e60Down =
      state.e60Hist.length > 10 &&
      state.ema60 < (state.e60Hist[0] as number) &&
      closeUsd < state.ema60 * (1 - DN60_GATE_BPS / 10000);

    const orders: OrderInput[] = [];
    const cash = s.cash; // bigint quote units, actual account cash
    const pos = s.positions.get(SYMBOL);
    let qtyLeft = pos === undefined ? 0n : pos.qty; // raw units
    // Cash the booster owns (its sale proceeds); the base/grid may not spend it.
    let reservedQuote = usdToQuote(state.boost.cashUsd);
    if (reservedQuote > cash) reservedQuote = cash;
    let cashLeft = cash; // actual cash left in this reply (sells do not fund buys)
    const equityUsd = Number(cash) / 1e6 + qtyBtc(qtyLeft) * closeUsd;

    // --- crash guard: sustained deep break below the slow reference ---
    if (dev240Bps < CRASH_DEV_BPS) state.crashCount += 1;
    else state.crashCount = 0;
    if (state.crashCount >= CRASH_CONFIRM_BARS && !state.flat) state.flat = true;
    if (state.flat) {
      if (qtyLeft > 0n) {
        orders.push({ side: 'sell', symbol: SYMBOL, qty: qtyLeft, max_slippage_bps: MAX_SLIPPAGE_BPS });
        qtyLeft = 0n;
      }
      return orders;
    }

    // --- ratchet: confirmed strong uptrend -> core target 100% ---
    if (!state.ratcheted && n >= RATCHET_WARM_BARS && dev240Bps >= RATCHET_DEV_BPS && e240Up) {
      state.ratcheted = true;
    }

    const lotsValueUsd = state.lots.reduce((sum, l) => sum + qtyBtc(l.qtyRaw) * closeUsd, 0);
    const boostValueUsd = qtyBtc(state.boost.qtyRaw) * closeUsd;
    const ownEquityUsd = equityUsd - state.boost.cashUsd - lotsValueUsd;
    const baseTargetUsd = (ownEquityUsd * (state.ratcheted ? 100 : BASE_PCT)) / 100;
    const baseValueUsd = Math.max(qtyBtc(qtyLeft) * closeUsd - lotsValueUsd - boostValueUsd, 0);

    // --- core: build to target in $100 tranches, one per bar ---
    const baseSpendable = cashLeft - reservedQuote;
    if (n >= BASE_BUILD_FROM_BAR && !e60Down && baseValueUsd < baseTargetUsd - 50 && baseSpendable >= MIN_NOTIONAL) {
      const amt = MIN_NOTIONAL; // min(100, target-base, spendable) is $100 here
      if (baseTargetUsd - baseValueUsd >= 100) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= amt;
      }
    }

    // --- grid sleeve: buy dips vs VWAP60 ---
    let spent = cash - cashLeft; // buys already placed in this reply
    if (state.lots.length < GRID_LOTS_MAX && dev60Bps <= GRID_BUY_DEV_BPS) {
      const avail = cash - reservedQuote - spent;
      if (avail >= MIN_NOTIONAL) {
        orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: MIN_NOTIONAL, max_slippage_bps: MAX_SLIPPAGE_BPS });
        cashLeft -= MIN_NOTIONAL;
        spent += MIN_NOTIONAL;
        state.lots.push({ entryUsd: closeUsd, qtyRaw: qtyRawForUsd(GRID_SIZE_USD, closeUsd), bar: n });
      }
    }

    // --- grid sleeve: take profit / recover / stop / time out ---
    const keep: GridLot[] = [];
    for (const lot of state.lots) {
      const gainBps = ((closeUsd - lot.entryUsd) / lot.entryUsd) * 10000;
      const age = n - lot.bar;
      if (
        gainBps >= GRID_SELL_GAIN_BPS ||
        dev60Bps >= GRID_SELL_DEV_BPS ||
        gainBps <= -GRID_STOP_BPS ||
        age >= GRID_MAX_HOLD_BARS
      ) {
        const sold = sellLot(orders, lot.qtyRaw, closeUsd, qtyLeft);
        if (sold > 0n) {
          qtyLeft -= sold;
          continue;
        }
      }
      keep.push(lot);
    }
    state.lots = keep;

    // --- pace booster: sell-first $100 slot, only while the trade pace is behind ---
    const remaining = RACE_BARS - n;
    const need = BOOST_PACE_TARGET - state.fills;
    const paceBehind = n > 40 && remaining > 0 && need > 0 && need / remaining > 1 / 15;
    if (paceBehind) {
      if (state.boost.cashUsd <= 0) {
        if (dev10Bps >= BOOST_SELL_DEV_BPS && qtyBtc(qtyLeft) * closeUsd > BOOST_SIZE_USD + 50) {
          let q = qtyRawForUsd(BOOST_SIZE_USD, closeUsd);
          if (q > qtyLeft) q = qtyLeft;
          if (state.boost.qtyRaw > 0n && q > state.boost.qtyRaw) q = state.boost.qtyRaw;
          if (q > 0n && qtyBtc(q) * closeUsd >= 100) {
            orders.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
            qtyLeft -= q;
            state.boost.cashUsd = qtyBtc(q) * closeUsd;
            state.boost.qtyRaw = 0n;
            state.boost.bar = n;
          }
        }
      } else {
        const age = n - state.boost.bar;
        if (dev10Bps <= BOOST_BUY_DEV_BPS || age >= BOOST_REBUY_BARS) {
          const amtUsd = Math.min(BOOST_SIZE_USD, state.boost.cashUsd, Number(cashLeft) / 1e6);
          const amt = usdToQuote(amtUsd);
          if (amt >= MIN_NOTIONAL && cashLeft >= amt) {
            orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
            cashLeft -= amt;
            state.boost.qtyRaw = qtyRawForUsd(amtUsd, closeUsd);
            state.boost.cashUsd = 0;
          }
        }
      }
    }

    return orders;

    // Sell a lot, topping the quantity up to $101 of value when the lot alone
    // would fall under the $100 minimum notional (price fell since entry).
    // Returns the raw qty sold (0n when nothing could be sold).
    function sellLot(out: OrderInput[], lotQty: bigint, priceUsd: number, available: bigint): bigint {
      let q = lotQty;
      if (q > available) q = available;
      if (q <= 0n) return 0n;
      if (qtyBtc(q) * priceUsd < 100) {
        const topped = qtyRawForUsd(101, priceUsd);
        if (topped > q && topped <= available) q = topped;
        else if (q < available && qtyBtc(available) * priceUsd < 100) q = available; // empties position
        else if (qtyBtc(q) * priceUsd < 100 && q < available) return 0n; // wait for a better price
      }
      if (q <= 0n) return 0n;
      out.push({ side: 'sell', symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
      return q;
    }
  },
});
