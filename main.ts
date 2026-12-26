// Solana 1H Bar Paper Sprint entry: volatility-scaled cross-sectional momentum with a
// regime-based total-exposure dial, speaking agent-fun/bars-replay/v1 through the vendored SDK.
//
// Idea in one paragraph: the house buy-and-hold baseline is always ~100% invested, equal weight,
// in all seven symbols. To beat it over a 72-hour final window this bot (a) concentrates in the
// strongest few symbols instead of holding the laggards, (b) scales total exposure down when the
// whole complex is falling, so cash does the work in a broad sell-off, and (c) cuts individual
// positions that roll over hard from their peak. Everything is a pure function of the bars seen
// so far: no clock, no randomness, no network, so the two grading executions agree byte for byte.
//
// Mechanics:
//   - Score per symbol: log returns over 6h/12h/24h (shorter when history is short), each
//     normalised by sqrt(horizon) and by the symbol's own hourly volatility. Volatility
//     scaling keeps a wild memecoin and a quiet wrapped asset on the same scale.
//   - Regime: the median drift across the universe sets target gross exposure on a continuous,
//     asymmetric dial: near-full only on a confirmed positive drift, about half on a flat tape,
//     sliding to a 15% floor in a broad sell-off. Exposure may fall instantly but rises at
//     most 20 points per rebalance, so one green bar inside a sell-off cannot flip the book
//     back to full risk.
//   - Portfolio: top 5 symbols by score, weights tilted by score and toward calmer names
//     (inverse volatility), hard-capped just under the 25% per-symbol weight cap
//     (max_weight_bps 2500). A small 35% diversified toe-hold is bought on the first bar,
//     before any history exists. Rebalance every 12 bars with an 8%-of-equity hysteresis
//     band so fee/slippage churn (10 + 5 bps) stays small; sells are decided before buys,
//     and because a sell's proceeds cannot fund a same-reply buy, a buy-only follow-up pass
//     runs on the next bar toward the same cached targets, with aggregate buys capped at
//     the target gross exposure.
//   - Guards: a crash guard checked every bar trims exposure to 35% (weakest first) when the
//     median name is down 3%+ over 6h; a catastrophic trailing stop (close 15% below the peak
//     since entry while well underwater) exits a broken name and cools it down for 12 bars;
//     a portfolio drawdown guard caps exposure at 30% while equity sits more than 8% below
//     its peak, far inside the 25% max-drawdown guardrail; a trade-count guard relaxes the
//     hysteresis band late in the window if fewer than 8 trades have filled.

