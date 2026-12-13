# Perp mark-price monitor Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Record one exact mark price per minute for BTC-USD-PERP and ETH-USD-PERP outside GitHub Actions, and report plainly when that data is missing or stale.

**Architecture:** A pure tick runner (application layer) fetches the last 10 closed one-minute mark candles per instrument through the existing Kraken parser, and inserts them idempotently. A Supabase Edge Function (a generated single-file bundle of the tested code) runs the tick; a pg_cron job calls it each minute through pg_net with a Vault secret. A health read model feeds the advanced futures view. Nothing is activated by this plan: the migration, the deploy, the Vault secret and the cron job each need the owner's separate yes.

**Tech Stack:** TypeScript, Vitest, `postgres` client, Supabase Edge Functions (Deno), esbuild, pg_cron/pg_net, Postgres.

**Spec:** `docs/superpowers/specs/2026-12-13-perp-mark-monitor-design.md`

## Global Constraints

- PAPER only. Public Kraken data only: no keys, no private endpoints, no order or execution path. Host `futures.kraken.com`.
- Money/price never as JS `number`: price is `bigint` atoms, `priceScale` 2 (cents), floored exactly as `parseKrakenMinuteMark` already does.
- Instruments: only `BTC-USD-PERP` (`PF_XBTUSD`) and `ETH-USD-PERP` (`PF_ETHUSD`).
- Lookback: 10 closed one-minute candles per run. `STALE` when the newest tick closed more than 3 minutes ago (`ageMs > 180000`).
- Never fill a missing minute forward or interpolate. A missing minute stays missing.
- Append-only table, RLS on, `anon`/`authenticated` revoked, same pattern as `20261210180000_perp_market_data.sql`.
- The cron job is created only by a separate migration file that is applied only after the owner says yes. Never run `supabase db push`; hosted apply goes through `execute_sql` plus exactly one `supabase_migrations.schema_migrations` row.
- The Vault secret `mark_monitor_secret` is typed by the owner. The assistant never reads, prints or handles it.
- Newbie copy must not promise money; copy changes here are limited to the advanced view.

## Review Focus

- A Kraken minute that is still open, absent or from the future is never stored (Task 2 test `skips the open minute and absent minutes`).
- A duplicate minute candle or a non-positive price stores nothing for that minute and is reported INVALID (Task 2 test `reports invalid minutes without storing them`).
- A call with a missing or wrong secret, or an unset Vault secret, gets 401/503 with no Kraken call and no DB write (Task 4 tests).
- One instrument failing must not block the other; two overlapping invocations in the same minute are harmless (Task 2 test `one failing instrument does not stop the other`; Task 3 test `insert is idempotent`).
- Freshness boundary: exactly 3 minutes old is FRESH, one millisecond more is STALE; no data at all is NO_DATA, never FRESH (Task 1 tests).

---

### Task 1: Pure monitor rules and shared JSON parser

**Files:**
- Create: `src/application/futures/kraken-json.ts`
- Modify: `src/infrastructure/futures/kraken-perp-transport.ts` (import and re-export `parseKrakenJsonText` from the new file; behaviour unchanged)
- Create: `src/domain/futures/mark-monitor.ts`
- Test: `tests/financial/futures-mark-monitor.test.ts`

**Interfaces:**
- Produces:
  - `parseKrakenJsonText(text: string): unknown` in `kraken-json.ts` (moved verbatim, no node imports).
  - `export const MARK_MONITOR_VERSION = "perp-mark-monitor/v1" as const;`
  - `export const MARK_MONITOR_LOOKBACK_MINUTES = 10;`
  - `export const MARK_STALE_AFTER_MS = 180_000;`
  - `closedMinuteOpenTimes(nowMs: number, count: number): readonly number[]` — epoch ms of the `count` most recent fully closed minutes, oldest first. The minute containing `nowMs` is open and excluded.
  - `type MarkFreshness = "FRESH" | "STALE" | "NO_DATA"`
  - `assessMarkFreshness(input: { nowMs: number; newestMinuteOpenTime: number | null }): { status: MarkFreshness; ageMs: number | null }` where age is `nowMs - (newestMinuteOpenTime + 60_000)`.
  - `countMissingMinutes(input: { nowMs: number; windowMinutes: number; presentMinuteOpenTimes: readonly number[] }): number` — closed minutes in the window with no tick.

