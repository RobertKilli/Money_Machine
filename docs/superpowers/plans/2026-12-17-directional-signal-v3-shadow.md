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
- Pre-activation bars may initialize only the 120-day signal history; forward P&L and decision statistics start at first forward fill.

## Review Focus

- Incomplete UTC days, unavailable exact anchors, and skipped scheduled fill candles must keep the held target; test each case in Task 1.
- Future daily bars must never influence a target; test with poisoned future bars in Task 1.
- Funding-event absence and fetch failure must not hide an observed event already in storage; verify observed-precedence and flagged fallback in Tasks 1 and 2.
- A delayed hourly runner must evaluate the exact checkpoint mark and never substitute a later mark; test in Tasks 1 and 3.
- A v3 storage, funding, or accounting error must not change v1/v2 status, outcomes, or rows; test in Task 3.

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

### Task 2: Isolated v3 persistence and disabled migration

**Files:** Modify `src/application/futures/shadow-store.ts` and `src/infrastructure/postgres/perp-market-repository.ts`; create `supabase/migrations/20261217150000_perp_shadow_v3_tables.sql`; create `tests/financial/perp-shadow-v3-migration.test.ts` and repository-focused fixtures.

**Interfaces:** Add session methods to read phase activation state, append v3 decisions and hourly accounting, append phase stop/final events, and load v3 history for the pure evaluator/status query. All rows are keyed to the BTC instrument and timestamp.

- [ ] Write migration/repository tests for disabled default, activation next-hour timestamp expression, append-only v3 records, RLS/no client grants, and no changes to v1/v2 tables; run to verify RED.
- [ ] Add the v3 phase-control row/table with `DISABLED` status and null activation; add isolated v3 signal/fill, hourly accounting, and phase-event tables with immutable guards and required indexes.
- [ ] Implement repository persistence and exact-boundary history reads; fail closed on missing/duplicate checkpoint marks.
- [ ] Run the migration/repository test files; expect fixtures to pass. Do not apply the migration to any database.

### Task 3: Tick integration and hourly checkpoint behavior

**Files:** Modify `src/application/futures/run-futures-shadow-tick.ts`; extend `tests/financial/futures-shadow-tick.test.ts`.

**Interfaces:** Add an isolated `tickInstrumentV3` phase that reads the v3 phase record, runs only when `ACTIVE`, uses existing stored Kraken marks/funding, writes v3 rows, and returns a v3 status without changing v1/v2 report values.

- [ ] Add tick tests proving disabled means no v3 data writes, enabled means BTC-only v3 processing, and ETH skips v3.
- [ ] Add a failure-isolation test proving v3 exceptions do not change successful v1/v2 reports or prevent their writes.
- [ ] Add tests for observed funding from stored data after a fetch failure, exact 90/365 boundary marks after a delayed tick, missing boundary retry behavior, and no data after the checkpoint affecting its verdict.
- [ ] Integrate the v3 tick behind persisted `ACTIVE` phase state and keep the existing hourly scheduler unchanged.
- [ ] Run `npx vitest run tests/financial/futures-shadow-tick.test.ts`; expect v1/v2 tests and new v3 cases to pass.

### Task 4: Weekly dashboard read model and presentation

**Files:** Modify `src/application/futures/futures-shadow-status.ts`, `src/infrastructure/postgres/perp-market-repository.ts`, `src/components/futures-shadow-panel.tsx`; extend `tests/financial/futures-shadow-panel.test.tsx`.

**Interfaces:** Add nullable `v3` read model with activation/status, current target and final/interim status, plus UTC-week rows containing mean/max effective exposure and weekly high-water drawdown. Keep existing view fields intact.

- [ ] Add panel tests for an absent/unactivated phase, active phase, stopped interim, final candidate/not-confirmed, and weekly metrics labels.
- [ ] Query forward-only accounting into UTC week summaries, bounded to the recent 12 weeks, and expose v3 only when its migration tables exist.
- [ ] Render BTC v3 state and weekly informational exposure/drawdown without changing v1/v2 cards or scores.
- [ ] Run `npx vitest run tests/financial/futures-shadow-panel.test.tsx`; expect all panel fixtures to pass.

### Task 5: Full verification and draft PR update

**Files:** All implementation files above; draft PR #143.

- [ ] Verify preregistration/spec/amendment SHA-256 records remain unchanged.
- [ ] Run focused v3 tests, `npm run typecheck`, `npm run lint`, and the full `npm test`; report existing unrelated failures accurately.
- [ ] Run `git diff --check`; verify no scheduler workflow or v1/v2 files/tables were changed and no migration was applied or phase activated.
- [ ] Commit and push the implementation onto `research/directional-signal-v3-shadow-pr`; update PR #143 while keeping it draft.
- [ ] Report the exact owner-run `psql` activation command with next-hour alignment and note that it should be run only after the migration is applied by the owner.