import { runBars, type BarsState, type OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables -------------------------------------------------------------
const TOP_K = 5; // symbols held at once
const PER_SYMBOL_CAP = 0.24; // just under the 2500 bps weight cap
const REBALANCE_EVERY = 12; // bars between full rebalances (hourly momentum is noisy; churn is not free)
const HYSTERESIS = 0.08; // min |target - current| weight worth trading
const MIN_TRADE_FRAC = 0.004; // min trade size as a fraction of equity ($40 on $10k)
const MAX_SLIPPAGE_BPS = 500; // bound on close->next-open move plus impact
const TRAILING_STOP = 0.15; // catastrophic exit only: close this far below peak since entry...
const STOP_UNDERWATER = 0.93; // ...while position value is below this fraction of cost
const COOLDOWN_BARS = 12; // bars a stopped-out symbol stays unbuyable
const DD_TRIGGER = 0.92; // equity below this fraction of peak caps exposure
const DD_RECOVER = 0.96; // ...until equity recovers above this fraction of peak
const DD_EXPOSURE_CAP = 0.3;
const INITIAL_EXPOSURE = 0.35; // small diversified toe-hold before any history exists
const CRASH_RET6 = -0.03; // median 6h return at/below this is a broad crash in progress
const CRASH_EXPOSURE_CAP = 0.35; // trim gross exposure to this, weakest names first

// ---- state ----------------------------------------------------------------
const closes = new Map<string, number[]>(); // close history per symbol (floats; ratios only)
const peakClose = new Map<string, number>(); // highest close while the symbol is held
const cooldownUntil = new Map<string, number>(); // symbol -> first tradeSeq it may be bought again
let peakEquity = 0; // in quote units, as a float
let ddCapped = false;
let filledTrades = 0;
let sellsLastBar = false;
let suppressBuysUntil = -1; // after a crash trim, no buy follow-up until the next rebalance
let pendingTargets: Target[] | null = null; // targets from the last rebalance, reused by its buy follow-up
let lastTargetExposure = INITIAL_EXPOSURE; // for capping how fast exposure may ramp up

function logRet(hist: number[], bars: number): number | null {
  const n = hist.length;
  if (n < 2) return null;
  const back = Math.min(bars, n - 1);
  const then = hist[n - 1 - back]!;
  const now = hist[n - 1]!;
  if (then <= 0 || now <= 0) return null;
  return Math.log(now / then);
}

function hourlyVol(hist: number[], window = 24): number {
  const n = hist.length;
  const rets: number[] = [];
  for (let i = Math.max(1, n - window); i < n; i++) {
    if (hist[i - 1]! > 0 && hist[i]! > 0) rets.push(Math.log(hist[i]! / hist[i - 1]!));
  }
  if (rets.length < 3) return 0.01; // neutral prior before enough bars
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rets.length;
  return Math.max(Math.sqrt(variance), 0.0015); // floor so a dead-quiet symbol cannot dominate
}

/** Volatility-scaled momentum score; roughly "sigmas of drift per hour". */
function score(hist: number[]): number {
  const vol = hourlyVol(hist);
  let weighted = 0;
  let weightSum = 0;
  for (const [bars, w] of [[6, 0.3], [12, 0.4], [24, 0.3]] as const) {
    const r = logRet(hist, bars);
    if (r === null) continue;
    const used = Math.min(bars, hist.length - 1);
    weighted += (w * r) / Math.sqrt(used);
    weightSum += w;
  }
  if (weightSum === 0) return 0;
  return weighted / weightSum / vol;
}

function median(xs: number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * Target gross exposure from the market-wide drift. The dial is deliberately asymmetric:
 * it de-risks fast when the complex falls together (cash is what beats an always-invested
 * baseline in a sell-off) and re-risks as soon as the median name turns up again, so a
 * V-shaped final window is not missed sitting in cash.
 */
function regimeExposure(marketRet6: number, marketRet12: number): number {
  // Continuous dial, not steps: a stepped dial flips the whole book on one noisy bar and
  // sells the low / buys the high. It is asymmetric around zero: full exposure must be
  // earned by a confirmed positive drift, while a flat-to-falling tape holds only about
  // half, sliding to the 15% floor as the median drift reaches -7%. The baseline is
  // always ~100% invested; matching it in a down tape is how entries lose to it.
  const drift = 0.4 * marketRet6 + 0.6 * marketRet12;
  if (drift > 0) return Math.min(0.97, 0.8 + 8 * drift);
  return Math.max(0.15, 0.55 + 6 * drift);
}

interface Target {
  symbol: string;
  weight: number; // fraction of equity
}

function computeTargets(state: BarsState, tradeSeq: number): Target[] {
  const symbols = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
  if (symbols.length === 0) return [];

  // No history yet: a diversified toe-hold across the whole universe, trimmed by the regime
  // dial at the first real rebalance once a few bars exist.
  const maxHist = Math.max(...symbols.map((s) => closes.get(s)?.length ?? 0));
  if (maxHist < 3) {
    const w = Math.min(INITIAL_EXPOSURE / symbols.length, PER_SYMBOL_CAP);
    return symbols.map((symbol) => ({ symbol, weight: w }));
  }

  const marketRet6 = median(symbols.map((s) => logRet(closes.get(s)!, 6) ?? 0));
  const marketRet12 = median(symbols.map((s) => logRet(closes.get(s)!, 12) ?? 0));
  let exposure = regimeExposure(marketRet6, marketRet12);
  if (ddCapped) exposure = Math.min(exposure, DD_EXPOSURE_CAP);
  if (tradeSeq <= suppressBuysUntil) exposure = Math.min(exposure, CRASH_EXPOSURE_CAP);
  // Ramp limit: exposure may fall as fast as the dial says, but it may only rise 20 points
  // per rebalance. One green bar inside a sell-off must not flip the book back to full risk.
  exposure = Math.min(exposure, lastTargetExposure + 0.2);

  const scored = symbols
    .map((symbol) => ({ symbol, s: score(closes.get(symbol)!) }))
    .sort((a, b) => b.s - a.s || (a.symbol < b.symbol ? -1 : 1));
  const picked = scored
    .filter((x) => (cooldownUntil.get(x.symbol) ?? -1) <= tradeSeq)
    .slice(0, TOP_K);
  if (picked.length === 0) return [];

  // If even the strongest name has negative momentum, trim exposure again: there is no
  // leader to hide in, only relative losers.
  if (picked[0]!.s < 0) exposure *= 0.7;

  // Weights tilt with score and toward calmer names (inverse volatility): in a sell-off the
  // low-beta names bleed least, and in a rally they still participate. A negative-score name
  // gets a much smaller slice.
  const raw = picked.map(
    (x) =>
      (Math.exp(Math.max(-1, Math.min(1, x.s))) / hourlyVol(closes.get(x.symbol)!)) *
      (x.s < 0 ? 0.35 : 1),
  );
  const rawSum = raw.reduce((a, b) => a + b, 0);
  const targets = picked.map((x, i) => ({
    symbol: x.symbol,
    weight: Math.min((exposure * raw[i]!) / rawSum, PER_SYMBOL_CAP),
  }));
  // If the per-symbol cap clipped the leaders, hand the leftover to the rest, still capped.
  let leftover = exposure - targets.reduce((a, t) => a + t.weight, 0);
  for (const t of targets) {
    if (leftover <= 0) break;
    const add = Math.min(PER_SYMBOL_CAP - t.weight, leftover);
    t.weight += add;
    leftover -= add;
  }
  lastTargetExposure = targets.reduce((a, t) => a + t.weight, 0);
  return targets;
}

await runBars({
  onBatch(state, batch) {
    // Fold this batch's bars into the close histories (carry the last close over a gap).
    const barBySymbol = new Map(batch.bars.map((b) => [b.symbol, b]));
    for (const { symbol } of state.hello.symbols) {
      const hist = closes.get(symbol) ?? [];
      const bar = barBySymbol.get(symbol);
      if (bar !== undefined) hist.push(Number(BigInt(bar.c)));
      else if (hist.length > 0) hist.push(hist[hist.length - 1]!);
      closes.set(symbol, hist);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;

    if (state.warmingUp) return [];
    const tradeSeq = state.seq - state.warmupBars;
    const equity = Number(state.equity);
    if (equity <= 0) return [];
    peakEquity = Math.max(peakEquity, equity);
    if (!ddCapped && equity < DD_TRIGGER * peakEquity) ddCapped = true;
    else if (ddCapped && equity > DD_RECOVER * peakEquity) ddCapped = false;

    const posValue = (symbol: string): number => {
      const pos = state.positions.get(symbol);
      return pos === undefined ? 0 : Number(state.value(symbol, pos.qty));
    };

    // Track each held symbol's peak close for the trailing stop; forget flat symbols.
    for (const { symbol } of state.hello.symbols) {
      const hist = closes.get(symbol)!;
      if (state.positions.has(symbol) && hist.length > 0) {
        peakClose.set(symbol, Math.max(peakClose.get(symbol) ?? 0, hist[hist.length - 1]!));
      } else {
        peakClose.delete(symbol);
      }
    }

    const orders: OrderInput[] = [];
    const stoppedOut = new Set<string>();

    // Trailing stop runs every bar, ahead of any scheduled rebalance.
    for (const [symbol, pos] of state.positions) {
      const hist = closes.get(symbol)!;
      const peak = peakClose.get(symbol);
      if (peak === undefined || hist.length === 0) continue;
      const last = hist[hist.length - 1]!;
      if (last < (1 - TRAILING_STOP) * peak && posValue(symbol) < STOP_UNDERWATER * Number(pos.cost)) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        stoppedOut.add(symbol);
        cooldownUntil.set(symbol, tradeSeq + COOLDOWN_BARS);
      }
    }

    // Crash guard, checked every bar: rebalances are 12 bars apart, and a broad sell-off
    // does most of its damage inside one such gap. If the median name is down 3%+ over
    // 6h and we are carrying more than the crash cap, trim weakest-first down to the cap.
    // Once trimmed, exposure sits at the cap so this does not re-fire bar after bar;
    // the next scheduled rebalance re-risks if the regime dial has recovered.
    const priced = state.hello.symbols.map((s) => s.symbol).filter((s) => state.close(s) !== null);
    const medianRet6 = priced.length > 0 ? median(priced.map((s) => logRet(closes.get(s)!, 6) ?? 0)) : 0;
    const heldNow = [...state.positions.keys()].reduce((a, s) => a + posValue(s), 0);
    if (medianRet6 <= CRASH_RET6 && heldNow > CRASH_EXPOSURE_CAP * equity && orders.length === 0) {
      let excess = heldNow - CRASH_EXPOSURE_CAP * equity;
      const weakestFirst = [...state.positions.entries()].sort(
        (a, b) => score(closes.get(a[0])!) - score(closes.get(b[0])!),
      );
      for (const [symbol, pos] of weakestFirst) {
        if (excess <= 0) break;
        const value = posValue(symbol);
        if (value <= 0) continue;
        const sellValue = Math.min(value, excess);
        const qty =
          sellValue >= value
            ? pos.qty
            : (pos.qty * BigInt(Math.floor((sellValue / value) * 1_000_000))) / 1_000_000n;
        if (qty <= 0n) continue;
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        excess -= sellValue;
      }
      if (orders.length > 0) {
        sellsLastBar = false;
        suppressBuysUntil = tradeSeq + REBALANCE_EVERY;
        return orders.slice(0, state.hello.caps.max_orders_per_bar);
      }
    }

    const isRebalance = tradeSeq % REBALANCE_EVERY === 0;
    const isBuyFollowUp = sellsLastBar && !isRebalance && tradeSeq > suppressBuysUntil;
    sellsLastBar = orders.length > 0;
    if (!isRebalance && !isBuyFollowUp) return orders;

    // Trade-count guard: late in the window with too few fills, trade on a tighter band so
    // the >= 8 trades guardrail is met by ordinary rebalancing rather than churn for its own sake.
    // The first entry is exempt from the band (each toe-hold slice is smaller than it);
    // late in the window with too few fills the band tightens so ordinary rebalancing
    // reaches the >= 8 trades guardrail.
    const band = tradeSeq === 0 ? 0 : tradeSeq >= 40 && filledTrades < 8 ? 0.008 : HYSTERESIS;

    // A buy follow-up spends the previous rebalance's sell proceeds toward that same
    // rebalance's targets; recomputing targets one bar later lets a single noisy bar
    // flip the regime dial and overshoot exposure.
    const targets =
      isBuyFollowUp && pendingTargets !== null ? pendingTargets : computeTargets(state, tradeSeq);
    if (!isBuyFollowUp) pendingTargets = targets;
    const targetWeight = new Map(targets.map((t) => [t.symbol, t.weight]));

    // Sells first: anything held above its target (or not targeted at all) is trimmed.
    // On a buy-follow-up bar only buys are decided, spending yesterday's sell proceeds.
    if (!isBuyFollowUp) {
      for (const [symbol, pos] of state.positions) {
        if (stoppedOut.has(symbol)) continue;
        const current = posValue(symbol) / equity;
        const target = targetWeight.get(symbol) ?? 0;
        const excess = current - target;
        if (excess <= band && target > 0) continue;
        if (excess * equity < MIN_TRADE_FRAC * equity) continue;
        // Sell the whole position when it drops out of the target set; otherwise the excess.
        const frac = target === 0 ? 1 : Math.min(1, excess / current);
        const qty = frac >= 1 ? pos.qty : (pos.qty * BigInt(Math.floor(frac * 1_000_000))) / 1_000_000n;
        if (qty <= 0n) continue;
        orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    // Buys: only with cash already in hand (same-reply sell proceeds do not fund buys), and
    // never past the target gross exposure in aggregate. Without that budget cap a buy-only
    // follow-up bar tops every underweight name up to target while overweight names (kept
    // inside the hysteresis band) stay put, and total exposure overshoots the regime dial.
    const targetExposure = targets.reduce((a, t) => a + t.weight, 0);
    const heldValue = [...state.positions.keys()].reduce((a, s) => a + posValue(s), 0);
    const plannedSellValue = orders
      .filter((o) => o.side === 'sell')
      .reduce((a, o) => a + Number(state.value(o.symbol, BigInt(o.qty as bigint))), 0);
    const buyBudget = Math.max(0, targetExposure * equity - heldValue + plannedSellValue);
    let cashLeft = Math.min(Number(state.cash) * 0.995, buyBudget);
    const buys = targets
      .map((t) => ({ symbol: t.symbol, deficit: t.weight - posValue(t.symbol) / equity }))
      .filter((b) => b.deficit > band && !stoppedOut.has(b.symbol))
      .sort((a, b) => b.deficit - a.deficit || (a.symbol < b.symbol ? -1 : 1));
    for (const buy of buys) {
      const room = Number(state.weightRoom(buy.symbol)) * 0.98;
      const spend = Math.min(buy.deficit * equity, cashLeft, room);
      if (spend < MIN_TRADE_FRAC * equity) continue;
      const notional = BigInt(Math.floor(spend));
      if (notional < BigInt(state.hello.fees.min_notional_quote_units)) continue;
      orders.push({ side: 'buy', symbol: buy.symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= spend;
    }

    sellsLastBar = orders.some((o) => o.side === 'sell');
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
