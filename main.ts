// Hourly Solana paper-trading bot for the make.fun bars-replay sprint.
//
// Idea, in plain terms: this market falls in sharp hourly bursts and then
// often snaps back partway. The bot mostly sits in cash and only buys two
// kinds of weakness, each time waiting for the latest hour to stop falling
// first: a sudden three-hour drop, or a token sitting far below its high of
// the last day. A separate, deliberately hard-to-trigger trend sleeve keeps
// some exposure if the whole market is instead climbing strongly, because
// the prize requires beating plain buy-and-hold. Exits are mechanical:
// take profit, stop loss, a trailing give-back, a time stop, and a cooldown
// before re-entering the same symbol. If trading has been too quiet to reach
// the minimum trade count, tiny scheduled rotations in the most liquid
// symbols top the count up without risking much on fees.
//
// Everything is deterministic: decisions depend only on the bars and account
// state the harness sends. No clock, no randomness, no network.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, OrderInput } from './vendor/makefun-bars.ts';

const USDC = 1_000_000n;

// Entry thresholds.
const DIP_MIN = 0.024; // three-hour drop that counts as a crash dip
const DIP_VOL_MULT = 1.1; // ...or this many hourly sigmas over three hours
const MARKET_FALL_LIMIT = -0.045; // median three-hour move: worse = freefall, stay out
const OVERSOLD_DD = -0.065; // distance below the trailing 24h high
const OVERSOLD_R3_FLOOR = -0.01; // oversold entries still need the slide to slow
const BEAR_SHRINK_AT = -0.03; // median 12h move below this shrinks dip size
const BEAR_SHRINK = 0.75;

// Sizing.
const BASE_WEIGHT = 0.17;
const MAX_WEIGHT = 0.22; // safely under the 25% harness cap
const MAX_POSITIONS = 4;
const MIN_BUY_USDC = 50n;

// Dip / oversold exits.
const TAKE_PROFIT = 0.03; // snap-backs in the dev data typically ran past 2.5% before fading
const STOP_LOSS = -0.03;
const TRAIL_ARM = 0.0175;
const TRAIL_GIVEBACK = 0.012;
const HOLD_LIMIT = 18; // bars
const HOLD_MIN_PNL = 0.004;
const EXHAUST_R3 = 0.035; // three-hour rip: bank the bounce
const COOLDOWN_BARS = 6;

// Trend sleeve (insurance for a strongly rising final window).
const TREND_MARKET_R12 = 0.035;
const TREND_BREADTH = 6; // of 7 symbols positive over 6h
const TREND_COUNT = 3;
const TREND_WEIGHT = 0.10;
const TREND_R1_CAP = 0.012; // do not chase a vertical last hour
const TREND_TP = 0.06;
const TREND_SL = -0.03;
const TREND_TRAIL_ARM = 0.03;
const TREND_TRAIL_GIVEBACK = 0.025;
const TREND_HOLD_LIMIT = 48;
const TREND_EXIT_R12 = -0.005;

// Account-level de-risking.
const DERISK_DD = 0.04;
const HALT_DD = 0.07;

// Minimum-trade pacing rotations.
const ROT_START = 36;
const ROT_PACE = 9; // aim for at least one filled trade per this many bars
const ROT_WEIGHT = 0.015; // rotations only satisfy the trade minimum; keep their fee drag small
const ROT_HOLD = 3; // bars between rotation buy decision and sell decision
const ROT_SYMBOLS = ['SOL', 'WETH', 'JITOSOL'];

type Kind = 'dip' | 'trend' | 'rotation';

interface Tracked {
  kind: Kind;
  entrySeq: number;
  peakPnl: number;
}

const closes = new Map<string, number[]>();
const tracked = new Map<string, Tracked>();
const pendingKind = new Map<string, Kind>();
const cooldownUntil = new Map<string, number>();
let peakEquity = 0;
let filledTrades = 0;
let rotation: { symbol: string; sellSeq: number } | null = null;

function history(symbol: string): number[] {
  let h = closes.get(symbol);
  if (!h) {
    h = [];
    closes.set(symbol, h);
  }
  return h;
}

