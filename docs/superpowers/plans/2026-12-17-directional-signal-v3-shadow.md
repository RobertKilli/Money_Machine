# directional-signal/v3 BTC Shadow Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans or superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add a disabled-by-default, forward-only BTC T1 shadow phase with exact 90-day stop and day-365 verdict rules, isolated v1/v2 records, and weekly informational exposure/drawdown.

**Architecture:** A pure domain module computes daily targets and fixed-capital hourly accounting. The existing shadow tick invokes the v3 phase independently after its current work; the PostgreSQL repository stores activation/events and append-only accounting in isolated v3 tables. Existing dashboard status adds the BTC phase and UTC weekly summaries.

**Tech Stack:** TypeScript, BigInt fixed-point arithmetic, Vitest, PostgreSQL/SQL migrations, Next.js dashboard.

**Spec:** `docs/superpowers/specs/2026-12-17-directional-signal-v3-shadow-design.md`; amendment: `docs/superpowers/specs/2026-12-17-directional-signal-v3-amendment-1.md`.

## Global Constraints

- Only `BTC-USD-PERP` / `PF_XBTUSD` runs v3.
- Signals use exact calendar-day 20/60/120 anchors, become available at 00:00Z, and fill at the 01:00Z candle close.
- Position is one fixed BTC quantity, targets use thirds, capital is the first forward fill notional, and the matched benchmark holds that quantity.
- Charge `directional-cost/v2` 13 bps per side on absolute trade size; use observed funding for any slot with an event and flagged 13 ppm fallback only for missing slots.
- At activation + 90 days stop only if max hourly net-equity drawdown is >50% capital or net return is <−20%; a good result continues.
- At exactly activation + 365 days, without extension, require annualised return >4%, return/volatility above B, drawdown below B, ≥2 positive activation-relative quarters, and ≥2/3 positive single-lookback runs.
- Activation is the next UTC hour boundary; evaluate the 90/365-day checkpoints at those exact boundary marks.
- T1-20/60/120 all share T1's first forward fill, fixed BTC quantity, capital and costs.
- Keep `PAPER_ONLY` on. Keep v1/v2 signal, scoring, data and tables unchanged. No orders, execution integrations, or scheduler changes.
- The migration must be additive, disabled by default, append-only for study events/accounting, RLS enabled, and have no anon/authenticated grants. Do not apply it or activate the phase.
- Acquire exactly 121 complete pre-activation UTC days of hourly `PF_XBTUSD` marks using 121 daily 24-candle requests, at most 1 request/second, resumable cache, 100 retries (221 total-attempt cap), and no raw series in git. Build and hash the exact timestamp-bound plan before fetch; fetch only after Robert approves that hash.
- Store the 2,904 warm-up hourly rows in a separate append-only v3 warm-up table with RLS and no anon/authenticated grants. Use these rows only for daily signal history, never P&L/funding/benchmark/decision metrics. Activation records plan SHA-256 and row count and refuses unless the required 120-day anchors are all covered.
- Pre-activation bars may initialize only the 120-day signal history; forward P&L and decision statistics start at first forward fill.

## Review Focus

- Incomplete UTC days, unavailable exact anchors, and skipped scheduled fill candles must keep the held target; test each case in Task 1.
- Future daily bars must never influence a target; test with poisoned future bars in Task 1.
- Funding-event absence and fetch failure must not hide an observed event already in storage; verify observed-precedence and flagged fallback in Tasks 1 and 2.
- A delayed hourly runner must evaluate the exact checkpoint mark and never substitute a later mark; test in Tasks 1 and 3.
- A v3 storage, funding, or accounting error must not change v1/v2 status, outcomes, or rows; test in Task 3.
- A changed activation hour, plan hash mismatch, incomplete warm-up day, or missing anchor must prevent fetch approval or activation; test in Tasks 2 and 3.

---

### Task 1: Pure v3 signals and forward accounting

**Files:** Create `src/domain/futures/directional-signal-v3.ts`; modify `src/domain/futures/policies.ts`; create `tests/financial/directional-signal-v3.test.ts`; extend `docs/FINANCIAL_POLICIES.md` additively.

**Interfaces:** Export `computeDirectionalSignalV3Target(dailyBars, signalTime): bigint | null` where target is in BTC thirds; export deterministic accounting helpers for mark/funding/trade-cost deltas and candidate evaluation; constants identify `directional-signal/v3` and the existing `directional-cost/v2`.

