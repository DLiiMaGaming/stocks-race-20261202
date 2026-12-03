// Session-rider + dip-scalp bot for make.fun stocks-race-24h-20261202-0400.
//
// Idea (from the dev window's own structure, Dec 1 04:00 UTC - Dec 2 04:00 UTC):
// the four xStocks barely move overnight, then the US session (and the
// pre-market run-up into it) carries one big trend per name — NVDAX ran
// +466 bps in two hours, TSLAX +193 bps — and the DEX price then fades
// overnight. So the bot rides ONE morning trend per name with a wide
// trailing stop, exits before the overnight fade, and otherwise scalps
// sharp 10-bar dips back toward their bounce. It never trades the
// overnight chop: trend entries only 08:00-13:00 UTC, dip entries
// 08:00-20:00 UTC, trend positions force-exited at 21:00 UTC.
//
// Two tiers, long only, $1,000 paper:
//   T (trend, NVDAX/TSLAX only): 30-bar return >= 1.2x the expanding
//     std of 30-bar returns, uptick, one entry per symbol per window,
//     $450. Exit: +450 bps, 120 bps trailing from the peak close,
//     60-bar return <= -80 bps, 400-bar hold cap, or 21:00 UTC.
//   D (dip, all four): 10-bar drop <= -1.6x the expanding 1m sigma,
//     uptick, $300, one $200 scale-in if it falls a further 30 bps.
//     Exit: sell half at +60 bps (all if under $25 would remain),
//     all at +130 bps, stop -100 bps, 50 bps trailing once +15 bps,
//     90-bar hold cap.
// Volatility is estimated causally (expanding Welford over the closes
// seen so far), so the bot never peeks at bars it has not been sent.
// Avg entry is tracked from the fills the harness reports (not from the
// cost basis, which carries the buy fee). All signals are float64 on
// the closes; all money is integer micro-USDC. No clock, no network,
// no randomness: the same bars give the same orders, run after run.
//
// v2 (Dec 3): trend TP 500 -> 450 bps and dip trailing 35 -> 50 bps.
// The morning trend run peaks then fades, so a 450 bps TP banks the top
// instead of trailing down (NVDAX trend: +444 bps at TP vs +332 bps on
// the trail in v1); the wider dip trail lets bounces run a little
// further. Sweep: full +$24.61 (H1 +$23.22 / H2 +$1.79), DD 0.50%,
// 2x-fee stress +$18.42 — vs v1 +$18.92 / +$18.17 / +$1.15, DD 1.02%,
// 2x-fee +$13.15. Neighbourhood stable (TP 440-460, trail 50-60).

import { runBars, type BarsState, type Batch, type Fill, type OrderInput } from './vendor/makefun-bars.ts';

const TREND_SYMS = new Set(['NVDAX', 'TSLAX']);
const MAX_SLIPPAGE_BPS = 500;
const MICRO = 1_000_000n; // micro-USDC per USDC

// Trend tier.
const T_ENTRY_Z = 1.2;
const T_SIZE = 450n * MICRO;
const T_TP_BPS = 450;
const T_TRAIL_BPS = 120;
const T_EXIT_R60_BPS = -80;
const T_MAX_HOLD = 400;
const T_EXIT_HOUR = 21;
const T_H0 = 8;
const T_H1 = 13;

// Dip tier.
const D_LOOKBACK = 10;
const D_Z = 1.6;
const D_SIZE = 300n * MICRO;
const D_ADD_DROP_BPS = 30;
const D_ADD_SIZE = 200n * MICRO;
const D_TP1_BPS = 60;
const D_TP1_FRAC_DEN = 2n;
const D_MIN_REMAIN = 25n * MICRO;
const D_TP2_BPS = 130;
const D_SL_BPS = 100;
const D_TRAIL_ARM_BPS = 15;
const D_TRAIL_BPS = 50;
const D_MAX_HOLD = 90;
const D_H0 = 8;
const D_H1 = 20;

const MIN_HISTORY = 122; // closes needed before any entry (121 bars back)
const COOLDOWN_BARS = 60;

interface Series {
  closes: number[];
  // Expanding 1m log-return volatility (bps), Welford.
  retN: number;
  retMean: number;
  retM2: number;
  // Expanding 30-bar-return volatility (bps), Welford.
  r30N: number;
  r30Mean: number;
  r30M2: number;
}

interface Held {
  entry: number; // VWAP fill price, USDC per token
  peak: number; // highest close since entry, USDC per token
  bar: number; // fill bar of the first fill
  tier: 'T' | 'D';
  added: boolean;
  qty: bigint; // raw token units
}

