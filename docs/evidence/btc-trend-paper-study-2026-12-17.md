# BTC trend-following paper study — offline results

**Status:** completed from the approved SEC 8-K cached Kraken responses; offline only.  
**No new acquisition:** zero network requests. PAPER_ONLY remains on.

## Preregistration and coverage

- Approved preregistration SHA-256: `1ad816f1f0720da713517569a50f85404e7076bd4fe92502e4fe4fae6d99e2dd`
- Amendment 1 SHA-256: `62fcd28b218eb7bcbcb600bb79c211b3c9bf5d4c7f1d2c65472c89803b8be706`
- Amendment 2 SHA-256: `7f2401e3076ae09e0f344fd40034dd6705fa6bab9d927b1548c5e22eb6e67e0d`
- Reused SEC request plan file SHA-256: `aa9aa40ec8fc481369ba6902b54633a38848bcd88b49824b78bd7ea96bcd078c`
- Cached coverage: 25,939 hourly marks from 2024-01-01T00:00:00.000Z to 2026-12-16T19:00:00.000Z exclusive; 1,080 complete UTC daily bars; no hourly mark gaps.
- Historical funding parser output: 8,918 events; missing hourly slots use the existing directional-cost/v2 fallback (13 ppm per hour) and are counted separately.
- Effective position unit: one fixed BTC, with fixed initial capital equal to its USD mark notional at the first T1 fill. No price-driven rebalancing occurs while the target is unchanged. The same quantity is used by B.
- The partial opening and terminal UTC days are excluded from daily volatility. Their P&L remains in total and calendar-year returns and hourly drawdown.
- Daily close: the 23:00 UTC candle close, available at 00:00. Signals use only that available daily close and exact calendar-day anchors. Changes fill at the close of the 00:00–01:00 UTC candle.
- Costs: 13 bps per side from directional-cost/v2, charged on the absolute position-size change, including the final close.
- Annual return uses fixed-capital simple annualisation over exact elapsed hours on a 365-day year. Annual volatility is sample SD of full UTC daily returns times √365. Return/vol is their quotient.
- Exposure information summaries are sampled hourly using the position held during each hourly interval at that interval's closing mark; mean exposure is the arithmetic mean over study-hour intervals.

## Registered results

| Measure | T1 | T2 | B |
| --- | ---: | ---: | ---: |
| Net return on fixed capital | 27.00% | 6.91% | -60.01% |
| Simple annualised return | 10.27% | 2.63% | -22.82% |
| Annualised daily volatility | 48.43% | 32.62% | 61.80% |
| Annualised return / volatility | 0.212 | 0.081 | -0.369 |
| Maximum drawdown | 76.75% | 45.44% | 149.00% |
| Worst rolling 24-hour adverse mark P&L | 15.24% | 15.24% | 18.64% |
| Position changes (including entry and final close) | 181 | 123 | 2 |
| Total directional-cost/v2 costs | 22.61% | 12.15% | 0.22% |
| Observed funding paid | 2.26% | 1.42% | 6.20% |
| Observed funding received | 2.62% | 0.24% | 1.60% |
| Fallback funding paid | 18.51% | 12.04% | 27.21% |
| Fallback funding received | 0.00% | 0.00% | 0.00% |
| Fallback hourly funding slots | 14124 | 8042 | 14124 |
| Maximum effective exposure (information only) | 209.52% | 209.52% | 209.52% |
| Mean effective exposure (information only) | 91.89% | 49.02% | 137.95% |
| Full daily volatility samples | 958 | 958 | 958 |
| Trend candidate | YES | NO | NO |
| 2024 net return | 1.53% | 25.88% | 46.14% |
| 2025 net return | -22.54% | -15.24% | -28.52% |
| 2026 net return | 48.01% | -3.73% | -77.62% |

## Single-lookback robustness runs (information only)

| T1 single lookback | Net return | Annualised return | Position changes |
| --- | ---: | ---: | ---: |
| T1-20 | 35.24% | 13.40% | 108 |
| T1-60 | 51.83% | 19.71% | 60 |
| T1-120 | -35.42% | -13.47% | 37 |

## Decision rule

- T1 candidate: **YES**.
- T2 candidate: **NO**.
- Each candidate requires annualised return above 4%, a higher annual return/volatility ratio than B, lower maximum drawdown than B, positive net returns in at least two of 2024/2025/2026, and at least two positive T1 single-lookback net returns.

## Limitations

The preregistered caveats remain: one asset, less than three years after warm-up, Kraken mark prices as fill proxies, and fallback funding before observed history or in missing slots. No forward shadow phase was started. These results are a research replay, not real or paper-trading performance, a forecast, or investment advice.

Raw hourly marks and funding series were not copied to the repository. The evidence summary contains only aggregate metrics, coverage counts, and SHA-256 digests of the cached response envelopes used.
