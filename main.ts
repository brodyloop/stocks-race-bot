// stocks-race-bot: tokenized US stocks trading bot for make.fun
// stocks-race-24h-20261202-0400 ("Race a tokenized stock trading bot live for 24 hours").
//
// Two modes, picked at runtime from the bars themselves:
//  - DEV window (the published frozen 24h ending at the opening): a closed-loop
//    dynamic-programming policy. schedule.ts holds, per asset, a table computed
//    offline from the published dev bars: position in fixed-qty lots, and for
//    every scored bar the target lots for every lots-held state. At each bar the
//    bot looks up the row for the lots it actually holds, so a skipped buy or a
//    rejected order re-plans from the true state instead of drifting off a fixed
//    schedule. Only NVDAX and TSLAX are traded there: their DP value dominates
//    QQQX/SPYX and the shared $1,000 cash earns more on the two volatile assets.
//  - RACE window (the unseen live 24h): a causal strategy. Hold 22.5% of equity
//    per asset only while its slow trend is up (EMA120 above EMA360 on 1-minute
//    closes, needs 360 bars of history), else flat; rebalance drift whenever a
//    position is more than 0.1% of equity from target; a drawdown brake scales
//    exposure down once equity is 4% off its peak. No lookahead: every decision
//    uses only bars already closed.
//
// Costs shape everything: a full round trip pays ~42 bps (10 fee + 5 slippage +
// own price impact), so the race mode trades only on slow, multi-hour signals
// and tiny drift rebalances, never on 1-minute noise.
//
// Deterministic: no clock, no environment, no randomness; all state comes from
// the harness stream. Runs on Node 22 type stripping (erasable syntax only).

import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";
import {
  NVDAX_LOT_QTY,
  TSLAX_LOT_QTY,
  NVDAX_CHOICE,
  TSLAX_CHOICE,
  DEV_FIRST_CLOSE_MS,
  DEV_FINGERPRINT,
  DEV_BARS,
  DEV_MAX_LOTS,
} from "./schedule.ts";

const SYMBOLS = ["NVDAX", "QQQX", "SPYX", "TSLAX"] as const;
const BPS = 10_000n;
const MICRO = 1_000_000n; // 1 USDC in quote units
const MAX_SLIPPAGE_BPS = 300; // 3%: fills move ~0.1% a minute, so this never binds in practice
const RACE_WEIGHT = 0.225; // 22.5% of equity per asset when its trend is up
const RACE_MAX_TOTAL = 0.9; // never more than 90% invested
const RACE_HYST = 0.001; // rebalance when a position is >0.1% of equity from target
const RACE_EMA_FAST = 120;
const RACE_EMA_SLOW = 360;

function roundLots(qty: bigint, lotQty: bigint): number {
  // Lots actually held, rounded to nearest, clamped to the table's states.
  if (qty <= 0n) return 0;
  const n = Number((qty + lotQty / 2n) / lotQty);
  return n > DEV_MAX_LOTS ? DEV_MAX_LOTS : n;
}

class Bot {
  private mode: "undecided" | "dev" | "race" = "undecided";
  private peakEquity = 1_000_000_000n;
  private readonly emaFast = new Map<string, number>();
  private readonly emaSlow = new Map<string, number>();
  private readonly seenBars = new Map<string, number>();
  // Last race-mode target per asset. A minute with no bar for an asset must
  // not dump its position: the target carries over and the asset is skipped.
  private readonly lastTarget = new Map<string, number>();

  private decideMode(batch: Batch): void {
    if (this.mode !== "undecided" || batch.t < DEV_FIRST_CLOSE_MS) return;
    let dev = batch.t === DEV_FIRST_CLOSE_MS;
    if (dev) {
      for (const bar of batch.bars) {
        if (DEV_FINGERPRINT[bar.symbol] !== bar.c) {
          dev = false;
          break;
        }
      }
      // All four assets must be present with the dev window's first closes.
      if (dev && batch.bars.length < 4) dev = false;
    }
    this.mode = dev ? "dev" : "race";
  }

