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

## 9. Timestamped amendment — 2026-12-16 16:51:48 UTC

This amendment incorporates only the owner-approved Kraken probe findings in `docs/evidence/kraken-sec-8k-probe-2026-12-16.json`. It is fixed before SEC metadata acquisition or any Kraken series acquisition. The original registration remains preserved above.

### Funding coverage and paired decision rule

- **Primary analysis:** include labeled qualifying events from **2024-01-01 through the acquisition date**. Any event before **2025-12-10** is flagged `FALLBACK_FUNDING`, because the approved Kraken historical funding endpoint begins at 2025-12-10 and the existing directional-cost/v2 funding fallback applies. Do not represent fallback funding as observed funding.
- **Sensitivity analysis:** include only events from **2025-12-10 through the acquisition date**, with real funding observations only. Apply the same horizons, baseline method, cost model, event-count minimum, positivity threshold, and 5 bps baseline margin as registered above.
- Report both analyses separately. The study verdict is **edge candidate** only if at least one declared horizon passes the registered decision rule in both the primary and sensitivity analyses. Otherwise report **no tradable edge demonstrated**. No parameter or horizon selection is changed.

### Candle timestamp and availability semantics

The owner-run probe confirmed that Kraken candle `time` is the interval **open**, aligned against the first and last 1m candles and their open and close values. Therefore a candle with opening time `time` becomes available at `time + interval` for this study. This availability rule is applied in addition to the registered no-look-ahead condition. The existing `src/domain/futures/mark-bars.ts` model requires `availableAt >= closeTime`; its v1/v2 consumers remain unchanged.

### Data plan

- Acquire hourly `PF_XBTUSD` mark candles from **2024-01-01 through the acquisition date** for pre-event drift and hourly horizon measurements.
- Acquire 1m `PF_XBTUSD` mark candles only for the exact entry and exit minutes required by labeled events and their deterministic baseline samples. Do not bulk-acquire 1m history.
- Request the approved historical-funding endpoint once. Use observed funding only from 2025-12-10 onward; apply the existing v2 funding fallback to earlier primary-analysis events and flag those rows `FALLBACK_FUNDING`.
- Probe findings: mark candles were `AVAILABLE` at 2024-01-01 for 1h and 1m, and `EMPTY` at 2020-01-01 and 2022-01-01. Exact mark-history start between 2022 and 2024 remains unknown and is not inferred. Funding contained 8,903 hourly intervals and four two-hour intervals across 8,907 adjacent gaps from 2025-12-10; there were no gaps in the sampled last 30 days. The four missing hours have negligible effect, but will be reported; do not alter scoring or funding rules.

### Registration hashes

- Original registration file before this amendment (SHA-256): `c93618377f1a688cac286b6774e3d31ed44cd5589622113fe5bf8bc6a6971015`.
- Amendment body SHA-256 (UTF-8 bytes of this amendment section, excluding this hash-record subsection): `4517a69625d91368aefd09ad7cff9a9877e0c6d5ee0f0885190eff9cae884df0`.

## 10. Timestamped amendment — 2026-12-16 19:24:48 UTC

This amendment records Robert's approval of the manual accession labels and a possible exploratory control group. It was written before acquisition of event-study Kraken price series. It does not change the registered primary event set or decision thresholds.

### Owner-reviewed label set

`config/intelligence/sec-8k-btc-labels.json` is now `OWNER_APPROVED`, reviewed by Robert on 2026-12-16. It contains 363 accessions: 111 `BTC_PURCHASE`, 252 `NOT_BTC_PURCHASE`, and zero `UNSURE`. The four former unsure filings remain excluded as purchases: three Strive purchases reported under Semler's CIK and the Twenty One SPAC closing. Primary analysis uses all owner-labeled `BTC_PURCHASE` events with valid acceptance times; the 7 purchase labels whose notes contain `confounded` remain included in this primary set.

### Confounded sensitivity flag

Define `confounded = true` when the owner label's `note` contains the word `confounded`, case-insensitively. Preserve all labels in the primary analysis. The sensitivity analysis excludes `confounded = true` in addition to its existing 2025-12-10 start date and observed-funding requirement. There are 7 such purchase labels in the approved set; none occur on or after 2025-12-10, so the time-restricted sensitivity set is unchanged by this exclusion.

### Possible Strategy no-purchase controls

The following Strategy filings state that no Bitcoin purchases were made that week and are possible controls for a separate exploratory comparison: 2025-12-22 (`0001193125-25-327598`), 2026-05-04 (`0001193125-26-202611`), and 2026-06-29 (`0001193125-26-286871`). They remain `NOT_BTC_PURCHASE`, are not added to the registered primary events, and do not change its matched-random-time baseline or decision rule. Any control-group comparison must be reported separately as exploratory and cannot qualify the primary edge verdict.

### Registration hashes

- Registration file immediately before this amendment (SHA-256): `007340f396fb96259d45ae4e7ae2149cbc497d9a7f329487ff91d11eca84c81b`.
- Amendment body SHA-256 (UTF-8 bytes of this amendment section, excluding this hash-record subsection): `fec8272b9fc8396b9b8af52d4272bab890c78b683c62a005f31a3660beb06b95`.
