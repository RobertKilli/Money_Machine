# SEC 8-K BTC purchase event study — evidence report

**Status: NOT RUN — approval and historical-data gates are unmet.** No events were selected, no return was calculated, and no tradable-edge conclusion can be drawn.

- Pre-registration: [design](../superpowers/specs/2026-12-16-sec-8k-btc-event-study-design.md)
- Pre-registration SHA-256: 5ce198a5a50f3887d7d91d1c352771a7589be7f574e22e62845713cb2cb9428c
- Study version: sec-8k-btc-event-study/v1

## Event table

| Accession | Issuer | Acceptance time | Reaction time | Label/reviewer | Status |
|---|---|---|---|---|---|
| — | — | — | — | No owner-reviewed event labels supplied | No events evaluated |

## Data inventory and limits

The repository has an append-only perp_market_bars / perp_funding_rates design for hourly shadow scoring and an append-only perp_mark_ticks table for minute observations. The minute table's migration is dated 2026-12-13. Repository docs describe monitoring and health checks, but provide no verified historical coverage start/end, row counts, event-aligned availability timestamps, or a complete funding-history inventory for an offline event study. No hosted database was queried. The existing source qualification explicitly leaves maximum history, timestamp semantics, rate limits, and storage terms unknown.

The current BTC-purchase evidence path is not an event authority: the Coinbase adapter reconciles filing metadata only and does not classify filing contents. No issuer CIK proposal or owner-reviewed accession-label file is present for this study.

## Results

| Horizon | Event count | Mean net | Median net | Hit rate | Net sum | Matched baseline | Verdict |
|---|---:|---:|---:|---:|---:|---:|---|
| +1h | N/A | N/A | N/A | N/A | N/A | N/A | Not evaluated |
| +4h | N/A | N/A | N/A | N/A | N/A | N/A | Not evaluated |
| +24h | N/A | N/A | N/A | N/A | N/A | N/A | Not evaluated |

Pre-event drift is also not evaluated. The preregistered decision rule is unapplied; this report does not claim “no tradable edge” based on returns. There is no result yet.

## Owner decisions required to proceed

1. Approve SIGNAL_RESEARCH for this narrowly scoped, offline descriptive study through the owner-controlled config approval process. It is currently NOT_APPROVED in config/intelligence/event-intelligence-news-discovery.production.json; this work must not alter that file or infer approval from a task request.
2. Resolve and approve a qualified historical mark/funding source and acquisition window, including the unknown coverage depth, timestamps, gaps, rate limits, and storage/use terms in [the source proposal](../SEC_8K_BTC_EVENT_STUDY_SOURCE_QUALIFICATION.md). No fetch occurred.
3. Verify issuer CIKs against EDGAR company search and approve the issuer list; provide owner-reviewed accession labels and reviewer notes. No CIKs or labels were guessed.

Until those decisions and data prerequisites are satisfied, the study cannot answer whether post-reaction returns were positive after directional-cost/v2's 26 bps round-trip cost and funding. Few filings per year will also leave low statistical power even after data is available. No profit claims or forecasts are made.