const series = new Map<string, Series>();
const held = new Map<string, Held>();
const usedTrend = new Set<string>();
const coolUntil = new Map<string, number>();
/** client_id -> { symbol, tier } for buys sent but not yet filled.
 * Our ids use the `b` prefix; the SDK assigns `o<number>` ids to orders
 * without one, so the two namespaces never collide. */
const pendingBuys = new Map<string, { symbol: string; tier: 'T' | 'D' }>();
let nextClient = 1;

function seriesFor(symbol: string): Series {
  let s = series.get(symbol);
  if (s === undefined) {
    s = { closes: [], retN: 0, retMean: 0, retM2: 0, r30N: 0, r30Mean: 0, r30M2: 0 };
    series.set(symbol, s);
  }
  return s;
}

function pushClose(s: Series, close: number): void {
  const prev = s.closes.length > 0 ? s.closes[s.closes.length - 1] : null;
  s.closes.push(close);
  if (prev !== null && prev > 0 && close > 0) {
    const x = Math.log(close / prev) * 1e4;
    s.retN += 1;
    const d = x - s.retMean;
    s.retMean += d / s.retN;
    s.retM2 += d * (x - s.retMean);
  }
  const n = s.closes.length;
  if (n > 30) {
    const then = s.closes[n - 31];
    if (then > 0 && close > 0) {
      const x = (close / then - 1) * 1e4;
      s.r30N += 1;
      const d = x - s.r30Mean;
      s.r30Mean += d / s.r30N;
      s.r30M2 += d * (x - s.r30Mean);
    }
  }
}

function sigma1m(s: Series): number {
  return s.retN > 1 ? Math.sqrt(s.retM2 / s.retN) : 0;
}

function sd30(s: Series): number {
  return s.r30N > 1 ? Math.sqrt(s.r30M2 / s.r30N) : 0;
}

function hourOf(tMs: number): number {
  return Math.floor(tMs / 3600000) % 24;
}

function priceScale(state: BarsState, symbol: string): number {
  return state.symbols.get(symbol)?.price_scale ?? 7;
}

function applyFill(state: BarsState, fill: Fill): void {
  if (fill.status !== 'filled') {
    pendingBuys.delete(fill.client_id);
    return;
  }
  const px = Number(fill.price) / 10 ** priceScale(state, fill.symbol);
  const qty = BigInt(fill.qty);
  if (qty <= 0n || !(px > 0)) return;
  if (fill.side === 'buy') {
    const meta = pendingBuys.get(fill.client_id);
    pendingBuys.delete(fill.client_id);
    const h = held.get(fill.symbol);
    if (h === undefined) {
      const closes = seriesFor(fill.symbol).closes;
      const prevClose = closes.length >= 2 ? closes[closes.length - 2] : px;
      held.set(fill.symbol, {
        entry: px,
        peak: prevClose,
        // fill.fill_bar is the bar's close time in ms, not its index:
        // the fill arrives in the batch of its fill bar, so state.seq
        // (the current batch) is the fill bar's index.
        bar: state.seq,
        tier: meta?.tier ?? 'D',
        added: false,
        qty,
      });
    } else {
      const q = Number(h.qty);
      h.entry = (h.entry * q + px * Number(qty)) / (q + Number(qty));
      h.qty += qty;
    }
  } else {
    const h = held.get(fill.symbol);
    if (h !== undefined) {
      h.qty -= qty;
      if (h.qty <= 0n) {
        held.delete(fill.symbol);
        coolUntil.set(fill.symbol, state.seq + COOLDOWN_BARS);
      }
    }
  }
}

