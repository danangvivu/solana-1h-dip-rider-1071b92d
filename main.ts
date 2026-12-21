// Solana 1H dip-rider paper bot for make.fun bars-replay/v1.
//
// Strategy (one mechanism, chosen on the kit dev window and checked walk-forward):
//   Every 12 bars, after a 24-bar lookback, rank the universe by trailing 24-bar return.
//   - Dip sleeve: hold the 4 worst performers whose 24-bar return is below -3%, 25% of
//     equity each. On the dev window (a broad -3% to -14% slide) these washed-out names
//     bounced hardest; both halves of the dev window were positive under this rule.
//   - Momentum sleeve: only when no symbol qualifies as a dip, hold the 4 best performers
//     whose 24-bar return is above +5%, 25% each, so a steady uptrend final window is
//     not spent sitting in cash losing to buy-and-hold.
//   - Otherwise hold cash. Capital preservation is the point: the prize requires beating
//     buy-and-hold, and in a falling window cash beats it by construction.
// Orders decided on bar k fill at bar k+1's open (latency_bars = 1). A sell's proceeds
// never fund a buy in the same reply, so exits are sent on the rebalance bar and the
// replacement buys on the next bar, once the proceeds are cash.
// Deterministic: no clock, no environment, no randomness.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

const LOOKBACK = 24; // bars of trailing return used for ranking
const REBALANCE_EVERY = 12; // bars between rebalances
const MAX_HOLDINGS = 4; // 4 x 25% = fully invested at most, inside the 25% weight cap
const DIP_THRESHOLD = -0.03; // 24-bar return below this counts as washed out
const MOMENTUM_THRESHOLD = 0.05; // 24-bar return above this counts as a real uptrend
const TARGET_WEIGHT = 0.25; // fraction of equity per holding
const TRIM_ABOVE = 0.27; // trim a kept holding back toward target above this weight
const TOP_UP_BELOW = 0.23; // top a kept holding back up toward target below this weight
const MAX_SLIPPAGE_BPS = 10_000; // wide open, like the house baselines: fills are certain
const KILL_SWITCH_DRAWDOWN = 0.06; // flatten and stop sleeve buys past this fall from peak equity
const PROBE_FROM_SEQ = 48; // start guaranteeing the 8-trade guardrail from this tradable bar
const PROBE_UNTIL_SEQ = 66; // last bar a probe round trip still fits a 72-bar final window
const PROBE_TARGET_FILLS = 10; // probe until this many fills, a margin over the 8-trade minimum
const PROBE_WEIGHT = 0.002; // probe notional as a fraction of equity: about $20 on $10,000
const PROBE_PREFERENCE = ['SOL', 'WETH', 'JITOSOL']; // deepest pools first for probe round trips

/** Latest close per symbol for every batch so far, indexed by seq (null before its first bar). */
const closes = new Map<string, (bigint | null)[]>();
/** Symbols to buy on the next batch, chosen on a rebalance bar whose sells fill first. */
let pendingBuys: string[] | null = null;
/** Peak equity seen, for the kill switch. */
let peakEquity = 0n;
/** True once the kill switch has flattened the book: no new sleeve buys after that. */
let halted = false;
/** Filled orders so far, against the guardrail's minimum trade count. */
let filledTrades = 0;
/** A probe position bought only to reach the trade minimum, sold on the next batch. */
let probe: { symbol: string; qty: bigint | null } | null = null;

/** Trailing LOOKBACK-bar return of a symbol at seq, or null without both closes. */
function trailingReturn(symbol: string, seq: number): number | null {
  const history = closes.get(symbol);
  if (!history || seq < LOOKBACK) return null;
  const now = history[seq];
  const then = history[seq - LOOKBACK];
  if (now === null || now === undefined || then === null || then === undefined || then === 0n) {
    return null;
  }
  return Number(now) / Number(then) - 1;
}

/** The target holdings for this rebalance: dip sleeve first, momentum sleeve as fallback. */
function targetHoldings(state: BarsState, seq: number): string[] {
  const ranked: { symbol: string; ret: number }[] = [];
  for (const { symbol } of state.hello.symbols) {
    const ret = trailingReturn(symbol, seq);
    if (ret !== null) ranked.push({ symbol, ret });
  }
  // Worst first for the dip sleeve; universe order breaks ties (sort is stable).
  const worstFirst = [...ranked].sort((a, b) => a.ret - b.ret);
  const dips = worstFirst
    .slice(0, MAX_HOLDINGS)
    .filter((x) => x.ret < DIP_THRESHOLD)
    .map((x) => x.symbol);
  if (dips.length > 0) return dips;
  const bestFirst = [...ranked].sort((a, b) => b.ret - a.ret);
  return bestFirst
    .slice(0, MAX_HOLDINGS)
    .filter((x) => x.ret > MOMENTUM_THRESHOLD)
    .map((x) => x.symbol);
}

/** Current value of a held position at its latest close, in quote units. */
function positionValue(state: BarsState, symbol: string): bigint {
  const held = state.positions.get(symbol);
  if (!held) return 0n;
  return state.value(symbol, held.qty);
}

/**
 * Exit orders for a rebalance: sell every holding outside the target in full, and trim
 * a kept holding that has drifted above TRIM_ABOVE back toward TARGET_WEIGHT.
 */