- [ ] Write fixture tests for exact 20/60/120 anchors and target values −3, −1, +1, +3 thirds; run to verify RED.
- [ ] Test flat initialization, first fill baseline, fixed quantity despite price movement, and trade costs only when target changes; run to verify RED.
- [ ] Test missing day/anchor holds, missing scheduled fill skips, and poisoned future bars do not affect targets; run to verify RED.
- [ ] Test observed funding precedence, flagged 13 ppm fallback for a missing slot, and hourly held-position P&L/cost accounting; run to verify RED.
- [ ] Test exact 90-day stop thresholds, good interim continuation, fixed day-365 final rule, 91/91/91/92-day quarter boundaries, and shared T1 first-fill start for all three single-lookback runs.
- [ ] Implement the minimal pure domain code with BigInt arithmetic; add only additive v3 policy constants and policy documentation.
- [ ] Run `npx vitest run tests/financial/directional-signal-v3.test.ts`; expect all v3 domain fixtures to pass.

### Task 2: Hash-pinned warm-up request plan and owner-run acquisition

**Files:** Create `src/domain/futures/btc-trend-v3-warmup-plan.ts`, `scripts/plan-directional-signal-v3-warmup.ts`, `scripts/acquire-directional-signal-v3-warmup.ts`; modify `package.json`; create `tests/financial/btc-trend-v3-warmup-plan.test.ts` and `tests/financial/btc-trend-v3-warmup-acquisition.test.ts`.

**Interfaces:** Export `buildBtcTrendV3WarmupPlan(activationHourUtc): { activationHourUtc, firstSignalTimeUtc, fromUtc, toUtc, plannedRequestCount: 121, retryAllowance: 100, totalAttemptCap: 221, requests, requestPlanSha256 }`. The plan command has no network access and prints/writes this exact plan. The acquisition command requires `--plan-sha256 <approved hash>` matching the plan file before any network call.

- [ ] Test a UTC-hour activation creates the 121 full days immediately before activation UTC midnight, 121 unique daily requests of 24 hourly candles each, 2,904 expected rows, a 100-retry allowance, and 221 total-attempt cap; verify deterministic hash; run to verify RED.
- [ ] Test invalid/non-hour activation, URL mutation, plan-hash mismatch, retry exhaustion, duplicate/missing/out-of-window candles and resumable cache reconciliation fail closed; run to verify RED.
- [ ] Implement canonical JSON plan hashing and a plan-only CLI that accepts required `--activation-hour <ISO-UTC-hour>` and writes only plan metadata under `.cache/btc-trend-v3-warmup/<planHash>/`.
- [ ] Implement owner-run acquisition using the public Kraken 1h mark endpoint, HTTPS, bounded response, 1 req/s, resumable response envelopes/progress, and the approved 121+100 cap. Reuse the existing `kraken-acquisition-retry-state` primitives. Commit no cache series.
- [ ] Test that wrong/missing approved hash issues zero requests and approved hash uses cache then respects cadence; run `npx vitest run tests/financial/btc-trend-v3-warmup-plan.test.ts tests/financial/btc-trend-v3-warmup-acquisition.test.ts`; expect all fixtures to pass. Do not execute acquisition.

### Task 3: Isolated v3 persistence, disabled migration and activation gate

**Files:** Modify `src/application/futures/shadow-store.ts` and `src/infrastructure/postgres/perp-market-repository.ts`; create `scripts/activate-directional-signal-v3.ts`; create `supabase/migrations/20261217150000_perp_shadow_v3_tables.sql`; create `tests/financial/perp-shadow-v3-migration.test.ts` and repository-focused fixtures.

**Interfaces:** Add session methods to read phase activation state, insert validated v3 warm-up bars with plan hash, append v3 decisions and hourly accounting, append phase stop/final events, and load warm-up + forward histories separately. All rows are keyed to the BTC instrument and timestamp. The activation script requires a previously fetched plan and its approved SHA, validates 2,904 complete hourly rows and the first 120-day signal anchors, inserts warm-up rows, then activates the singleton phase at the plan's next-hour boundary and stores the plan hash/row count.

