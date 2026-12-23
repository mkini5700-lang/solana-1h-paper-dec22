# Notes — solana-1h-paper-dec22

Competition: `u-bryanphan-solana-1h-bar-paper-8d67937f` (Solana 1H Bar Paper
Sprint, Dec 22; free entry, top 10 paid, $2.00 USDC pot, closes
2026-12-25T00:00Z). Template `solana-bars-1h`, `bars-forward-72h`, ranked by
`net_pnl`. Final window: the 3 whole UTC days from the deadline
(2026-12-25 → 28) = 72 hourly bars, no warm-up, capital 10,000 USDC,
7 symbols (FARTCOIN, JITOSOL, POPCAT, RAY, SOL, WETH, WIF), 25% max weight
per name, 10 bps fee + 5 bps slippage + constant-product pool impact, 1-bar
latency (decide on bar k, fill at bar k+1 open), long only. Guardrails
(template, as documented for the Dec 21 sibling): at least 8 trades, max
drawdown at most 25%, `min_distinct_symbols` 0; a paid place additionally
requires net PnL strictly above the house buy-and-hold baseline (equal
weight, fully invested from the first fill).

## Strategy (volatility-targeted risk parity + exposure dial)

Deliberately a different family from the Dec 21 trend/Donchian-breakout
entry: no breakout signals, no per-symbol trend sleeves. Exposure is a
continuous dial and the book is shaped by risk.

- **Seed**: equal weight, ~97% gross, first tradable batch (7 buys). The
  baseline is invested from its first fill, so waiting in cash starts with
  a hole; the dial reshapes a live book instead.
- **Reviews at bars 12/36/60**, plus event-driven reviews (≤1 per 10 bars,
  from bar 8): index 6-bar momentum < −2.5% while gross > 60% → de-risk
  now; > +1.5% while gross < 55% → re-risk into a V-recovery.
- **Gross dial**: asymmetric continuous function of 12-bar equal-weight
  index momentum and breadth (share of symbols above their 12-bar mean).
  Near zero momentum gross ≈ 88–92%; confirmed rise → ~97%; clearly
  negative momentum → down toward ~35–45%. Asymmetry is deliberate:
  under-investment is taxed every bar by the baseline, de-risking only
  pays in a real fall.
- **Inside the book**: raw weight ∝ exp(10 × 12-bar momentum, clamped) /
  sqrt(12-bar hourly volatility, clamped) — a momentum tilt inside a
  risk-parity book, capped at 24% per name with capped excess
  redistributed. Only 70% of the way to target is traded (partial
  adjustment), with a 3.5%-of-equity deadband, to damp churn.
- **Trailing exit** between reviews: close 7% under peak close since entry
  → sell in full. Crash insurance only.
- **Drawdown guard**, staged, each once: equity −12% from peak sells 55% of
  every position except WETH; −18% sells the rest of those.
- **Trade floor**: at bars 24/42/58, if fewer than 12 fills have landed,
  trim the weakest held name by a third and top the strongest toward 24%
  next batch.
- **Execution**: sells first, buys deferred a batch (sell proceeds never
  fund same-reply buys), bounded retry after a rejected fill,
  `max_slippage_bps` 300, pro-rata buy scaling fixed before spending.
  Deterministic: no clock, randomness, or environment reads.

## Stress-test method

No local dev bars dataset was used for this build (no kit data was opened);
instead the actual `main.ts` was replayed end-to-end over the
`agent-fun/bars-replay/v1` stdin/stdout protocol against a synthetic
multi-regime simulator implementing the documented market model (next-open
fills, 10 bps fee, 5 bps slippage, pool impact `M = 1 + a/D` with
D = 2.5M USDC, 25% weight cap, max-slippage rejection, end-of-window
flattening at the last close). Seven symbols with betas 0.8–1.6 and
idiosyncratic hourly vol 0.2–1.2% around a common market factor; 40 seeded
72-bar paths per regime, 320 paths total. Baselines on the same paths:
equal-weight buy-and-hold (the house baseline shape), SOL-only hold, and
cash (0 by construction). Synthetic regimes are deliberately stronger than
a typical 3-day window (e.g. trend_up is +0.25%/h drift ≈ +20% over the
window), so absolute PnL levels are not forecasts — only the bot-vs-baseline
shape and guardrail margins carry over.

A first version (symmetric linear dial 25–97% gross, full inverse-vol
weights, reviews every 18 bars, 2% deadband, no partial adjustment, no
event reviews) was stress-tested the same way and rewritten: it churned
26–39 trades per window, sat too under-invested in flat/rising regimes, and
starved the high-beta memes that drive the baseline. The shipped version is
the rewrite described above.

## Results (median USDC PnL on 10,000, 40 paths per regime)

| Regime | Bot | Buy-and-hold | SOL hold | Margin vs B&H | Beat B&H | Trades med/min | Worst max DD |
|---|---|---|---|---|---|---|---|
| Trend up | +2,262 | +2,554 | +1,958 | −200 | 2/40 | 16 / 12 | 5.3% |
| Trend down | −744 | −1,908 | −1,619 | +1,113 | 40/40 | 30 / 21 | 12.5% |
| Chop | −127 | +30 | −106 | −168 | 4/40 | 27 / 16 | 9.1% |
| Crash mid-window | −265 | −1,003 | −1,097 | +936 | 39/40 | 32 / 25 | 15.9% |
| Pump then fade | +313 | +267 | +141 | −109 | 19/40 | 32 / 20 | 13.0% |
| V-recovery | +698 | +1,074 | +778 | −296 | 7/40 | 32 / 22 | 9.6% |
| Flat | −64 | −44 | −54 | −46 | 14/40 | 22 / 14 | 6.8% |
| Volatile up | +1,099 | +1,654 | +1,041 | −617 | 1/40 | 29 / 13 | 9.9% |

Overall beat-buy-and-hold rate: 126/320 = 0.39 across equally weighted
regimes. Edge cases: dead-flat identical prices → PnL −45 (fees), 15
trades, max DD 0.3%; straight −0.8%/h crash → bot −753 vs buy-and-hold
−4,368, 21 trades, max DD 7.5%. Determinism: two protocol replays of the
same path produced identical PnL/trades/drawdown.

## Guardrail margins

Across all 320 synthetic paths plus both edge cases: minimum trades 12
(guardrail ≥ 8, +50% margin; dead-flat path still made 15), worst max
drawdown 15.9% (guardrail ≤ 25%), distinct symbols 7 in every path
(guardrail ≥ 0), gross exposure targeted 32–97% with a 24% per-name cap
under the 25% harness cap. No crashes, no protocol errors.

## Caveats (honest read)

This bot's edge is distribution shape, not the median: it wins big against
buy-and-hold in falling/crashing windows (median margin +936 to +1,113)
and roughly matches in pump-fade/flat windows, but it trails — sometimes
badly — in strong or volatile rallies (beat rate 1–2/40 in trend_up and
volatile_up), because the dial and risk-parity weights cannot outrun a
fully invested equal-weight book full of high-beta memes, and rotation
costs are real. In chop it also trails (4/40): the tilt buys strength that
mean-reverts. Synthetic regimes exaggerate drift, assume Gaussian returns
with fixed betas/vols and a single pool depth, and say nothing about the
actual Dec 25–28 window; no dev-window backtest was run for this build, so
parameters are plateau choices from the synthetic sweep, not fitted optima.
Realistic claim: comfortable guardrail compliance and a fat right tail if
the final window falls or whipsaws; in a strong straight-line rally it will
very likely finish below the baseline and not qualify. Not a claim of
winning — top-10 paid out of a large field remains mostly luck.