- [ ] **Step 1: Write the failing tests** in `futures-mark-monitor.test.ts`: `closedMinuteOpenTimes(Date.UTC(2026,11,13,12,0,30_000), 3)` equals the opens of 11:57, 11:58, 11:59 (the 12:00 minute is open); exactly on a minute boundary, that new minute is also excluded; `assessMarkFreshness` is FRESH at age 180000, STALE at 180001, NO_DATA with null and `ageMs` null; `countMissingMinutes` returns 2 for a 5-minute window with 3 present.
- [ ] **Step 2: Run** `npx vitest run tests/financial/futures-mark-monitor.test.ts` — Expected: FAIL, modules not found.
- [ ] **Step 3: Implement** the move of `parseKrakenJsonText` and the functions above with integer arithmetic only.
- [ ] **Step 4: Run** that test plus `npx vitest run tests/financial/futures-kraken-perp-transport.test.ts` — Expected: PASS (transport unchanged).
- [ ] **Step 5: Commit** `feat(futures): pure mark-monitor rules and a node-free JSON parser`.

### Task 2: Tick runner

**Files:**
- Create: `src/application/futures/run-mark-monitor-tick.ts`
- Test: `tests/financial/futures-mark-monitor-tick.test.ts`

**Interfaces:**
- Consumes: `closedMinuteOpenTimes`, `MARK_MONITOR_LOOKBACK_MINUTES` (Task 1); `parseKrakenMinuteMark` and `KrakenPerpFetchResult` shape from the existing parser/transport; `DIRECTIONAL_INSTRUMENTS`, `DirectionalInstrumentId` from `@/domain/futures/policies`.
- Produces:
  - `interface MarkTick { instrumentId: DirectionalInstrumentId; minuteOpenTime: number; priceAtoms: bigint; priceScale: number }`
  - `interface MarkMonitorDeps { fetchMinuteMarks(instrumentId: DirectionalInstrumentId, fromSeconds: number, toSeconds: number): Promise<KrakenPerpFetchResult>; insertTicks(ticks: readonly MarkTick[]): Promise<number>; now(): number }`
  - `type MarkMonitorOutcome = "OK" | "PARTIAL" | "FAILED"`
  - `runMarkMonitorTick(deps: MarkMonitorDeps): Promise<{ outcome: MarkMonitorOutcome; instruments: Record<string, { status: "OK" | "FAILED"; fetched: number; inserted: number; invalid: readonly string[]; missingMinutes: number; reason?: string }> }>`

- [ ] **Step 1: Write the failing tests** with fake deps and the recorded minute fixtures style used in `futures-shadow-tick.test.ts`: `stores closed minutes exactly` (priceAtoms bigint, scale 2); `skips the open minute and absent minutes` (absent minute counted in `missingMinutes`, not stored, never filled); `reports invalid minutes without storing them` (duplicate candle → reason `MINUTE_DUPLICATE`, price 0 → `MINUTE_PRICE_INVALID`); `one failing instrument does not stop the other` (fetch FAILED for ETH → outcome PARTIAL, BTC still inserted); `all instruments failing is FAILED`; `asks Kraken for one window of 10 minutes per instrument` (single call per instrument with from = oldest closed open in seconds, to = now in seconds).
- [ ] **Step 2: Run** the test file — Expected: FAIL, module not found.
- [ ] **Step 3: Implement** `runMarkMonitorTick`: per instrument call `fetchMinuteMarks` once, then `parseKrakenMinuteMark` for each of the 10 closed minute times; collect OK marks into one `insertTicks` call per instrument; instrument errors are caught and become `FAILED` with a short code (no raw error text).
- [ ] **Step 4: Run** the test file — Expected: PASS.
- [ ] **Step 5: Commit** `feat(futures): per-minute mark monitor tick`.

