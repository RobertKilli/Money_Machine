# Funding Carry Paper Study — Offline Results

**Run date:** 2026-12-17

**Mode:** offline cache only; zero network requests

**Status:** completed from cached public Kraken responses

**Scope:** research only; PAPER_ONLY remains on. This is not investment advice, a forecast, or live/paper trading performance.

## Registered inputs and coverage

- Registration SHA-256: `6da3e84c5dcb30e7c990b35c831781bbd414794b04949898aa13d9a0e70688e9`
- Amendment 1 SHA-256: `35eecc3ed4fc5f8369d7f7b08391da7db9be835b766c0c4e6048b508804d402e`
- Approved spot request plan SHA-256: `e25cf8c950d83bc4b48aaec7daf3fc362d0ec09fab571558a9cb0468f5d38635` (373 unique requests; cached response set only)
- SEC study request plan SHA-256: `aa9aa40ec8fc481369ba6902b54633a38848bcd88b49824b78bd7ea96bcd078c`
- Common hourly window: 2025-12-10T09:00:00.000Z through 2026-12-16T19:00:00.000Z exclusive (8914 settled hourly candles).
- Spot cache: 8929 unique hourly candles, 2025-12-10T09:00:00.000Z through 2026-12-17T10:00:00.000Z exclusive.
- SEC cache: 25939 hourly mark candles, 2024-01-01T00:00:00.000Z through 2026-12-16T19:00:00.000Z exclusive; funding parser returned 8919 historical events, of which 8910 fall in the common window.
- The approved spot plan extends beyond the available SEC hourly mark cache. Analysis ends at the SEC mark cache boundary; no extrapolation or new acquisition was performed.
- Accounting version: `funding-carry-accounting/v1`; S1 signal version: `funding-carry-signal/v1`.
- Cash hurdle: 4.00% annualized. Spot per-side cost: 80 bps (max of the registered 40 bps floor and the lowest-tier public spot taker fee recorded at preregistration). Perpetual per-side cost uses directional-cost/v2.
- Rebalance: trigger below 25% margin/notional; reduce both legs equally until 50%; liquidation flag below 10%. Excess margin is retained.

## Results

### S0

| Measure | Result |
| --- | ---: |
| Net P&L (USD cents) | 141680 |
| Funding P&L (USD cents) | 272798 |
| Basis P&L (USD cents) | -4367 |
| Trading costs (USD cents) | 126751 |
| Annualized return on initial capital | 0.99% |
| Negative months | 6 |
| Entries / exits / rebalances | 1 / 1 / 0 |
| Maximum drawdown (USD cents) | 88359 |
| Worst 24-hour adverse mark move | 12.54% |
| Liquidation flag | false |
| Rebalance failure | false |
| Cash hurdle candidate | false |

| Month | Net P&L (USD cents) |
| --- | ---: |
| 2025-12 | -60382 |
| 2026-01 | 62897 |
| 2026-02 | -6670 |
| 2026-03 | -7445 |
| 2026-04 | -19244 |
| 2026-05 | -298 |
| 2026-06 | 2316 |
| 2026-07 | 27258 |
| 2026-08 | 31125 |
| 2026-09 | 35539 |
| 2026-10 | 69148 |
| 2026-11 | 43047 |
| 2026-12 | -36005 |

### S1

| Measure | Result |
| --- | ---: |
| Net P&L (USD cents) | -36719 |
| Funding P&L (USD cents) | 217584 |
| Basis P&L (USD cents) | 3219 |
| Trading costs (USD cents) | 257522 |
| Annualized return on initial capital | -0.26% |
| Negative months | 4 |
| Entries / exits / rebalances | 2 / 2 / 0 |
| Maximum drawdown (USD cents) | 157310 |
| Worst 24-hour adverse mark move | 12.54% |
| Liquidation flag | false |
| Rebalance failure | false |
| Cash hurdle candidate | false |

| Month | Net P&L (USD cents) |
| --- | ---: |
| 2025-12 | 0 |
| 2026-01 | -24643 |
| 2026-02 | -60345 |
| 2026-03 | 0 |
| 2026-04 | 0 |
| 2026-05 | 0 |
| 2026-06 | 0 |
| 2026-07 | 0 |
| 2026-08 | -61360 |
| 2026-09 | 35539 |
| 2026-10 | 69148 |
| 2026-11 | 43047 |
| 2026-12 | -38105 |

## Evidence and limitations

The paired response-hash inventory and aggregate coverage details are in [the evidence summary](funding-carry-paper-study-data-2026-12-17.json). Raw response bodies and raw hourly/funding series were not copied into this repository or included in the report. Funding observations below the preregistered 160-of-168 threshold cause S1 to retain its prior state; it begins flat until its first complete window. Results depend on the registered fixed-size unit position and deterministic cost/rounding rules.