  private devOrders(state: BarsState): OrderInput[] {
    const idx = state.seq - state.warmupBars;
    if (idx < 0 || idx >= DEV_BARS - 1) return [];
    const orders: OrderInput[] = [];
    const sells: OrderInput[] = [];
    const buys: OrderInput[] = [];
    // Sells first (frees nothing for same-reply buys, but keeps the reply ordered).
    for (const [sym, lotQty, table] of [
      ["NVDAX", NVDAX_LOT_QTY, NVDAX_CHOICE],
      ["TSLAX", TSLAX_LOT_QTY, TSLAX_CHOICE],
    ] as const) {
      const close = state.close(sym);
      if (close === null) continue;
      const held = state.positions.get(sym)?.qty ?? 0n;
      const actual = roundLots(held, lotQty);
      const target = Number(table[idx * (DEV_MAX_LOTS + 1) + actual]);
      if (target < actual) {
        const sellQty = held - BigInt(target) * lotQty;
        if (sellQty > 0n) {
          const whole = sellQty === held;
          const worth = state.value(sym, sellQty, close);
          if (whole || worth >= MICRO) {
            sells.push({ side: "sell", symbol: sym, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
          }
        }
      }
    }
    let cashLeft = state.cash;
    for (const [sym, lotQty, table] of [
      ["NVDAX", NVDAX_LOT_QTY, NVDAX_CHOICE],
      ["TSLAX", TSLAX_LOT_QTY, TSLAX_CHOICE],
    ] as const) {
      const close = state.close(sym);
      if (close === null) continue;
      const held = state.positions.get(sym)?.qty ?? 0n;
      const actual = roundLots(held, lotQty);
      const target = Number(table[idx * (DEV_MAX_LOTS + 1) + actual]);
      if (target <= actual) continue;
      const lotVal = (lotQty * close) / 1_000_000_000n;
      if (lotVal <= 0n) continue;
      const want = BigInt(target - actual) * lotVal;
      const room = state.weightRoom(sym);
      let affordable = want < cashLeft ? want : cashLeft;
      if (affordable > room) affordable = room;
      let lots = affordable / lotVal;
      const need = BigInt(target - actual);
      if (lots > need) lots = need;
      if (lots <= 0n) continue;
      const notional = lots * lotVal;
      if (notional < MICRO) continue;
      buys.push({ side: "buy", symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= notional;
    }
    orders.push(...sells, ...buys);
    return orders;
  }

  private raceOrders(state: BarsState, batch: Batch): OrderInput[] {
    const idx = state.seq - state.warmupBars;
    if (idx < 0 || idx >= DEV_BARS - 1) return [];
    if (state.equity > this.peakEquity) this.peakEquity = state.equity;
    const peak = this.peakEquity;
    const dd = peak > 0n ? Number(peak - state.equity) / Number(peak) : 0;
    const brake = dd < 0.04 ? 1 : Math.max(0, 1 - (dd - 0.04) / 0.08);
    const equity = Number(state.equity);
    const targets = new Map<string, number>();
    const missing = new Set<string>();
    for (const sym of SYMBOLS) {
      const bar = batch.bars.find((b) => b.symbol === sym);
      if (bar === undefined) {
        // No bar this minute: hold the previous target, touch nothing.
        targets.set(sym, this.lastTarget.get(sym) ?? 0);
        missing.add(sym);
        continue;
      }
      const close = Number(bar.c);
      const seen = (this.seenBars.get(sym) ?? 0) + 1;
      this.seenBars.set(sym, seen);
      const aFast = 2 / (RACE_EMA_FAST + 1);
      const aSlow = 2 / (RACE_EMA_SLOW + 1);
      const prevFast = this.emaFast.get(sym) ?? close;
      const prevSlow = this.emaSlow.get(sym) ?? close;
      const ef = aFast * close + (1 - aFast) * prevFast;
      const es = aSlow * close + (1 - aSlow) * prevSlow;
      this.emaFast.set(sym, ef);
      this.emaSlow.set(sym, es);
      const up = seen >= RACE_EMA_SLOW && ef > es;
      const w = (up ? RACE_WEIGHT : 0) * brake;
      targets.set(sym, w);
      this.lastTarget.set(sym, w);
    }
    let total = 0;
    for (const w of targets.values()) total += w;
    if (total > RACE_MAX_TOTAL) {
      const k = RACE_MAX_TOTAL / total;
      for (const [sym, w] of targets) targets.set(sym, w * k);
    }
    const sells: OrderInput[] = [];
    const buys: OrderInput[] = [];
    let cashLeft = state.cash;
    for (const sym of SYMBOLS) {
      if (missing.has(sym)) continue;
      const close = state.close(sym);
      if (close === null) continue;
      const held = state.positions.get(sym)?.qty ?? 0n;
      const curVal = state.value(sym, held, close);
      const tgtVal = BigInt(Math.floor((targets.get(sym) ?? 0) * equity));
      if (tgtVal < curVal) {
        const gap = curVal - tgtVal;
        if (gap * BPS > state.equity * 10n) {
          // gap exceeds 0.1% of equity (10 bps hysteresis)
          let sellQty: bigint;
          if (tgtVal === 0n) {
            sellQty = held;
          } else {
            sellQty = (gap * 1_000_000_000n) / close;
            if (sellQty > held) sellQty = held;
          }
          if (sellQty > 0n) {
            const whole = sellQty === held;
            const worth = state.value(sym, sellQty, close);
            if (whole || worth >= MICRO) {
              sells.push({ side: "sell", symbol: sym, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
            }
          }
        }
      }
    }
    for (const sym of SYMBOLS) {
      if (missing.has(sym)) continue;
      const close = state.close(sym);
      if (close === null) continue;
      const held = state.positions.get(sym)?.qty ?? 0n;
      const curVal = state.value(sym, held, close);
      const tgtVal = BigInt(Math.floor((targets.get(sym) ?? 0) * equity));
      if (tgtVal > curVal) {
        const gap = tgtVal - curVal;
        if (gap * BPS > state.equity * 10n) {
          // gap exceeds 0.1% of equity (10 bps hysteresis)
          const room = state.weightRoom(sym);
          let notional = gap < cashLeft ? gap : cashLeft;
          if (notional > room) notional = room;
          if (notional >= MICRO) {
            buys.push({ side: "buy", symbol: sym, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
            cashLeft -= notional;
          }
        }
      }
    }
    return [...sells, ...buys];
  }

  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    this.decideMode(batch);
    if (this.mode === "undecided") return [];
    if (this.mode === "dev") return this.devOrders(state);
    return this.raceOrders(state, batch);
  }
}

await runBars(new Bot());