### Task 3: Table, repository and health query

**Files:**
- Create: `supabase/migrations/20261213200000_perp_mark_ticks.sql`
- Create: `src/infrastructure/postgres/perp-mark-tick-repository.ts`
- Modify: `tests/integration/perp-paper.test.ts`, `scripts/run-standing-paper-postgres-test.mjs` (add the new case names to the required list)

**Interfaces:**
- Consumes: `MarkTick` (Task 2), `assessMarkFreshness`, `countMissingMinutes` (Task 1), `Sql` from `postgres`.
- Produces:
  - Table `public.perp_mark_ticks (instrument_id text check in the two ids, minute_open_time timestamptz, mark_price_atoms numeric(38,0) check > 0, price_scale integer check = 2, fetched_at timestamptz default now(), primary key (instrument_id, minute_open_time))`, append-only trigger `standing_paper_append_only`, RLS on, `anon`/`authenticated` revoked.
  - `insertMarkTicks(sql: Sql, ticks: readonly MarkTick[]): Promise<number>` — `on conflict do nothing`, returns rows actually inserted.
  - `loadMarkHealth(sql: Sql, nowMs: number): Promise<readonly { instrumentId: string; status: MarkFreshness; ageMs: number | null; missingMinutesLastHour: number; latestPriceAtoms: string | null; priceScale: number | null }[]>`

- [ ] **Step 1: Write the failing integration cases** in `perp-paper.test.ts`: `creates perp_mark_ticks closed to client roles` (RLS on, no privilege for anon/authenticated), `perp_mark_ticks is append only` (update and delete raise), `insert is idempotent` (same tick twice inserts once; returns 1 then 0), `rejects a non-positive price or a wrong instrument`, `loadMarkHealth reports FRESH, STALE and NO_DATA`.
- [ ] **Step 2: Run** `/tmp/run-local-pg-tests.sh tests/integration/perp-paper.test.ts` — Expected: the new cases FAIL (relation missing).
- [ ] **Step 3: Implement** the migration and repository; add the five case names to the required list in `run-standing-paper-postgres-test.mjs`.
- [ ] **Step 4: Run** the same command — Expected: all cases PASS, including the existing 30.
- [ ] **Step 5: Commit** `feat(futures): perp_mark_ticks table, idempotent insert and health query`.

### Task 4: Edge Function bundle

**Files:**
- Create: `scripts/edge/perp-mark-monitor.entry.ts`
- Create: `scripts/build-perp-mark-monitor.mjs`
- Create (generated, committed): `supabase/functions/perp-mark-monitor/index.ts`
- Modify: `package.json` (script `edge:build:mark-monitor`; add `esbuild` as an explicit devDependency)
- Test: `tests/financial/futures-mark-monitor-edge.test.ts`

**Interfaces:**
- Consumes: `runMarkMonitorTick` (Task 2), `parseKrakenJsonText` (Task 1), `insertMarkTicks` (Task 3).
- Produces: `handleMarkMonitorRequest(request: Request, deps: { readSecret(): Promise<string | null>; fetchMinuteMarks: MarkMonitorDeps["fetchMinuteMarks"]; insertTicks: MarkMonitorDeps["insertTicks"]; now(): number }): Promise<Response>` exported from the entry file, and `Deno.serve` wired only in the generated bundle's bottom entry. Behaviour: method must be POST; header `x-monitor-secret` compared in constant time with `readSecret()`; no secret configured → 503; wrong or missing header → 401; both without any Kraken call or insert. Body of a 200 is the tick result JSON. The real `fetchMinuteMarks` uses `fetch` with a 5 s timeout and a 256 KiB cap against `https://futures.kraken.com` only. The real `readSecret` reads `vault.decrypted_secrets` where `name = 'mark_monitor_secret'` through `SUPABASE_DB_URL`.

