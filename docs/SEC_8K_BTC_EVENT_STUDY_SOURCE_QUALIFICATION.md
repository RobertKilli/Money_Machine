# SEC 8-K BTC purchase study — market history source qualification proposal

**Status:** the owner-run one-time qualification probe completed on 2026-12-16. SEC acquisition is separately approved only for narrow filing metadata. Kraken bulk acquisition remains blocked pending separate Phase B approval. Candidate: Kraken Derivatives public BTC-USD perpetual market data. This proposal is for a historical offline event study only.

## Required series

| Series | Candidate and granularity | Known depth and gaps |
|---|---|---|
| Mark price | Kraken Derivatives Charts API: `GET /api/charts/v1/mark/{symbol}/{resolution}`; probe used `PF_XBTUSD`, 1h and 1m, bounded `from`, `to`, `count`. | Probe returned candles at 2024-01-01 for both resolutions and empty windows at 2020-01-01 and 2022-01-01. Exact start between 2022 and 2024 is unknown. The 1h/1m alignment confirmed `time` is interval open. Probe data does not establish overall gap/correction rates, full pagination behavior, or publication latency. Planned source data begins 2024-01-01. |
| Funding | Kraken Derivatives historical funding endpoint: `GET /derivatives/api/v3/historical-funding-rates`; response includes `timestamp`, `fundingRate`, and `relativeFundingRate`. | Probe returned 8,908 entries from 2025-12-10T09:00:00Z through 2026-12-16T16:00:00Z. Of 8,907 adjacent intervals, 8,903 were 1h and four were 2h; there were no gaps in the sampled last 30 days. Primary-analysis events before 2025-12-10 therefore use the existing directional-cost/v2 funding fallback and are flagged `FALLBACK_FUNDING`; a post-2025-12-10 sensitivity analysis uses observed funding only. The four missing hours cause `MIXED_OR_IRREGULAR` and have negligible effect; do not alter scoring. |

### Probe findings and parser timing check (2026-12-16)

The probe response metadata and derived summaries are committed in `docs/evidence/kraken-sec-8k-probe-2026-12-16.json`; the 9-request probe is not to be repeated. It stored no raw series. The exact findings above apply only to the tested windows and sampled funding response.

`src/application/futures/kraken-perp-parser.ts` confirms that Kraken `candle.time` becomes `openTime`, computes `closeTime = openTime + BAR_INTERVAL_MS`, and drops unclosed bars until the close plus the configured 60-second settlement delay. It assigns stored-bar `availableAt` to the actual fetch time, which is conservative and must remain no earlier than the interval close. `parseKrakenMinuteMark` identifies the requested minute by this open timestamp. The probe-confirmed time semantics are consistent with this parser. No v1/v2 or scoring code was changed.

The repo's hourly `perp_market_bars` and `perp_funding_rates` tables began with migration `20261210180000_perp_market_data.sql`; the minute `perp_mark_ticks` table began with migration `20261213200000_perp_mark_ticks.sql`. These are schema dates, not verified hosted row-coverage dates. No hosted database was queried. Existing local/repository evidence does not prove exact first/last rows or completeness. Therefore repo-held history cannot currently be certified for the pre-registration.

