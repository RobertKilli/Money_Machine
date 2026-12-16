# SEC 8-K BTC purchase study — market history source proposal

**Status:** proposal only; no endpoint called, data acquired, approval granted, or scheduled job enabled. Candidate: Kraken Derivatives public BTC-USD linear perpetual market data. This proposal is for a historical offline event study only.

## Required series

| Series | Candidate and granularity | Known depth and gaps |
|---|---|---|
| Mark price | Kraken Futures public charts API, `mark` candles at 1 minute, if supported; otherwise 1h bars are insufficient for the registered reaction time and +1h exit alignment. | Historical maximum depth, pagination, timestamp meaning (open/close), missing-minute behavior, and availability/publication latency remain UNKNOWN pending official evidence and bounded fixture validation. Current `perp_mark_ticks` monitoring stores minute marks only from its activation in December 2026; it cannot supply pre-event history. |
| Funding | Kraken historical funding-rates endpoint, exact BTC linear perpetual symbol; preserve exact rate and timestamp. | Existing qualification documents hourly funding, but total history depth, pagination, exact symbol coverage, and gaps for the requested period remain UNKNOWN. The v2 scorer's missing-hour fallback must not disguise absent historical source data; incomplete series should be flagged and fail closed for the event. |

The existing repo qualification documents public 1h mark candles and hourly historical funding, but does not establish maximum history, timestamp semantics, public limits, or storage/display rights. The minute monitor schema confirms one-minute observations are append-only and instrument-scoped; its migration date is 2026-12-13, not evidence of older backfill.

## Terms and controls to qualify

Before any fetch, obtain official documentation or written confirmation for: supported candle granularity and timestamps; query range and pagination/history depth; gaps and corrections; funding timestamps/sign convention; rate limits; retention/storage and internal research use; and any display, redistribution, or commercial restrictions. Use a fixed HTTPS host/path allowlist, cache every response, never re-fetch cached content, bound request/body/time, parse decimal strings exactly, and preserve immutable provenance. No credentials or execution endpoints are in scope.

## Approval gates

Robert must approve the source and the exact historical acquisition window after the above UNKNOWN items are resolved. Separately, the production `SIGNAL_RESEARCH` usage approval is currently `NOT_APPROVED`; this study cannot proceed to event research until Robert explicitly approves that usage through the repository's owner-controlled approval process. Existing config remains unchanged. Issuer CIKs and each BTC-purchase label also require owner review before use.

**Recommendation:** do not fetch yet. The available repository evidence is inadequate to establish full-period minute marks, funding coverage, and terms. If a qualified source cannot provide those aligned histories, the registered study is not answerable from this data.
