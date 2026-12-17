# Funding-carry paper study — amendment 1

**Status:** APPROVED — Robert, 2026-12-17  
**Amends:** [Funding-carry paper study pre-registration](2026-12-17-funding-carry-paper-study-design.md)  
**Original pre-registration SHA-256:** `6da3e84c5dcb30e7c990b35c831781bbd414794b04949898aa13d9a0e70688e9`  
**Approved spot request plan SHA-256:** `e25cf8c950d83bc4b48aaec7daf3fc362d0ec09fab571558a9cb0468f5d38635`  
**Amendment SHA-256:** recorded in the adjacent `.sha256` file before any study response or cache was opened.

This amendment fixes the remaining signal, rebalance and liquidation rules. It does not authorize this agent to fetch data. Robert will run the approved acquisition command manually. `PAPER_ONLY` remains enabled; this is research accounting only.

## S1 funding coverage rule

S1 starts flat. At each hourly decision, use funding events already published by that decision time within the trailing 168-hour window. Compute the arithmetic mean of the observed hourly relative funding rates only when at least 160 distinct hourly slots in that window have observed rates. Do not fill missing slots with zero and do not use the directional-cost fallback. With fewer than 160 observed slots, keep the prior position state unchanged. When coverage qualifies, enter from flat only when the annualised mean is strictly above 10%; while holding, exit only when it is strictly below 0%. Values on either threshold retain the prior state. The hourly annualisation factor is 8,760.

## Rebalance and liquidation

Use BTC quantity scale 4 and USD price scale 2. When the short perp margin equity is below 25% of current perp notional at an hourly close, reduce the long spot quantity and short perp quantity by the same positive, increment-aligned BTC amount. Credit spot sale proceeds to perp margin. Continue reducing by the same BTC amount on each leg until perp margin equity is at least 50% of remaining perp notional. Charge spot taker cost and `directional-cost/v2` per-side cost on each leg’s traded notional at every reduction. Do not withdraw excess margin. If there is insufficient spot quantity or the position cannot be brought to the target before quantity reaches zero, flag the strategy as failed to rebalance.

The liquidation failure flag is set if, at any hourly close before a rebalance, short perp margin equity is below 10% of current perp notional. This is Robert’s conservative study assumption, not an asserted Kraken maintenance-margin schedule. It is checked before the 25% rebalance rule.

## Return and reporting conventions

S0 enters at the first registered hour. S1’s account starts flat and holds cash at zero return while flat. Both strategies use one BTC-equivalent unit at entry and a fixed capital denominator of 1.5 times the first study-hour spot notional. Funding, hedged mark-to-market P&L, explicit costs, rebalances, monthly net P&L, drawdown and failure flags are reported in exact integer arithmetic. Annualised return is the simple annualised return on that fixed capital denominator, using 8,760 hours per year and the elapsed study hours. No simulated results are forecasts or actual trading performance.

## Existing boundaries

- Reuse the already-cached SEC 8-K study funding and hourly mark responses only after this amendment hash has been recorded.
- New spot acquisition is limited to the exact approved plan above: 373 unique public requests, 100 retries, 473 total attempts, 1 request/second, resumable response cache outside git, and no committed raw series.
- Do not modify directional signal v1/v2, directional scoring, trading, workers or `PAPER_ONLY` configuration.
