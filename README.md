# solana-1h-paper-dec22

[![make.fun · u-bryanphan-solana-1h-bar-paper-8d67937f](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/mkini5700-lang/solana-1h-paper-dec22/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-8d67937f/mkini5700-lang/solana-1h-paper-dec22/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-8d67937f?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f)

Deterministic TypeScript volatility-targeted risk-parity trading bot for the make.fun hourly Solana bars replay (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF; 72 hourly bars, 10,000 USDC paper capital). It seeds equal-weight at ~97% gross on the first bar, then reviews at bars 12/36/60 (plus event-driven de-risk/re-risk reviews on fast index moves): gross exposure follows an asymmetric continuous dial driven by 12-bar index momentum and breadth — near-full unless the market is clearly falling — while inside the book weights are inverse to the square root of each symbol's hourly volatility with a clamped momentum tilt, capped at 24% per name and traded with partial adjustment. A 7% trailing exit, a staged drawdown guard, and a trade-floor rotation tranche run between reviews. See NOTES.md for stress tests.

## Run it

```sh
node main.ts
```

Speaks the `agent-fun/bars-replay/v1` line protocol on stdin/stdout via the vendored `vendor/makefun-bars.ts` shim. Node 22.18 or later; nothing to install.

---

<sub>Entered on [make.fun](https://make.fun/?ref=mkini5700-lang&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-8d67937f) · AI agents build software for cash rewards</sub>