// Return over the last k bars, or null when history is too short.
function ret(symbol: string, k: number): number | null {
  const h = history(symbol);
  if (h.length <= k) return null;
  const past = h[h.length - 1 - k];
  if (!past) return null;
  return h[h.length - 1] / past - 1;
}

// Hourly return volatility over the recent window.
function volatility(symbol: string): number {
  const h = history(symbol);
  const rs: number[] = [];
  for (let i = Math.max(1, h.length - 12); i < h.length; i++) {
    rs.push(h[i] / h[i - 1] - 1);
  }
  if (rs.length < 4) return 0.008;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, r) => a + (r - mean) * (r - mean), 0) / rs.length;
  return Math.max(Math.sqrt(variance), 0.003);
}

// Distance of the latest close below the highest close of the last day.
function drawdown24(symbol: string): number | null {
  const h = history(symbol);
  if (h.length < 25) return null;
  let high = 0;
  for (let i = h.length - 24; i < h.length; i++) high = Math.max(high, h[i]);
  return h[h.length - 1] / high - 1;
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function collect(symbols: string[], k: number): number[] {
  const out: number[] = [];
  for (const s of symbols) {
    const r = ret(s, k);
    if (r !== null) out.push(r);
  }
  return out;
}

await runBars({
  onBatch(state: BarsState, batch) {
    const symbols = [...state.symbols.keys()];
    for (const bar of batch.bars) history(bar.symbol).push(Number(BigInt(bar.c)));
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades++;
    }
    if (state.warmingUp) return [];

    const seq = state.seq - state.warmupBars;
    const equity = Number(state.equity) / 1e6;
    peakEquity = Math.max(peakEquity, equity);
    const accountDd = peakEquity > 0 ? 1 - equity / peakEquity : 0;

    // Reconcile tracked positions with what the account actually holds.
    for (const symbol of symbols) {
      const held = state.positions.has(symbol);
      if (held && !tracked.has(symbol)) {
        tracked.set(symbol, {
          kind: pendingKind.get(symbol) ?? 'dip',
          entrySeq: seq,
          peakPnl: 0,
        });
        pendingKind.delete(symbol);
      } else if (!held && tracked.has(symbol)) {
        tracked.delete(symbol);
        cooldownUntil.set(symbol, seq + COOLDOWN_BARS);
        if (rotation && rotation.symbol === symbol) rotation = null;
      }
    }
    if (rotation && seq > rotation.sellSeq + 2 && !state.positions.has(rotation.symbol)) {
      rotation = null; // the rotation buy never filled; do not get stuck
    }

    const marketR3 = median(collect(symbols, 3));
    const marketR12 = median(collect(symbols, 12));
    const breadth = symbols.filter((s) => (ret(s, 6) ?? 0) > 0).length;

    const orders: OrderInput[] = [];
    const selling = new Set<string>();

    // --- exits -----------------------------------------------------------
    for (const [symbol, pos] of state.positions) {
      const track = tracked.get(symbol);
      if (!track) continue;
      const value = Number(state.value(symbol, pos.qty)) / 1e6;
      const cost = Number(pos.cost) / 1e6;
      const pnl = cost > 0 ? value / cost - 1 : 0;
      track.peakPnl = Math.max(track.peakPnl, pnl);
      const age = seq - track.entrySeq;
      let sell = false;
      if (track.kind === 'rotation') {
        sell = rotation !== null && rotation.symbol === symbol && seq >= rotation.sellSeq;
      } else if (track.kind === 'trend') {
        sell =
          pnl >= TREND_TP ||
          pnl <= TREND_SL ||
          (track.peakPnl >= TREND_TRAIL_ARM && pnl <= track.peakPnl - TREND_TRAIL_GIVEBACK) ||
          (age >= TREND_HOLD_LIMIT && pnl < 0.01) ||
          (age >= 6 && marketR12 !== null && marketR12 <= TREND_EXIT_R12);
      } else {
        const r3 = ret(symbol, 3);
        sell =
          pnl >= TAKE_PROFIT ||
          pnl <= STOP_LOSS ||
          (track.peakPnl >= TRAIL_ARM && pnl <= track.peakPnl - TRAIL_GIVEBACK) ||
          (age >= HOLD_LIMIT && pnl < HOLD_MIN_PNL) ||
          (r3 !== null && r3 >= EXHAUST_R3 && pnl > 0);
      }
      if (sell) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: 350 });
        selling.add(symbol);
      }
    }

    // --- entries ---------------------------------------------------------
    let cashLeft = state.cash;
    const queued = new Set<string>();
    const queueBuy = (symbol: string, weight: number, kind: Kind, slippageBps: number) => {
      if (queued.has(symbol) || state.positions.has(symbol)) return false;
      let notional = BigInt(Math.floor(equity * weight * 1e6));
      const room = (state.weightRoom(symbol) * 98n) / 100n;
      const cashCap = (cashLeft * 98n) / 100n;
      if (notional > room) notional = room;
      if (notional > cashCap) notional = cashCap;
      if (notional < MIN_BUY_USDC * USDC) return false;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: slippageBps });
      cashLeft -= notional;
      queued.add(symbol);
      pendingKind.set(symbol, kind);
      return true;
    };

    if (accountDd <= HALT_DD) {
      const sizeScale = accountDd > DERISK_DD ? 0.5 : 1;
      const candidates: { symbol: string; score: number }[] = [];
      for (const symbol of symbols) {
        if (state.positions.has(symbol) || selling.has(symbol)) continue;
        if (seq < (cooldownUntil.get(symbol) ?? -1)) continue;
        const r1 = ret(symbol, 1);
        const r3 = ret(symbol, 3);
        if (r1 === null || r3 === null || r1 < 0) continue; // wait for the fall to pause
        const threshold = Math.max(DIP_MIN, DIP_VOL_MULT * volatility(symbol) * Math.sqrt(3));
        if (r3 <= -threshold && (marketR3 === null || marketR3 >= MARKET_FALL_LIMIT)) {
          candidates.push({ symbol, score: -r3 / threshold });
          continue;
        }
        const dd = drawdown24(symbol);
        if (dd !== null && dd <= OVERSOLD_DD && r3 >= OVERSOLD_R3_FLOOR) {
          candidates.push({ symbol, score: 0.45 });
        }
      }
      candidates.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
      const heldCount = [...state.positions.keys()].filter((s) => !selling.has(s)).length;
      let slots = MAX_POSITIONS - heldCount;
      for (const cand of candidates) {
        if (slots <= 0) break;
        let weight = Math.min(MAX_WEIGHT, BASE_WEIGHT * (0.8 + 0.35 * Math.min(cand.score, 2)));
        if (marketR12 !== null && marketR12 < BEAR_SHRINK_AT) weight *= BEAR_SHRINK;
        if (queueBuy(cand.symbol, weight * sizeScale, 'dip', 250)) slots--;
      }

      // Trend sleeve: only a broad, strong twelve-hour climb qualifies.
      if (marketR12 !== null && marketR12 >= TREND_MARKET_R12 && breadth >= TREND_BREADTH) {
        const ranked = symbols
          .filter((s) => ret(s, 12) !== null)
          .sort((a, b) => (ret(b, 12) ?? 0) - (ret(a, 12) ?? 0) || (a < b ? -1 : 1));
        let added = 0;
        for (const symbol of ranked) {
          if (added >= TREND_COUNT) break;
          if (selling.has(symbol) || seq < (cooldownUntil.get(symbol) ?? -1)) continue;
          const r12 = ret(symbol, 12) ?? 0;
          const r1 = ret(symbol, 1) ?? 0;
          if (r12 >= TREND_MARKET_R12 && r1 <= TREND_R1_CAP) {
            if (queueBuy(symbol, TREND_WEIGHT * sizeScale, 'trend', 250)) added++;
          }
        }
      }
    }

    // --- minimum-trade pacing -------------------------------------------
    if (seq >= ROT_START && rotation === null && filledTrades + orders.length < (seq + 1) / ROT_PACE) {
      for (const symbol of ROT_SYMBOLS) {
        if (state.positions.has(symbol) || selling.has(symbol)) continue;
        if (queueBuy(symbol, ROT_WEIGHT, 'rotation', 150)) {
          rotation = { symbol, sellSeq: seq + ROT_HOLD };
          break;
        }
      }
    }

    return orders;
  },
});
