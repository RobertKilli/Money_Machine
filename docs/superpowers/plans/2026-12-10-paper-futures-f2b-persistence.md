# Paper Futures F2b-1 (persistence) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Store PAPER perpetual-futures accounts and simulator results in PostgreSQL: a `PERP_FUTURES` USD account kind with its ledger accounts, the four `SIMULATED_PERP_*` journal types, append-only position/close/rejection records, an atomic idempotent repository write of an offline replay, a rebuild that reproduces the in-memory state, and an owner-scoped read model for a later dashboard.

**Architecture:** One new migration, one repository in `src/infrastructure/postgres/perp-paper-repository.ts`, one integration test file run by the existing task-owned PostgreSQL runner. The repository persists `runPerpPaperReplay` output inside one transaction with the account row locked. No worker, schedule, UI, hosted migration or network call.

**Tech Stack:** PostgreSQL 17 (Supabase), `postgres` npm client, Vitest integration config.

**Spec:** `docs/superpowers/specs/2026-12-10-paper-futures-long-short-design.md` §7.2, §7.6, §7.8 (Linear ROB-204).

**Out of this plan:** dashboard UI (F2b-2), any worker or schedule (F3, needs an approved data source), applying the migration to the hosted project (needs Robert's explicit go-ahead), real instrument values.

## Global Constraints

- `PERP_FUTURES` accounts are `PAPER` and `USD` only; a spot standing paper policy can never target one, and perp journal types can only be written to one.
- Ledger stays authoritative and append-only; every journal balances (existing deferred trigger); numeric atoms only, no floats.
- Every write is idempotent by `(financial_account_id, idempotency_key)` with a 64-hex request hash; same key + different hash → `IDEMPOTENCY_CONFLICT`, no writes.
- A replay can only be persisted into an empty `PERP_FUTURES` account (no prior ledger transactions) or as an exact replay of the run already stored.
- Owner-only reads via RLS (`authenticated` select where the account owner is `auth.uid()`); `anon` gets nothing.
- Integration tests run only against a task-owned local database (`assertTaskOwnedLocalDatabase`).

## Review Focus

1. Two concurrent persists of the same run → exactly one stored, the other returns the stored run.
2. A failure in the middle of the write (injected) → no ledger, position or run rows remain.
3. Updating `product_kind` after creation, or a perp journal on a SPOT account → rejected by the database.
4. A replay with zero trades (no signal) → stored with only the deposit journal and an empty read model, not an error.
5. Another owner reading the status or the tables → sees nothing.

---

### Task 1: Migration

**Files:** Create `supabase/migrations/20261210120000_perp_paper_persistence.sql`; Create `tests/integration/perp-paper.test.ts` (schema cases); Modify `scripts/run-standing-paper-postgres-test.mjs` (also run `tests/integration/perp-paper.test.ts`; add its case names to the required list).

**Schema decisions:**
- `create type public.financial_account_product as enum ('SPOT', 'PERP_FUTURES')`; `financial_accounts.product_kind ... not null default 'SPOT'` with check `product_kind = 'SPOT' or (mode = 'PAPER' and base_currency_code = 'USD')`; trigger rejecting any update of `product_kind` (`PRODUCT_KIND_IMMUTABLE`); partial unique index: one `PERP_FUTURES` account per owner.
- `alter type public.ledger_transaction_type add value if not exists` for `SIMULATED_PERP_OPEN`, `SIMULATED_PERP_CLOSE`, `SIMULATED_PERP_FUNDING`, `SIMULATED_PERP_LIQUIDATION`.
- `create or replace function public.create_default_ledger_accounts()`: unchanged for SPOT; for `PERP_FUTURES` also inserts `PERP_MARGIN_POSTED` (ASSET/DEBIT), `PERP_REALIZED_PNL` (INCOME/CREDIT), `PERP_FEES`, `PERP_FUNDING`, `PERP_LIQUIDATION_FEES` (EXPENSE/DEBIT), all MONEY in the account currency. Keep `set search_path = ''` and schema-qualified names.
- Guards (before insert triggers): `standing_paper_policies` requires a SPOT account (`STANDING_PAPER_REQUIRES_SPOT_ACCOUNT`); `ledger_transactions` with a `SIMULATED_PERP_*` type requires a PERP_FUTURES account (`PERP_JOURNAL_REQUIRES_PERP_ACCOUNT`), and SPOT settlement types require SPOT.
- Tables (all with `financial_account_id` FK, append-only via `public.standing_paper_append_only()`, RLS owner read, `revoke all from anon, authenticated; grant select to authenticated`):
  - `perp_paper_runs(id uuid pk, financial_account_id, idempotency_record_id unique fk, idempotency_key, request_hash char(64), policy_versions jsonb, starting_cash_minor numeric(38,0) > 0, leverage int 1..3, instrument_id text, bar_count int > 0, first_bar_at, last_bar_at timestamptz, summary jsonb, recorded_at, unique(financial_account_id, idempotency_key))`
  - `perp_paper_positions(financial_account_id, position_id text, run_id fk, instrument_id, side text LONG|SHORT, quantity_atoms > 0, quantity_scale, entry_price_atoms > 0, price_scale, leverage 1..3, margin_minor > 0, open_fee_minor > 0, stop_price_atoms > 0, liquidation_price_atoms > 0, opened_at, open_ledger_transaction_id fk unique, primary key(financial_account_id, position_id))`
  - `perp_paper_position_closes(financial_account_id, position_id, reason HORIZON|STOP|LIQUIDATION, close_mark_atoms > 0, closed_at, funding_minor numeric, net_minor numeric, close_ledger_transaction_id fk unique, primary key(financial_account_id, position_id), fk to positions)`
  - `perp_paper_funding_postings(financial_account_id, position_id, funding_at, amount_minor numeric <> 0, ledger_transaction_id fk unique, primary key(financial_account_id, position_id, funding_at))`
  - `perp_paper_rejections(run_id fk, decided_at, side, codes text[] non-empty, primary key(run_id, decided_at))`

- [ ] **Step 1:** Write schema tests: a PERP account gets the 7 ledger accounts; `PERP_FUTURES` with NOK or SIMULATION is rejected; `product_kind` update rejected; second PERP account for one owner rejected; standing paper policy on a PERP account rejected; `SIMULATED_PERP_OPEN` on a SPOT account rejected; updating a `perp_paper_positions` row rejected; `authenticated` role with another `request.jwt.claim.sub` sees no rows (Review Focus 3, 5).
- [ ] **Step 2:** Run locally (task-owned DB, all migrations) → FAIL (migration missing).
- [ ] **Step 3:** Write the migration; wire the runner.
- [ ] **Step 4:** Apply all migrations to a fresh local DB → no error; run the file → PASS; the existing standing paper integration file still passes.
- [ ] **Step 5:** Commit `feat(futures): perp paper persistence schema (ROB-204)`.

### Task 2: Repository write

**Files:** Create `src/infrastructure/postgres/perp-paper-repository.ts`; extend `tests/integration/perp-paper.test.ts`.

**Interfaces — Produces:**
- `class PerpPaperRepository { constructor(databaseUrl: string); close(): Promise<void> }`
- `createOwnedPerpPaperAccount(actorId: string): Promise<{ financialAccountId: string; created: boolean }>` — returns the existing one if present (concurrent-safe via the unique index + `on conflict do nothing` then select).
- `persistReplayRun(input: { actorId: string; financialAccountId: string; idempotencyKey: string; replay: PerpPaperReplayInput }): Promise<{ runId: string; replayed: boolean; summary: PerpPaperSummary }>` — runs `runPerpPaperReplay` itself (the caller cannot hand in results); request hash = sha256 of canonical JSON of the input (bars, funding, leverage, starting cash, policy versions); in one transaction: lock the account row, check owner/PAPER/PERP/ACTIVE (`PERP_ACCOUNT_NOT_ELIGIBLE`), idempotency lookup, require an empty ledger (`PERP_ACCOUNT_NOT_EMPTY`), insert idempotency record, run row, all journals (new uuid per journal; domain account ids mapped by code), positions, closes, funding postings, rejections, one `audit_events` row (`SUCCEEDED`, ledger id of the deposit).
- Test-only failure injection: optional `failAfter?: "JOURNALS" | "POSITIONS"` on the input, rejected unless `process.env.MONEY_MACHINE_INTEGRATION_TEST === "1"`.

- [ ] **Step 1:** Tests: persists the crash fixture (from `tests/financial/perp-paper-replay.test.ts` generators) and the cash, margin and fee balances in SQL equal the in-memory projection; same key + same input → `replayed: true`, no new rows; same key + other input → `IDEMPOTENCY_CONFLICT`; second different key on a non-empty account → `PERP_ACCOUNT_NOT_EMPTY`; foreign owner → `PERP_ACCOUNT_NOT_ELIGIBLE`; two concurrent persists → one run (Review Focus 1); injected failure → zero rows in every perp table and ledger (Review Focus 2); flat series with no trades → stored with one journal (Review Focus 4); concurrent `createOwnedPerpPaperAccount` → one account.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS. **Step 5:** Commit `feat(futures): perp paper repository write (ROB-204)`.

### Task 3: Rebuild and owner read model

**Files:** Modify `src/infrastructure/postgres/perp-paper-repository.ts`; extend the integration test; Create `src/application/futures/perp-paper-status.ts` (read-model types).

**Interfaces — Produces:**
- `rebuildPerpAccountState(financialAccountId: string): Promise<PerpAccountState>` — journals mapped back to domain ids/types (`createPerpLedgerAccounts` ids), open positions (no close row), closed records.
- `loadOwnedPerpPaperStatus(actorId: string): Promise<PerpPaperStatusReadModel>` where `PerpPaperStatusReadModel = { account: null | { financialAccountId; cashMinor: string; marginPostedMinor: string; realizedPnlMinor: string; feesMinor: string; fundingMinor: string; liquidationFeesMinor: string; openPositions: readonly {...}[]; recentCloses: readonly {...}[] (latest 50); latestRun: null | { runId; recordedAt; summary } } }` — money as decimal strings, labelled PAPER.

- [ ] **Step 1:** Tests: rebuilt state's open positions and closed records equal the in-memory replay's; ledger balances from the rebuilt journals equal SQL sums; status for the owner shows the persisted run; another owner gets `account: null` (Review Focus 5); `recentCloses` is capped at 50.
- [ ] **Step 2:** Run → FAIL. **Step 3:** Implement. **Step 4:** Run → PASS; `npm run typecheck && npm run lint && npm test`. **Step 5:** Commit `feat(futures): perp paper rebuild and owner status read model (ROB-204)`; update `docs/FUTURES_PAPER_SIMULATOR.md` (persistence section; hosted migration not applied); push `feat/paper-futures-f2b-persistence`; open PR referencing ROB-204.