Official API docs confirm mark candles offer 1-minute resolution and timestamped fields; they do not declare maximum history depth or timestamp open/close semantics ([Market Candles](https://docs.kraken.com/api-reference/candles/market-candles), [Resolutions](https://docs.kraken.com/api-reference/candles/resolutions)). Kraken's funding API documents historical rates and response timestamps; a support article says its export covers available derivatives markets since inception ([Historical funding rates](https://docs.kraken.com/api-reference/historical-funding-rates/historical-funding-rates), [Export historical funding rates](https://support.kraken.com/articles/export-historical-funding-rates)). Kraken's API guide states that prior permission is required for certain uses, including non-personal commercial use of public market data; contact `marketdata@kraken.com` before any commercial use ([Kraken API guide](https://docs-legacy.kraken.com/api/docs/guides/global-intro/)). The currently approved scope is personal research only. Commercial use remains unapproved and requires prior permission.

## Terms and controls to qualify

The completed one-time public BTC-perpetual probe used 9 of its 20-request cap, at a minimum interval of one second, with a declared User-Agent, no API keys or account endpoints, and no raw series persistence.

Any Kraken acquisition still requires separate Phase B approval for the exact window and request plan. The planned scope is hourly marks from 2024-01-01 through acquisition date, sparse 1m marks only at event/baseline entry and exit minutes, and one funding endpoint request. Use a fixed HTTPS host/path allowlist, cache every response locally outside git, never re-fetch cached content, enforce 1 req/s and the plan-derived hard cap, and report hashes of cached files. No database writes, committed raw series, credentials, or execution endpoints are in scope. Kraken requires prior permission for non-personal commercial use of public market data (`marketdata@kraken.com`); current use is personal research only, and this is a prerequisite before commercial use.

### Phase B request and runtime estimate (not approved; no acquisition code run)

The offline request plan in `docs/evidence/sec-8k-kraken-request-plan-2026-12-16.json` was computed from Robert's approved labels, the registered seed/sampler, and the history available as of **2026-12-16T19:29:20Z**. It plans 25,939 hourly candles in 1,081 bounded requests (up to 24 candles per UTC-day window), 2,808 unique exact 1m points in 2,808 requests, and one funding request: **3,890 requests total**. At 1 req/s, the lower-bound runtime is **1h 4m 50s**, plus transfer and parsing time. The request-plan SHA-256 is `49e6ec65ca7ce889a6b484b1eebe7df0fa62469965736b1207bc0ec21d41f333`. The corresponding hard cap for any later run would be exactly 3,890 requests.

The plan includes 111 primary purchase events, 2,220 primary baseline samples, 36 post-2025-12-10 unconfounded sensitivity events, 720 sensitivity baseline samples, and 3 possible Strategy no-purchase controls. It omits 1m timestamps beyond the last settled minute. The plan assumes the hourly grid has the requested timestamps; actual data gaps can leave measurement gaps. This plan is not approved for acquisition. If acquisition occurs at a later time, recalculate the rolling cutoff and plan hash; Robert must approve the resulting exact count and hash before any Kraken request. No Phase B fetch was run.

<!-- BEGIN: KRAKEN BTC PROBE FINDINGS -->
Probe status: **COMPLETED** at 2026-12-16T16:49:13.078Z. One-time public BTC perpetual probe only; 9/20 requests used. No raw series was persisted.

Owner approval: kraken-btc-event-study-history-probe-2026-12-16 (2026-12-16); User-Agent: MoneyMachine-SEC8K-OwnerApprovedProbe/1.0 (personal research; Robert).

Historical mark summaries: [{"anchor":"2020-01-01","resolution":"1h","windowStart":"2020-01-01T00:00:00.000Z","windowEnd":"2020-01-02T00:00:00.000Z","classification":"EMPTY","countReturned":0,"firstReturnedTimestamp":null,"lastReturnedTimestamp":null,"moreCandles":false},{"anchor":"2020-01-01","resolution":"1m","windowStart":"2020-01-01T00:00:00.000Z","windowEnd":"2020-01-01T01:00:00.000Z","classification":"EMPTY","countReturned":0,"firstReturnedTimestamp":null,"lastReturnedTimestamp":null,"moreCandles":false},{"anchor":"2022-01-01","resolution":"1h","windowStart":"2022-01-01T00:00:00.000Z","windowEnd":"2022-01-02T00:00:00.000Z","classification":"EMPTY","countReturned":0,"firstReturnedTimestamp":null,"lastReturnedTimestamp":null,"moreCandles":false},{"anchor":"2022-01-01","resolution":"1m","windowStart":"2022-01-01T00:00:00.000Z","windowEnd":"2022-01-01T01:00:00.000Z","classification":"EMPTY","countReturned":0,"firstReturnedTimestamp":null,"lastReturnedTimestamp":null,"moreCandles":false},{"anchor":"2024-01-01","resolution":"1h","windowStart":"2024-01-01T00:00:00.000Z","windowEnd":"2024-01-02T00:00:00.000Z","classification":"AVAILABLE","countReturned":24,"firstReturnedTimestamp":"2024-01-01T00:00:00.000Z","lastReturnedTimestamp":"2024-01-01T23:00:00.000Z","moreCandles":true},{"anchor":"2024-01-01","resolution":"1m","windowStart":"2024-01-01T00:00:00.000Z","windowEnd":"2024-01-01T01:00:00.000Z","classification":"AVAILABLE","countReturned":60,"firstReturnedTimestamp":"2024-01-01T00:00:00.000Z","lastReturnedTimestamp":"2024-01-01T00:59:00.000Z","moreCandles":true}]

Timestamp semantics: {"comparisonHourStart":"2026-12-16T14:00:00.000Z","hourlyCandleTime":"2026-12-16T14:00:00.000Z","firstMinuteTime":"2026-12-16T14:00:00.000Z","lastMinuteTime":"2026-12-16T14:59:00.000Z","minuteCount":60,"hourlyOpenMatchesFirstMinuteOpen":true,"hourlyCloseMatchesLastMinuteClose":true,"inferredTimeMeaning":"INTERVAL_OPEN_CONFIRMED_BY_1M_ALIGNMENT"}

Funding summary (counts, first/last timestamps, intervals, and capped 30-day gap list only): {"count":8908,"firstTimestamp":"2025-12-10T09:00:00.000Z","lastTimestamp":"2026-12-16T16:00:00.000Z","cadence":"MIXED_OR_IRREGULAR","intervalCounts":[{"milliseconds":3600000,"hours":1,"count":8903},{"milliseconds":7200000,"hours":2,"count":4}],"sampleWindowDays":30,"sampleWindowCount":721,"sampleWindowGapCount":0,"sampleWindowGapsTruncated":false,"sampleWindowGaps":[]}

Funding warning: A 4-hour or irregular series may cause directional-scoring/v2 to charge its missing-hour fallback for unobserved hourly slots, overstating funding cost. Do not change scoring.

Evidence JSON: docs/evidence/kraken-sec-8k-probe-2026-12-16.json.
<!-- END: KRAKEN BTC PROBE FINDINGS -->

## Approval gates

Robert approved only the one-time probe contract `kraken-btc-history-probe-approval/v1` on 2026-12-16. This is not approval for bulk acquisition, SEC acquisition, market-data storage, a scheduler, signal generation, or trading. The owner approved narrowly scoped `SIGNAL_RESEARCH` on 2026-12-16; unrelated production gates remain blocked. BTC-purchase accession labels remain manual and owner-reviewed.

**Recommendation:** do not perform bulk acquisition. The single approved probe may answer initial history depth, timestamp semantics, and funding cadence/gaps. Source rights and complete aligned coverage still require separate owner review. If qualified data cannot cover the registered period, the study is not answerable.