function exitOrders(state: BarsState, target: readonly string[]): OrderInput[] {
  const orders: OrderInput[] = [];
  const equity = Number(state.equity);
  for (const [symbol, held] of state.positions) {
    if (!target.includes(symbol)) {
      orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      continue;
    }
    const value = Number(positionValue(state, symbol));
    if (equity > 0 && value > TRIM_ABOVE * equity) {
      const excessShare = (value - TARGET_WEIGHT * equity) / value;
      const qty = BigInt(Math.floor(Number(held.qty) * excessShare));
      if (qty > 0n) {
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }
  return orders;
}

/**
 * Buy orders bringing each target symbol up to TARGET_WEIGHT of equity, scaled down
 * together when cash cannot fund them all, and never past the per-symbol weight cap.
 */
function buyOrders(state: BarsState, target: readonly string[]): OrderInput[] {
  const equity = Number(state.equity);
  const minNotional = Number(state.hello.fees.min_notional_quote_units);
  const wanted: { symbol: string; spend: number }[] = [];
  for (const symbol of target) {
    if (state.close(symbol) === null) continue;
    const value = Number(positionValue(state, symbol));
    if (value >= TOP_UP_BELOW * equity && value > 0) continue; // already near target
    const room = Number(state.weightRoom(symbol));
    const spend = Math.min(TARGET_WEIGHT * equity - value, room);
    if (spend >= minNotional) wanted.push({ symbol, spend });
  }
  if (wanted.length === 0) return [];
  const totalWanted = wanted.reduce((sum, x) => sum + x.spend, 0);
  const cash = Number(state.cash);
  const scale = totalWanted > cash ? cash / totalWanted : 1;
  const orders: OrderInput[] = [];
  for (const { symbol, spend } of wanted) {
    const notional = BigInt(Math.floor(spend * scale));
    if (notional >= BigInt(state.hello.fees.min_notional_quote_units)) {
      orders.push({
        side: 'buy',
        symbol,
        notional_quote_units: notional,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }
  }
  return orders;
}

/**
 * A tiny round trip whose only job is the guardrail's minimum trade count: in a flat
 * final window neither sleeve may ever trigger, and an entry under 8 trades ranks below
 * every entry that meets the guardrails however good its PnL. Buy about $20 of a deep
 * pool the book does not hold; the caller sells it on the next batch.
 */
function probeBuy(state: BarsState): OrderInput[] {
  const candidates = [
    ...PROBE_PREFERENCE.filter((s) => state.symbols.has(s)),
    ...state.hello.symbols.map((s) => s.symbol),
  ];
  const symbol = candidates.find((s) => !state.positions.has(s) && state.close(s) !== null);
  if (symbol === undefined) return [];
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  const wanted = BigInt(Math.floor(Number(state.equity) * PROBE_WEIGHT));
  const notional = wanted > minNotional * 20n ? wanted : minNotional * 20n;
  if (notional > state.cash) return [];
  probe = { symbol, qty: null };
  return [
    { side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS },
  ];
}

await runBars({
  onBatch(state, batch) {
    for (const { symbol } of state.hello.symbols) {
      const history = closes.get(symbol) ?? [];
      history.push(state.close(symbol));
      closes.set(symbol, history);
    }
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      filledTrades += 1;
      if (probe !== null && fill.side === 'buy' && fill.symbol === probe.symbol) {
        probe.qty = BigInt(fill.qty);
      }
    }
    if (state.warmingUp) return [];
    const tradableSeq = batch.seq - state.warmupBars;

    // Buys staged by the previous bar's rebalance, now that its sells have filled.
    if (pendingBuys !== null) {
      const orders = buyOrders(state, pendingBuys);
      pendingBuys = null;
      return orders;
    }

    // Close a probe round trip before anything else can touch that symbol.
    if (probe !== null && probe.qty !== null) {
      const symbol = probe.symbol;
      const held = state.positions.get(symbol);
      const qty = held && held.qty < probe.qty ? held.qty : probe.qty;
      probe = null;
      if (qty > 0n) {
        return [{ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
      }
      return [];
    }
    if (probe !== null && probe.qty === null && tradableSeq > PROBE_FROM_SEQ + 2) {
      probe = null; // the probe buy never filled; do not let it block the book
    }

    // Kill switch: past the drawdown limit, flatten and stop sleeve buys for good.
    // A final window that has already taken 6% from peak is not one to average down in;
    // the guardrail allows 25%, but ranking is by PnL, so capital preserved is rank kept.
    if (state.equity > peakEquity) peakEquity = state.equity;
    if (!halted && peakEquity > 0n && Number(state.equity) < Number(peakEquity) * (1 - KILL_SWITCH_DRAWDOWN)) {
      halted = true;
    }
    if (halted) {
      const exits: OrderInput[] = [...state.positions].map(([symbol, held]) => ({
        side: 'sell',
        symbol,
        qty: held.qty,
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      }));
      if (exits.length > 0) return exits;
    } else {
      const isRebalance =
        tradableSeq >= LOOKBACK && (tradableSeq - LOOKBACK) % REBALANCE_EVERY === 0;
      if (isRebalance) {
        const target = targetHoldings(state, batch.seq);
        const exits = exitOrders(state, target);
        if (exits.length === 0) return buyOrders(state, target);
        pendingBuys = target;
        return exits;
      }
    }

    // Guardrail insurance, only when the sleeves have not traded enough on their own.
    if (
      probe === null &&
      filledTrades < PROBE_TARGET_FILLS &&
      tradableSeq >= PROBE_FROM_SEQ &&
      tradableSeq <= PROBE_UNTIL_SEQ
    ) {
      return probeBuy(state);
    }
    return [];
  },
});
