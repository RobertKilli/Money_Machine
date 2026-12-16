# SEC 8-K BTC purchase event study — design

Status: **pre-registered; research only.** Fixed before examining stored mark or funding observations or calculating any event-study result. No signal, prediction, scoreboard, position, order, trade, production configuration, or production data is changed.

## 1. Hypothesis

For a manually owner-reviewed 8-K or 8-K/A announcing a completed or agreed Bitcoin purchase by an issuer on an owner-approved issuer list, a LONG entered when the system could first react has a positive mean net BTC-USD-PERP return at a predeclared horizon after `directional-cost/v2` costs and observed funding. It must exceed matched-time baseline by at least **5 bps** to qualify as an edge candidate. This is a research hypothesis, not a forecast or profit claim.

## 2. Event and availability rules

- Include only accession numbers labeled `BTC_PURCHASE` in a manual, owner-reviewed label file, tied to an issuer profile in the versioned issuer config. Eligible forms are `8-K` and `8-K/A`.
- Event time is SEC EDGAR `acceptanceDateTime`, parsed as UTC. Exclude filings where it is absent or invalid and count those exclusions.
- Reaction time is the first full UTC minute boundary strictly after `acceptanceDateTime + 5 minutes`. Five minutes is a conservative fixed allowance for filing dissemination, polling/ingest, validation and decision dispatch. Do not estimate or optimize it from observed returns.
- A price observation may be used only if its `availableAt` is no later than the measurement/decision time. Missing or stale required prices and incomplete horizons are flagged and excluded from that horizon's aggregate, never imputed.

## 3. Measurements

Use BTC-USD-PERP mark prices and signed integer basis points with named rounding. Measure pre-event drift from the last eligible mark at or before event time to the event-time mark over `[-24h, event]`. Measure the hypothetical LONG from reaction time through each fixed exit horizon: **+1h, +4h, +24h**.

For each horizon, `netBps = grossBps - directional-cost/v2 modeled round-trip cost - fundingBps`. Reuse the repository's existing v2 cost and funding calculation code and exact versioned parameters; do not copy its formula into a second policy. Funding is the sum of eligible funding charges for the held interval using the existing sign and rounding convention. If the current v2 code cannot be reused without changing predictor/scoring code, stop and report that dependency instead of modifying it.

## 4. Matched-time baseline

For each eligible event, sample **20** UTC timestamps using a fixed, versioned seed and deterministic sampler. Each baseline timestamp must match the event's weekday and UTC hour-of-day. Exclude timestamps within ±48 hours of any eligible event. Sample with replacement only if the eligible candidate set is exhausted, and flag that condition; fail closed if there are no candidates. Use the event's reaction-time offset from event time for the matched entry and the same +1h, +4h and +24h returns, costs and funding. Record the seed and sampled timestamps.

## 5. Decision rule

An **edge candidate** requires all of: at least **10** eligible events at the horizon; mean event net return greater than zero; and mean event net return at least **5 bps above** the matched baseline mean net return. Apply independently at each registered horizon. Otherwise conclude **no tradable edge demonstrated**. After that outcome, assess only whether a risk-filter use (going FLAT around these events) would have reduced historical v1/v2 losses; that is a separate analysis and cannot be inferred from this event-only return study.

## 6. Statistical limits

BTC purchase filings are expected to be rare, likely only a few events per year. Ten events is a minimum descriptive gate, not a claim of adequate power. With fewer events, uncertainty is high and failure to qualify is inconclusive; no horizon selection, parameter tuning, or threshold changes after seeing results.

## 7. Data and safety gates

This study is offline by default and fixture-first. Issuer CIKs remain explicit placeholders until the owner verifies them against SEC EDGAR company search and approves the issuer list. BTC-purchase labels are manual and owner-reviewed; no automatic text classifier is used. Live SEC or market-data access requires an explicit CLI option and corresponding owner approval in config, a declared SEC User-Agent with contact, a maximum of 10 SEC requests per second, response caching, and no re-fetch of cached responses. No live fetch is permitted before source qualification and owner approval. No production blocked flag or approval is changed.

The research runner writes only a Markdown evidence report. It does not feed a signal, predictor, scoreboard, trading workflow, or financial state.

## 8. Versioned inputs

- Registration: `sec-8k-btc-event-study/v1`
- Trade cost and funding: existing `directional-cost/v2` implementation and its versioned parameters
- Issuer profiles: `sec-8k-btc-issuers/v1`
- Manual labels: `sec-8k-btc-labels/v1`
- Baseline sampler: `sec-8k-btc-baseline/v1`, seed `0x8b7c2026`, 20 samples per event
- Reaction delay: 300 seconds
- Decision margin: 5 bps; minimum event count: 10
