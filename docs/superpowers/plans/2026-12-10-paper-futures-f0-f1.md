# Paper Futures F0–F1 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Lock the F0 futures policies and data-source review, and build the F1 shadow predictor (`LONG`/`SHORT`/`FLAT`) with cost-aware scoring and a scoreboard, replayed offline over fixture data.

**Architecture:** Pure, deterministic domain modules under `src/domain/futures/` (bars, signal, scoring, scoreboard) using BigInt only; one application replay function in `src/application/futures/` that walks a bar series hour by hour; one local demo script. No network, database, scheduler or positions in this plan.

**Tech Stack:** TypeScript, Vitest, `node:crypto` sha256 (same pattern as `src/domain/risk/standing-paper-exit-policy.ts`), `tsx` scripts.

**Spec:** `docs/superpowers/specs/2026-12-10-paper-futures-long-short-design.md` (Linear ROB-201; this plan covers ROB-202 and ROB-203).

**Out of this plan (follow-up plan after F0 source approval and Robert's go-ahead):** live/public data adapter, Postgres prediction log, dashboard scoreboard, any scheduled run. F2 simulator gets its own plan.

## Global Constraints

- Mode `PAPER_ONLY`; no broker/exchange execution, no keys with trading scope, no network calls in code or tests from this plan.
- No JavaScript `number` for prices, ratios or results; BigInt atoms and signed bps only. `number` is allowed only for millisecond timestamps, scales and counts.
- Every rounding names its mode; conservative against the trader.
- Instruments: `BTC-USD-PERP`, `ETH-USD-PERP`, quote currency `USD`.
- Decision interval 1h (`3_600_000` ms); predictor is deterministic, no ML.
- F1 exit gate: ≥ 300 scored directional predictions and positive net expectancy; the code reports whether the criteria are met, Robert decides.
- UI/CLI copy never describes results as expected, likely or quick profit; output is labelled `SHADOW – simulated, not a forecast`.
- Spot behaviour and `m1-risk-policy/v1` are unchanged.

## Review Focus

1. A missing hour in the bar series → replay rejects the series (`NON_CONTIGUOUS_BARS`), never predicts across the gap.
2. A bar whose `availableAt` is after the decision time → ignored by the signal (no look-ahead).
3. A prediction whose exit bar has not arrived → stays `PENDING`, never scored as zero.
4. Negative funding rate → a SHORT pays and a LONG receives.
5. A run with only FLAT predictions → hit rate and expectancy are `null`, not NaN or a thrown error.

---

### Task 1: F0 — lock futures signal and cost policies

**Files:**
- Modify: `docs/FINANCIAL_POLICIES.md` (append section `## 12. PAPER futures shadow predictor (F1)`)
- Create: `src/domain/futures/policies.ts`
- Test: `tests/financial/futures-policies.test.ts`

**Interfaces:**
- Produces: `DIRECTIONAL_SIGNAL_VERSION = "directional-signal/v1"`, `DIRECTIONAL_COST_VERSION = "directional-cost/v1"`, `DIRECTIONAL_INSTRUMENTS: readonly ["BTC-USD-PERP","ETH-USD-PERP"]`, type `DirectionalInstrumentId`, `BAR_INTERVAL_MS = 3_600_000`, and frozen `DIRECTIONAL_SIGNAL_PARAMS` / `DIRECTIONAL_COST_PARAMS` (values below, all `bigint` except counts).

Values to write into both the doc section and the constants:

| Name | Value |
|---|---|
| `fastWindowBars` | 12 |
| `slowWindowBars` | 48 |
| `momentumWindowBars` | 24 |
| `minTrendBps` | 20n |
| `volatilityWindowBars` | 24 |
| `maxMeanAbsReturnBps` | 150n |
| `horizonBars` | 4 |
| `takerFeeBpsPerSide` | 6n |
| `halfSpreadBpsPerSide` | 2n |
| `slippageBpsPerSide` | 5n |
| `fallbackFundingPpmPer8h` | 100n (charged against the position when no funding event exists in the window) |

Doc section also states: these are scenario assumptions pending the F0 source review (Task 2), changing any value creates `v2`, results are simulated observations, not forecasts.

- [ ] **Step 1:** Write `futures-policies.test.ts`: asserts the exact values above, that the objects are frozen, and `DIRECTIONAL_INSTRUMENTS` equals `["BTC-USD-PERP","ETH-USD-PERP"]`.
- [ ] **Step 2:** Run `npx vitest run tests/financial/futures-policies.test.ts` → FAIL (module missing).
- [ ] **Step 3:** Create `src/domain/futures/policies.ts`; add section 12 to `FINANCIAL_POLICIES.md`.
- [ ] **Step 4:** Run the test → PASS; `npm run typecheck` → no errors.
- [ ] **Step 5:** Commit `feat(futures): lock directional signal and cost policies (ROB-202)`.

### Task 2: F0 — perpetuals data-source review (documentation only)

**Files:**
- Create: `docs/FUTURES_PERP_DATA_SOURCE_QUALIFICATION.md`

Follow the structure of `docs/STANDING_PAPER_MARKET_SOURCE_REVIEW.md`: status line (comparative documentation review, no endpoint called, nothing approved), a comparison table with `DOCUMENTED`/`INFERRED`/`UNKNOWN` markings, and "Required evidence before source approval". Compare at least Kraken Futures and Coinbase (derivatives/international) public market data for `BTC`/`ETH` perpetuals on: mark/index price and its timestamps, 1h candle availability and history depth, funding-rate history and interval, published taker fee schedule, maintenance-margin tiers, auth/cost/rate limits, storage/display terms, and access restrictions from Norway. Use official documentation only, cite each claim with its URL, and mark anything not established as `UNKNOWN`. End with a conditional recommendation and an explicit note that F2 instrument values (contract size, maintenance margin) come from the approved source.

- [ ] **Step 1:** Write the document.
- [ ] **Step 2:** Check every non-`UNKNOWN` cell has a cited official URL; run `npm run lint` → clean.
- [ ] **Step 3:** Commit `docs(futures): perpetuals data-source review (ROB-202)`.

### Task 3: Mark-bar series and validation

**Files:**
- Create: `src/domain/futures/mark-bars.ts`
- Test: `tests/financial/futures-mark-bars.test.ts`

**Interfaces:**
- Consumes: `Price` from `@/domain/financial/price`; `BAR_INTERVAL_MS`, `DirectionalInstrumentId` from Task 1.
- Produces:
  - `interface MarkBar { instrumentId: DirectionalInstrumentId; openTime: number; closeTime: number; availableAt: number; close: Price }`
  - `interface FundingEvent { instrumentId: DirectionalInstrumentId; fundingTime: number; ratePpm: bigint }` (signed; positive = longs pay)
  - `validateMarkBarSeries(bars: readonly MarkBar[]): readonly MarkBar[]` — returns a frozen copy or throws `Error` whose message starts with one of `EMPTY_SERIES`, `MIXED_INSTRUMENT`, `MIXED_PRICE_UNIT`, `INVALID_BAR_INTERVAL`, `NON_CONTIGUOUS_BARS`, `AVAILABLE_BEFORE_CLOSE`.
  - `barsAvailableAt(bars: readonly MarkBar[], decisionTimestamp: number): readonly MarkBar[]` — bars with `availableAt <= decisionTimestamp`, in order.

- [ ] **Step 1:** Tests: valid 3-bar series passes; each error code above has one case (gap of one hour → `NON_CONTIGUOUS_BARS`; `closeTime - openTime !== 3_600_000` → `INVALID_BAR_INTERVAL`; currency or `priceScale` differs → `MIXED_PRICE_UNIT`; `availableAt < closeTime` → `AVAILABLE_BEFORE_CLOSE`); `barsAvailableAt` excludes a bar whose `availableAt` is 1 ms after the decision (Review Focus 2).
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(futures): mark-bar series validation (ROB-203)`.

### Task 4: Directional signal `directional-signal/v1`

**Files:**
- Create: `src/domain/futures/directional-signal.ts`
- Test: `tests/financial/futures-directional-signal.test.ts`
- Create: `tests/fixtures/futures/mark-bar-fixtures.ts` (synthetic generators: `risingSeries`, `fallingSeries`, `flatSeries`, `choppySeries`, each `(instrumentId, startOpenTime, count) => MarkBar[]`, integer prices, `priceScale 2`, `availableAt = closeTime + 60_000`)

**Interfaces:**
- Consumes: Task 1 params, Task 3 `MarkBar`, `barsAvailableAt`.
- Produces:
  - `type Direction = "LONG" | "SHORT" | "FLAT"`
  - `type SignalReasonCode = "TREND_UP_CONFIRMED" | "TREND_DOWN_CONFIRMED" | "WEAK_TREND" | "MOMENTUM_DISAGREES" | "VOLATILITY_TOO_HIGH" | "INSUFFICIENT_HISTORY" | "STALE_DATA"`
  - `interface DirectionalPrediction { version: "directional-signal/v1"; instrumentId; decisionTimestamp: number; decisionBarCloseTime: number | null; direction: Direction; reasonCode: SignalReasonCode; horizonBars: number; trendBps: bigint | null; momentumBps: bigint | null; meanAbsReturnBps: bigint | null; inputHash: string }`
  - `predictDirection(bars: readonly MarkBar[], decisionTimestamp: number): DirectionalPrediction`

Rules, evaluated in this order on `barsAvailableAt(bars, decisionTimestamp)`:
1. Fewer than `slowWindowBars + 1` bars → `FLAT / INSUFFICIENT_HISTORY`.
2. Latest bar `closeTime < decisionTimestamp - BAR_INTERVAL_MS` → `FLAT / STALE_DATA`.
3. `fast` = floor mean of last 12 closes' `priceAtoms`; `slow` = floor mean of last 48. `trendBps = truncToward0((fast - slow) * 10000 / slow)`.
4. `meanAbsReturnBps` = floor mean over the last 24 bars of `|close_i - close_{i-1}| * 10000 / close_{i-1}` (each term floored). Above `maxMeanAbsReturnBps` → `FLAT / VOLATILITY_TOO_HIGH`.
5. `|trendBps| < minTrendBps` → `FLAT / WEAK_TREND`.
6. `momentumBps = truncToward0((last - close 24 bars earlier) * 10000 / that close)`; sign differs from trend or is zero → `FLAT / MOMENTUM_DISAGREES`.
7. Otherwise `LONG / TREND_UP_CONFIRMED` or `SHORT / TREND_DOWN_CONFIRMED`.

`inputHash` = sha256 of JSON with version, instrument, decision timestamp, params and the used bars' `closeTime`/`priceAtoms` as strings.

- [ ] **Step 1:** Tests: rising 60 bars → LONG; falling → SHORT; flat → `WEAK_TREND`; choppy → `VOLATILITY_TOO_HIGH`; 48 bars → `INSUFFICIENT_HISTORY`; decision 2h after last close → `STALE_DATA`; adding a bar with `availableAt` after the decision does not change the result or `inputHash` (look-ahead); same input twice → identical object; a golden case with hand-computed `trendBps`, `momentumBps`, `meanAbsReturnBps`.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(futures): deterministic directional signal v1 (ROB-203)`.

### Task 5: Cost-aware scoring `directional-cost/v1`

**Files:**
- Create: `src/domain/futures/directional-scoring.ts`
- Test: `tests/financial/futures-directional-scoring.test.ts`

**Interfaces:**
- Consumes: Tasks 1, 3, 4.
- Produces:
  - `type ScoreStatus = "SCORED" | "PENDING"`
  - `interface ScoredPrediction { prediction: DirectionalPrediction; status: ScoreStatus; entryCloseTime: number | null; exitCloseTime: number | null; grossBps: bigint | null; costBps: bigint | null; fundingBps: bigint | null; netBps: bigint | null; hit: boolean | null }`
  - `scorePrediction(prediction: DirectionalPrediction, bars: readonly MarkBar[], funding: readonly FundingEvent[], asOf: number): ScoredPrediction`

Rules:
- Entry = bar with `closeTime === prediction.decisionBarCloseTime`; exit = bar `horizonBars` later with `availableAt <= asOf`; missing exit → `PENDING` with all numeric fields `null` (Review Focus 3).
- FLAT → `SCORED`, gross/cost/funding/net `0n`, `hit: null`.
- `grossBps`: LONG `(exit - entry) * 10000 / entry`, SHORT the negation of that numerator; division rounds **FLOOR** (toward −∞).
- `costBps = 2 * (takerFee + halfSpread + slippage)` = `26n`.
- Funding: events with `entryCloseTime < fundingTime <= exitCloseTime`; `fundingBps` = sum of `ratePpm` converted with **CEIL** for paid amounts and **FLOOR** for received, `/100`, charged with sign (LONG pays positive, SHORT pays negative — Review Focus 4). No event in the window but the window spans 8h or more → charge `fallbackFundingPpmPer8h` per full 8h, as a cost for both directions.
- `netBps = grossBps - costBps - fundingBps`; `hit = netBps > 0n`.

- [ ] **Step 1:** Tests: LONG +1.00 % move → gross 100, net 74, hit; SHORT on same move → gross −100, net −126; FLAT → zeros and `hit null`; exit bar not yet available → `PENDING`; funding +100 ppm makes LONG pay 1 bps and SHORT receive 1 bps; funding −100 ppm reverses it; FLOOR on a gross of −33.33 bps → −34.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(futures): cost-aware prediction scoring (ROB-203)`.

### Task 6: Scoreboard

**Files:**
- Create: `src/domain/futures/directional-scoreboard.ts`
- Test: `tests/financial/futures-directional-scoreboard.test.ts`

**Interfaces:**
- Consumes: Task 5 `ScoredPrediction`.
- Produces:
  - `F1_GATE_MIN_SCORED_DIRECTIONAL = 300`
  - `interface DirectionalScoreboard { total: number; pending: number; scoredFlat: number; scoredDirectional: number; hits: number; hitRateBps: bigint | null; sumNetBps: bigint; netExpectancyBps: bigint | null; maxDrawdownBps: bigint; gateCriteriaMet: boolean }`
  - `buildScoreboard(scored: readonly ScoredPrediction[]): DirectionalScoreboard`

Rules: hit rate and expectancy over scored directional only, FLOOR division, `null` when `scoredDirectional === 0` (Review Focus 5); `maxDrawdownBps` = largest peak-to-trough fall of the running sum of `netBps` in decision order, starting from 0; `gateCriteriaMet = scoredDirectional >= 300 && sumNetBps > 0n`.

- [ ] **Step 1:** Tests: empty list; only FLAT → `null`s and `gateCriteriaMet false`; nets `[+10, −30, +5, −10]` → sum −25, drawdown 35, hit rate 5000; 300 directional with sum +1 → gate true; 299 → false; pending items counted but not scored.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement.
- [ ] **Step 4:** Run → PASS.
- [ ] **Step 5:** Commit `feat(futures): shadow scoreboard and F1 gate criteria (ROB-203)`.

### Task 7: Offline shadow replay and demo

**Files:**
- Create: `src/application/futures/run-shadow-replay.ts`
- Create: `scripts/run-futures-shadow-demo.ts`
- Modify: `package.json` (add `"futures:shadow-demo": "tsx --tsconfig scripts/tsconfig.json scripts/run-futures-shadow-demo.ts"`)
- Create: `docs/FUTURES_SHADOW_PREDICTOR.md`
- Test: `tests/financial/futures-shadow-replay.test.ts`

**Interfaces:**
- Consumes: Tasks 3–6, fixtures from Task 4.
- Produces: `runShadowReplay(input: { bars: readonly MarkBar[]; funding: readonly FundingEvent[]; asOf: number }): { predictions: readonly ScoredPrediction[]; scoreboard: DirectionalScoreboard }` — validates the series first (throws on Task 3 errors), makes one decision per bar at `bar.availableAt`, scores all as of `asOf`.

The demo builds a 500-bar synthetic BTC series from the fixture generators (rising, falling, choppy segments) with synthetic funding every 8h, runs the replay, and prints the scoreboard with the header `SHADOW – simulated, not a forecast. Synthetic fixture data.` It makes no network or database call. The doc explains the rules, the cost model, the gate and how to run the demo, in the same tone as `docs/STANDING_PAPER_POLICY.md`.

- [ ] **Step 1:** Tests: replay over a series with a one-hour gap throws `NON_CONTIGUOUS_BARS` (Review Focus 1); replay is deterministic (two runs deep-equal); last `horizonBars` predictions are `PENDING`; number of predictions equals number of bars.
- [ ] **Step 2:** Run → FAIL.
- [ ] **Step 3:** Implement replay, script, npm script and doc.
- [ ] **Step 4:** Run `npx vitest run tests/financial/futures-*.test.ts` → PASS; `npm run futures:shadow-demo` prints the scoreboard with the header; `npm run typecheck && npm run lint && npm test` → all pass.
- [ ] **Step 5:** Commit `feat(futures): offline shadow replay and demo (ROB-203)`; push branch `feat/paper-futures-f0-f1`, open PR referencing ROB-202 and ROB-203.
