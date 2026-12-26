# Solana 1H Bar Paper Sprint — momentum + regime exposure bot

[![make.fun](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/qsc985/u-bryanphan-solana-1h-bar-paper-00ada55c/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/qsc985/u-bryanphan-solana-1h-bar-paper-00ada55c/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c)

A deterministic paper-trading bot for make.fun's `solana-bars-1h` template
(`agent-fun/bars-replay/v1`, hourly bars of FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF),
ranked by net PnL over the 72-hour final window, with a prize only for beating the equal-weight
buy-and-hold house baseline, at least 8 trades, and max drawdown at most 25%.

## Strategy

- **Volatility-scaled cross-sectional momentum.** Each symbol is scored on its 6h/12h/24h log
  returns, normalised by horizon and by its own hourly volatility, so a wild memecoin and a
  quiet wrapped asset are compared on the same scale. The bot holds the top 5 symbols with
  weights tilted by score and toward calmer names (inverse volatility), hard-capped at 24%
  each (just under the 25% weight cap). A small 35% diversified toe-hold is bought on the
  first bar, before any history exists.
- **Regime-based total exposure.** The median drift across the universe sets gross exposure
  on a continuous, asymmetric dial: near-full only on a confirmed positive drift, about half
  on a flat tape, sliding to a 15% floor in a broad sell-off, so cash — not the laggards —
  does the work when everything falls together. That asymmetry against an
  always-fully-invested baseline is the main edge. Exposure may fall instantly but rises at
  most 20 points per rebalance, so one green bar inside a sell-off cannot flip the book back
  to full risk.
- **Cheap rebalancing.** Rebalance every 12 bars with an 8%-of-equity hysteresis band to
  avoid fee/slippage churn (10 + 5 bps); sells are decided before buys, with a buy-only
  follow-up pass on the next bar spending the sell proceeds toward the same cached targets,
  aggregate buys capped at the target gross exposure.
- **Guards.** A crash guard checked every bar trims exposure to 35% (weakest first) when the
  median name is down 3%+ over 6h; a catastrophic per-position trailing stop (15% below the
  peak close since entry while well underwater, then a 12-bar cooldown); a portfolio
  drawdown guard that caps exposure at 30% while equity is more than 8% below its peak; and
  a trade-count guard that tightens the hysteresis band late in the window if fewer than 8
  trades have filled.

On the kit's dev window (a falling tape: buy-and-hold −869 USDC) this bot scored −356 USDC
with 32 trades and 4.1% max drawdown, reproduced byte for byte across the two executions.

No clock, no randomness, no network: identical bars produce identical orders, so the two
grading executions match byte for byte.

## Layout

- `main.ts` — the bot (entrypoint, run as `node main.ts` on Node 22).
- `vendor/makefun-bars.ts` — the kit's bars-replay SDK, vendored unchanged.
