# BTC trend-following paper study — amendment 2

Status: APPROVED — owner Robert, 2026-12-17.
Applies to: `docs/superpowers/specs/2026-12-17-btc-trend-study-design.md` and Amendment 1.
This amendment records owner decisions before any study data was opened. The original preregistration and Amendment 1 remain unchanged.

## Owner decisions

1. **Exposure sizing.** Size one fixed BTC quantity at the first fill so its initial notional equals fixed initial capital. T1 and T2 targets are fractions of this fixed quantity; do not rebalance for price changes while the target is unchanged. Benchmark B uses the same fixed BTC quantity. Also report the maximum and mean effective exposure (`absolute position notional / fixed initial capital`) for T1, T2 and B. These exposure summaries are informational and are not part of the decision rule.
2. **Opening day volatility.** Exclude the partial opening UTC day from the daily volatility sample, as with the partial terminal day. Keep the opening-day P&L in total return, calendar-year return and drawdown.

## Hash record

The amendment SHA-256 is recorded in the companion `.sha256` file before any study data is opened.
