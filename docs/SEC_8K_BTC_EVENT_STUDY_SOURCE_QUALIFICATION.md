# SEC 8-K BTC purchase study — market history source qualification proposal

**Status:** owner approved one bounded probe only on 2026-12-16; no request has been made. Bulk acquisition and any later study data fetch remain blocked. Candidate: Kraken Derivatives public BTC-USD perpetual market data. This proposal is for a historical offline event study only.

## Required series

| Series | Candidate and granularity | Known depth and gaps |
|---|---|---|
| Mark price | Kraken Derivatives Charts API: `GET /api/charts/v1/mark/{symbol}/1m`; documented tick type `mark`, 1-minute resolution, `from`, `to`, `count` parameters, and `more_candles` response indicator. Endpoint supports the registered 1-minute alignment. | Candle history maximum depth, practical pagination behavior, exact timestamp convention (the sample has millisecond `time` but does not say open/close), gaps/corrections, and historical publication latency remain UNKNOWN. The chart endpoint appears to support incremental history via time bounds and a `more_candles` flag; this has not been validated against data. Current `perp_mark_ticks` monitoring was introduced by the 2026-12-13 migration; it is not a pre-existing long-history store. |
| Funding | Kraken Derivatives historical funding endpoint: `GET /derivatives/api/v3/historical-funding-rates`; response includes `timestamp`, `fundingRate`, and `relativeFundingRate`. Kraken also documents a manual CSV export of historical rates for markets “since inception”. | API documentation's examples show four-hour-spaced timestamps, while repo policy/source notes describe hourly funding for the Kraken MTF linear products. Exact product/symbol mapping, interval changes, whether this endpoint returns the full history or a limited tail, pagination, gaps, timestamp settlement semantics, sign and units require qualification. The CSV export may offer deeper history, but download scope, authentication, stable URLs, and terms are unknown. The v2 scorer's fallback cannot be used to hide missing source funding; absent settlement observations are a data gap. |

The repo's hourly `perp_market_bars` and `perp_funding_rates` tables began with migration `20261210180000_perp_market_data.sql`; the minute `perp_mark_ticks` table began with migration `20261213200000_perp_mark_ticks.sql`. These are schema dates, not verified hosted row-coverage dates. No hosted database was queried. Existing local/repository evidence does not prove exact first/last rows or completeness. Therefore repo-held history cannot currently be certified for the pre-registration.

Official API docs confirm mark candles offer 1-minute resolution and timestamped fields; they do not declare maximum history depth or timestamp open/close semantics ([Market Candles](https://docs.kraken.com/api-reference/candles/market-candles), [Resolutions](https://docs.kraken.com/api-reference/candles/resolutions)). Kraken's funding API documents historical rates and response timestamps; a support article says its export covers available derivatives markets since inception ([Historical funding rates](https://docs.kraken.com/api-reference/historical-funding-rates/historical-funding-rates), [Export historical funding rates](https://support.kraken.com/articles/export-historical-funding-rates)). Kraken's API guide states that prior permission is required for certain uses, including non-personal commercial use of public market data; contact `marketdata@kraken.com` before any commercial use ([Kraken API guide](https://docs-legacy.kraken.com/api/docs/guides/global-intro/)). The currently approved scope is personal research only. Commercial use remains unapproved and requires prior permission.

## Terms and controls to qualify

The sole approved probe uses public BTC perpetual endpoints only: at most 20 GET requests, at least 1 second between requests, declared User-Agent, no API keys, no account endpoints, no raw series persistence. It checks mark candle depth at 1h and 1m from 2020-01-01, 2022-01-01 and 2024-01-01; compares one 1h candle with its 1m candles to infer timestamp semantics; and summarizes the earliest funding timestamp, observed intervals and gaps in a 30-day sample window. The code requires the exact owner approval entry and a one-time CLI flag. It writes response metadata and derived summaries only.

Any later fetch requires separate approval for: the qualified BTC perpetual source and exact historical acquisition window; candle maximum history and pagination; funding history depth/completeness; retention and report display rights; and whether Kraken's permission condition applies to the personal research/report use. Use the fixed HTTPS host/path allowlist, cache every response, never re-fetch cached content, bound request/body/time, and preserve summary provenance. No credentials or execution endpoints are in scope.

<!-- BEGIN: KRAKEN BTC PROBE FINDINGS -->
Probe status: **NOT RUN**. Robert will run the approved one-time probe locally. No market data has been fetched. Expected summary output: `docs/evidence/kraken-sec-8k-probe-2026-12-16.json`.
<!-- END: KRAKEN BTC PROBE FINDINGS -->

## Approval gates

Robert approved only the one-time probe contract `kraken-btc-history-probe-approval/v1` on 2026-12-16. This is not approval for bulk acquisition, SEC acquisition, market-data storage, a scheduler, signal generation, or trading. The owner approved narrowly scoped `SIGNAL_RESEARCH` on 2026-12-16; unrelated production gates remain blocked. BTC-purchase accession labels remain manual and owner-reviewed.

**Recommendation:** do not perform bulk acquisition. The single approved probe may answer initial history depth, timestamp semantics, and funding cadence/gaps. Source rights and complete aligned coverage still require separate owner review. If qualified data cannot cover the registered period, the study is not answerable.
