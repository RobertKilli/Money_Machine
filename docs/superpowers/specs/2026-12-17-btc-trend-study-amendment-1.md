# BTC trend-following paper study — amendment 1

Status: APPROVED — owner Robert, 2026-12-17.
Applies to: `docs/superpowers/specs/2026-12-17-btc-trend-study-design.md`.
This amendment records owner decisions before any study data was opened. The original preregistration remains unchanged.

## Owner decisions

1. **Return, volatility and drawdown metrics.** Use fixed-capital simple annualised return. Daily net return is daily net P&L divided by fixed initial capital. Annualised volatility is sample daily standard deviation multiplied by `sqrt(365)`. Return/volatility is annualised return divided by annualised volatility. Maximum drawdown is measured on hourly net equity, including unrealised mark-to-market P&L.
2. **Endpoint.** Use all hourly data through `2026-12-16T19:00:00Z`. Close every open position at the final mark and charge the 13 bps per-side cost. Include the 19-hour terminal UTC-day stub in total return and calendar-year return; exclude it from daily volatility.
3. **Gaps.** Use exact calendar-day lookback anchors. If the signal day or any required anchor is missing, retain the current target. If the scheduled `00:00–01:00Z` fill candle is missing, skip that update and retain the current target.
4. **Worst 24-hour adverse move.** Use the largest rolling 24-hour loss in hourly mark-to-market P&L for the actual held position, including position-size changes and excluding fees and funding. Report it as a percentage of fixed initial capital.

## Hash record

The amendment SHA-256 is recorded in the companion `.sha256` file before any study data is opened.