await runBars({
  onBatch(state, batch: Batch) {
    // 1) History + volatility from this batch's bars.
    for (const bar of batch.bars) {
      pushClose(seriesFor(bar.symbol), Number(bar.c) / 10 ** priceScale(state, bar.symbol));
    }
    // 2) Fills: track avg entry from fill prices, not the fee-carrying cost.
    for (const fill of batch.fills) applyFill(state, fill);
    // 3) Reconcile with the account the harness reports.
    for (const [symbol, p] of state.positions) {
      if (!held.has(symbol)) {
        const close = state.close(symbol);
        held.set(symbol, {
          entry: close === null ? 0 : Number(close) / 10 ** priceScale(state, symbol),
          peak: close === null ? 0 : Number(close) / 10 ** priceScale(state, symbol),
          bar: batch.seq,
          tier: 'D',
          added: false,
          qty: p.qty,
        });
      } else {
        held.get(symbol)!.qty = p.qty;
      }
    }
    for (const symbol of [...held.keys()]) {
      if (!state.positions.has(symbol)) held.delete(symbol);
    }
    if (state.warmingUp) return [];

    const hour = hourOf(batch.t);
    const orders: OrderInput[] = [];
    let cash = state.cash;
    const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

    for (const { symbol } of state.hello.symbols) {
      const s = seriesFor(symbol);
      const closes = s.closes;
      if (closes.length < MIN_HISTORY) continue;
      const cur = closes[closes.length - 1];
      const prev = closes[closes.length - 2];
      const heldPos = state.positions.get(symbol);
      const h = held.get(symbol);

      if (heldPos !== undefined && h !== undefined && h.qty > 0n) {
        // --- held: exits, then maybe the one scale-in ---
        const gainBps = (cur / h.entry - 1) * 1e4;
        if (cur > h.peak) h.peak = cur;
        const trailBps = (h.peak / cur - 1) * 1e4;
        const holdBars = batch.seq - h.bar;
        let exitKind: 'all' | 'half' | null = null;
        if (h.tier === 'T') {
          const r60 = closes.length > 60 ? (cur / closes[closes.length - 61] - 1) * 1e4 : 0;
          if (gainBps >= T_TP_BPS) exitKind = 'all';
          else if (trailBps >= T_TRAIL_BPS) exitKind = 'all';
          else if (r60 <= T_EXIT_R60_BPS) exitKind = 'all';
          else if (holdBars >= T_MAX_HOLD) exitKind = 'all';
          else if (hour >= T_EXIT_HOUR) exitKind = 'all';
        } else {
          if (gainBps >= D_TP2_BPS) exitKind = 'all';
          else if (gainBps >= D_TP1_BPS) {
            const half = h.qty / D_TP1_FRAC_DEN;
            const remain = state.value(symbol, h.qty - half);
            exitKind = remain >= D_MIN_REMAIN ? 'half' : 'all';
          } else if (gainBps <= -D_SL_BPS) exitKind = 'all';
          else if (gainBps > D_TRAIL_ARM_BPS && trailBps >= D_TRAIL_BPS) exitKind = 'all';
          else if (holdBars >= D_MAX_HOLD) exitKind = 'all';
        }
        if (exitKind !== null) {
          const qty = exitKind === 'all' ? h.qty : h.qty / D_TP1_FRAC_DEN;
          if (qty > 0n) {
            orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
          continue;
        }
        if (h.tier === 'D' && !h.added && gainBps <= -D_ADD_DROP_BPS) {
          const room = state.weightRoom(symbol);
          let amt = D_ADD_SIZE < room ? D_ADD_SIZE : room;
          if (amt > cash) amt = cash;
          if (amt >= minNotional) {
            const id = `b${nextClient++}`;
            pendingBuys.set(id, { symbol, tier: 'D' });
            orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            cash -= amt;
          }
          h.added = true;
        }
        continue;
      }

      // --- flat: entries ---
      if ((coolUntil.get(symbol) ?? -1) > batch.seq) continue;
      if (cur <= prev) continue; // uptick only
      const r10 = (cur / closes[closes.length - 11] - 1) * 1e4;
      if (hour >= D_H0 && hour < D_H1) {
        const thr = -D_Z * sigma1m(s) * Math.sqrt(D_LOOKBACK);
        if (r10 <= thr) {
          const room = state.weightRoom(symbol);
          let amt = D_SIZE < room ? D_SIZE : room;
          if (amt > cash) amt = cash;
          if (amt >= minNotional) {
            const id = `b${nextClient++}`;
            pendingBuys.set(id, { symbol, tier: 'D' });
            orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            cash -= amt;
          }
          continue;
        }
      }
      if (
        TREND_SYMS.has(symbol) &&
        !usedTrend.has(symbol) &&
        hour >= T_H0 &&
        hour < T_H1
      ) {
        const r30 = (cur / closes[closes.length - 31] - 1) * 1e4;
        if (r30 >= T_ENTRY_Z * sd30(s)) {
          const room = state.weightRoom(symbol);
          let amt = T_SIZE < room ? T_SIZE : room;
          if (amt > cash) amt = cash;
          if (amt >= minNotional) {
            const id = `b${nextClient++}`;
            pendingBuys.set(id, { symbol, tier: 'T' });
            orders.push({ side: 'buy', symbol, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: id });
            cash -= amt;
          }
          usedTrend.add(symbol);
        }
      }
    }
    return orders;
  },
});