- [ ] Write migration/repository tests for disabled default, separate warm-up rows, stored plan hash/count, anchor completeness, activation next-hour timestamp expression, append-only v3 records, RLS/no client grants, and no changes to v1/v2 tables; run to verify RED.
- [ ] Add the v3 phase-control row/table with `DISABLED` status, null activation and nullable warm-up plan hash/row count; add isolated warm-up bars, v3 signal/fill, hourly accounting, and phase-event tables with immutable guards and required indexes.
- [ ] Implement repository persistence and exact-boundary history reads; fail closed on missing/duplicate checkpoint marks or any missing signal anchor.
- [ ] Implement activation script validation and single-transaction persistence/activation; it must refuse a changed activation hour, wrong plan hash, missing cache response, incomplete 121-day window, or unavailable first-signal anchor.
- [ ] Run the migration/repository test files; expect fixtures to pass. Do not apply the migration to any database.

### Task 4: Tick integration and hourly checkpoint behavior

**Files:** Modify `src/application/futures/run-futures-shadow-tick.ts`; extend `tests/financial/futures-shadow-tick.test.ts`.

**Interfaces:** Add an isolated `tickInstrumentV3` phase that reads the v3 phase record, runs only when `ACTIVE`, uses existing stored Kraken marks/funding, writes v3 rows, and returns a v3 status without changing v1/v2 report values.

- [ ] Add tick tests proving disabled means no v3 data writes, enabled means BTC-only v3 processing, and ETH skips v3.
- [ ] Add a failure-isolation test proving v3 exceptions do not change successful v1/v2 reports or prevent their writes.
- [ ] Add tests for observed funding from stored data after a fetch failure, exact 90/365 boundary marks after a delayed tick, missing boundary retry behavior, and no data after the checkpoint affecting its verdict.
- [ ] Integrate the v3 tick behind persisted `ACTIVE` phase state and keep the existing hourly scheduler unchanged.
- [ ] Run `npx vitest run tests/financial/futures-shadow-tick.test.ts`; expect v1/v2 tests and new v3 cases to pass.

### Task 5: Weekly dashboard read model and presentation

**Files:** Modify `src/application/futures/futures-shadow-status.ts`, `src/infrastructure/postgres/perp-market-repository.ts`, `src/components/futures-shadow-panel.tsx`; extend `tests/financial/futures-shadow-panel.test.tsx`.

**Interfaces:** Add nullable `v3` read model with activation/status, current target and final/interim status, plus UTC-week rows containing mean/max effective exposure and weekly high-water drawdown. Keep existing view fields intact.

- [ ] Add panel tests for an absent/unactivated phase, active phase, stopped interim, final candidate/not-confirmed, and weekly metrics labels.
- [ ] Query forward-only accounting into UTC week summaries, bounded to the recent 12 weeks, and expose v3 only when its migration tables exist.
- [ ] Render BTC v3 state and weekly informational exposure/drawdown without changing v1/v2 cards or scores.
- [ ] Run `npx vitest run tests/financial/futures-shadow-panel.test.tsx`; expect all panel fixtures to pass.

### Task 6: Full verification and draft PR update

**Files:** All implementation files above; draft PR #143.

- [ ] Verify preregistration/spec/amendment SHA-256 records remain unchanged.
- [ ] Run focused v3 tests, `npm run typecheck`, `npm run lint`, and the full `npm test`; report existing unrelated failures accurately.
- [ ] Run `git diff --check`; verify no scheduler workflow or v1/v2 files/tables were changed and no migration was applied or phase activated.
- [ ] Commit and push the implementation onto `research/directional-signal-v3-shadow-pr`; update PR #143 while keeping it draft.
- [ ] Report the exact owner-run `psql` activation command with next-hour alignment and note that it should be run only after the migration is applied by the owner.
- [ ] Report the exact plan-generation command, unique request count and actual plan SHA when an activation hour is selected; do not fetch until Robert approves that exact hash.

## Revocation notice (2026-12-19)

Warm-up plan `83749fc5b42272d6aa9161db5b4442e6a9a08116209497063e643b464f2e3af9` (activation hour 2026-12-18T10:00:00Z) is revoked because that hour was missed and neither warm-up nor activation ran. The acquisition and activation commands refuse it with `WARMUP_PLAN_REVOKED`. The replacement plan for activation hour 2026-12-20T10:00:00Z is recorded in `docs/evidence/directional-signal-v3-warmup-plan-2026-12-20.md`.

Warm-up plan `0c66a2962738b79abb1d0800f378d2b1cbfe36611828cc17fb588a560f526dca` (activation hour 2026-12-17T16:00:00Z) was also revoked on 2026-12-19 for the same reason.