- [ ] **Step 1: Write the failing tests**: `rejects a missing or wrong secret with 401 and touches nothing`; `answers 503 when no secret is configured`; `rejects non-POST`; `runs a tick and returns the result for a correct secret`; `the generated bundle has no node: imports and no secrets`; `the committed bundle equals a fresh build` (build to a temp path, compare).
- [ ] **Step 2: Run** the test file — Expected: FAIL, module/build missing.
- [ ] **Step 3: Implement** the entry and the esbuild script (`platform: "neutral"`, `format: "esm"`, bundle the repo code, leave `npm:postgres` external).
- [ ] **Step 4: Run** `npm run edge:build:mark-monitor && npx vitest run tests/financial/futures-mark-monitor-edge.test.ts` — Expected: PASS.
- [ ] **Step 5: Commit** `feat(futures): perp-mark-monitor Edge Function bundle`.

### Task 5: Health in the read model and advanced view

**Files:**
- Modify: `src/application/futures/futures-shadow-status.ts`, `src/infrastructure/postgres/perp-market-repository.ts` (`loadShadowStatus` adds `markMonitor`), `src/components/futures-shadow-panel.tsx`
- Test: `tests/financial/futures-shadow-panel.test.tsx`

**Interfaces:**
- Consumes: `loadMarkHealth` (Task 3).
- Produces: `FuturesShadowStatusReadModel.markMonitor: readonly { instrumentId: string; status: "FRESH" | "STALE" | "NO_DATA"; ageSeconds: number | null; missingMinutesLastHour: number }[]`. Advanced view shows one line per instrument: `Minuttpris: FRESH, 74 s gammel, 0 minutter mangler siste time`. Newbie view is unchanged. `NO_DATA` reads `Ingen minuttpris ennå`, never green.

- [ ] **Step 1: Write the failing panel tests**: advanced view renders the three states with the exact Norwegian strings; newbie view does not render the line.
- [ ] **Step 2: Run** `npx vitest run tests/financial/futures-shadow-panel.test.tsx` — Expected: FAIL.
- [ ] **Step 3: Implement** the read-model field and the panel line.
- [ ] **Step 4: Run** the panel test and `npm run typecheck && npm run lint` — Expected: PASS, clean.
- [ ] **Step 5: Commit** `feat(futures): show mark-monitor health in the advanced view`.

### Task 6: Clock migration (not applied) and runbook

**Files:**
- Create: `supabase/migrations/20261213210000_perp_mark_monitor_clock.sql`
- Modify: `docs/FUTURES_SHADOW_PREDICTOR.md` (new "Minute monitor" section), `scripts/run-standing-paper-postgres-test.mjs`, `tests/integration/perp-paper.test.ts`

**Interfaces:**
- Produces: `public.dispatch_perp_mark_monitor() returns bigint` — `security invoker`, `set search_path = ''`, revoked from public/anon/authenticated, reads Vault `mark_monitor_secret` (missing → notice, returns null), `net.http_post` to `https://flsfallpputejojncyue.supabase.co/functions/v1/perp-mark-monitor` with header `x-monitor-secret`, body `{}`; plus `cron.schedule('perp-mark-monitor', '* * * * *', ...)` guarded by `pg_cron` existing, like `20261211050000`.

- [ ] **Step 1: Write the failing integration case** `creates the mark monitor dispatch function, closed to client roles` (function exists; anon/authenticated cannot execute; calling it without the Vault secret returns null).
- [ ] **Step 2: Run** `/tmp/run-local-pg-tests.sh tests/integration/perp-paper.test.ts` — Expected: the new case FAILS.
- [ ] **Step 3: Implement** the migration (modelled on `20261211050000_futures_shadow_dispatch_clock.sql`) and the runbook: the four owner approvals in order (apply `20261213200000`; deploy the Edge Function with `verify_jwt: false`; owner runs `select vault.create_secret('<secret>', 'mark_monitor_secret');`; apply `20261213210000`), how to check (`cron.job_run_details`, `net._http_response`, the dashboard line), and the stop command `select cron.unschedule('perp-mark-monitor');`. State that the F3 engine must refuse to open or value a position when health is not FRESH.
- [ ] **Step 4: Run** the integration command and `npm test` — Expected: all PASS.
- [ ] **Step 5: Commit** `feat(futures): minute-monitor clock migration (unapplied) and runbook`.
