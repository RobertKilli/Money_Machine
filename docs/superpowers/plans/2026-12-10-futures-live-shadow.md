# Futures Live Shadow and Dashboard Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run the F1 shadow predictor hourly on real Kraken Derivatives public data (BTC/ETH mark 1h candles + funding), store bars, funding, predictions and scores, and show them on `/dashboard/futures` with a Nybegynner/Avansert switch.

**Architecture:** Pure parsers (application) → small allowlisted HTTPS transport (infrastructure) → PostgreSQL repository → a tick orchestrator with injected source/repository → CLI script + gated GitHub Actions schedule. A server read model feeds an API route and a client panel.

**Tech Stack:** TypeScript, Vitest, `postgres`, Node `https`, Next.js App Router, Tailwind.

**Spec:** `docs/superpowers/specs/2026-12-10-futures-live-shadow-design.md`.

## Global Constraints

- PAPER/SHADOW only: no positions, no order endpoints, no keys, no accounts.
- Hosts/paths allowlist: `futures.kraken.com` + `/api/charts/v1/mark/{PF_XBTUSD|PF_ETHUSD}/1h` and `/derivatives/api/v3/historical-funding-rates`. GET only; connect 2 s, total 5 s, 256 KiB cap, ≥ 1 s between calls.
- Time rule: candle `time` = open time; accepted only if `time % 3_600_000 = 0` and `time + 3_600_000 ≤ fetchedAt − 60_000`.
- BigInt for prices/rates; close price to atoms at scale 2 rounding FLOOR; funding ppm rounded toward zero.
- Predictions use the series cut at the decision bar with `availableAt = closeTime + 60_000`; `LIVE` iff `fetchedAt − closeTime ≤ 2 h`, else `BACKFILL`; the gate counts `LIVE` only.
- Nothing runs against Kraken or the hosted DB until Robert says yes; the schedule is gated by `MM_FUTURES_SHADOW_ENABLED` and `MM_FUTURES_SHADOW_APPROVED`; the CLI refuses without `FUTURES_SHADOW_RUNTIME=AUTHORIZED`.
- Copy never presents predictions as profit, advice or forecast; the newbie view states it is a simulation and leveraged futures can lose fast.

## Review Focus

1. The newest (still open) candle in a response → never stored.
2. A response with a missing hour in the middle → stored bars stop at the gap for prediction purposes; no prediction spans it.
3. A re-fetched bar with a different close than the stored one → run stops with `MARKET_DATA_REVISION`, nothing overwritten.
4. First run with 72 h of history → predictions marked `BACKFILL` and the gate count stays 0.
5. The dashboard with no data yet → clear empty state in both views, no crash.

---

### Task 1: Parsers `kraken-perp-public/v1`

**Files:** Create `src/application/futures/kraken-perp-parser.ts`; Test `tests/financial/futures-kraken-perp-parser.test.ts`.

**Produces:**
- `KRAKEN_PERP_SYMBOLS: Readonly<Record<DirectionalInstrumentId, "PF_XBTUSD" | "PF_ETHUSD">>`
- `parseSignedDecimal(value: unknown): { coefficient: bigint; scale: number; original: string } | null` (≤ 18 decimals, no exponent)
- `parseKrakenMarkCandles(json: unknown, input: { instrumentId; fetchedAt: number }): { status: "OK"; bars: readonly StoredMarkBar[]; droppedUnclosed: number } | { status: "INVALID"; reason: string }` where `StoredMarkBar = { instrumentId; openTime; closeTime; closePriceAtoms: bigint; priceScale: 2; closeOriginal: string; availableAt: number /* fetchedAt */ }`, ascending, unique; misaligned `time` → `INVALID`.
- `parseKrakenFundingRates(json, input): { status: "OK"; events: readonly FundingEvent[] } | { status: "UNAVAILABLE"; reason } | { status: "INVALID"; reason }` — `ratePpm` = relativeFundingRate × 10^6 toward zero; `fundingTime` = timestamp + spacing; non-constant spacing → `UNAVAILABLE`; `result !== "success"` → `INVALID`.

- [ ] Tests: golden candle JSON (3 closed + 1 open) → 3 bars, `droppedUnclosed: 1`, closes `"100123.456"` → `10012345n`; misaligned time → INVALID; non-string close → INVALID; duplicates → INVALID; funding hourly with `"-0.0000125"` → `-12n` ppm and `fundingTime = ts + 1h`; mixed spacing → UNAVAILABLE; `"1e-5"` rejected.
- [ ] RED → implement → GREEN → commit `feat(futures): Kraken perp public data parsers`.

### Task 2: Transport

**Files:** Create `src/infrastructure/futures/kraken-perp-transport.ts`; Test `tests/financial/futures-kraken-perp-transport.test.ts`.

**Produces:** `createKrakenPerpSource(deps?: { requester?: Requester; now?: () => number; sleep?: (ms) => Promise<void> }): KrakenPerpSource` with `fetchMarkCandles(instrumentId, fromSeconds, toSeconds)` and `fetchFundingRates(instrumentId)` returning `{ status: "OK"; json: unknown; fetchedAt: number } | { status: "FAILED"; reason: "HTTP_STATUS" | "TIMEOUT" | "RESPONSE_TOO_LARGE" | "CONTENT_TYPE_INVALID" | "JSON_INVALID" | "NETWORK_ERROR" }`; default requester uses `node:https` with the caps; enforces min interval via `sleep`.

- [ ] Tests with a fake requester: exact host/path/query built; non-200 → HTTP_STATUS; body over cap → RESPONSE_TOO_LARGE; `text/html` → CONTENT_TYPE_INVALID; bad JSON; min interval sleeps between two calls; unknown instrument throws.
- [ ] RED → implement → GREEN → commit `feat(futures): allowlisted Kraken perp transport`.

### Task 3: Migration and repository

**Files:** Create `supabase/migrations/20261210180000_perp_market_data.sql`, `src/infrastructure/postgres/perp-market-repository.ts`; extend `tests/integration/perp-paper.test.ts` (new describe) and the runner's case list.

**Schema:** tables from design §6.3 (`perp_market_bars`, `perp_funding_rates`, `perp_shadow_runs`, `perp_shadow_predictions` with `mode`, `perp_shadow_scores`), append-only triggers, RLS enabled with no client grants (`revoke all from anon, authenticated`).

**Produces:** `PerpMarketRepository` with `withRunLock<T>(fn: (tx) => Promise<T>)` (`pg_advisory_xact_lock(hashtext('perp-shadow-tick'))`), `insertBars(tx, bars)` (conflict with different close → `MARKET_DATA_REVISION`), `insertFunding(tx, events)`, `loadBars(tx, instrumentId, sinceOpenTime)`, `loadFunding(tx, instrumentId, since)`, `predictedCloseTimes(tx, instrumentId)`, `insertPrediction(tx, prediction, mode, runId)`, `unscoredPredictions(tx, instrumentId)`, `insertScore(tx, scored)`, `startRun(tx)` / `finishRun(tx, runId, outcome, status)`, `loadShadowStatus(): FuturesShadowStatusReadModel` (Task 5 type).

- [ ] Tests: insert bars twice idempotent; different close → MARKET_DATA_REVISION; prediction primary key prevents duplicates; update rejected (append-only); anon/authenticated cannot select.
- [ ] RED → implement → GREEN (local task-owned DB) → commit `feat(futures): market data and shadow persistence`.

### Task 4: Tick orchestrator, CLI and schedule

**Files:** Create `src/application/futures/run-futures-shadow-tick.ts`, `scripts/run-futures-shadow-tick.ts`, `.github/workflows/futures-shadow-schedule.yml`; `package.json` script `futures:shadow-tick`; Test `tests/financial/futures-shadow-tick.test.ts`.

**Produces:** `runFuturesShadowTick(deps: { source: KrakenPerpSource; store: ShadowStore; now: () => number; instruments: readonly DirectionalInstrumentId[] }): Promise<TickReport>` where `ShadowStore` is the repository subset above (in-memory fake in tests). Per instrument: fetch last 72 h → parse → insert → load stored bars (last 200 h) → longest contiguous run ending at the latest bar → for each bar in it without a prediction and with ≥ 48 earlier contiguous bars: cut series, re-stamp `availableAt = closeTime + 60_000`, `predictDirection`, mode by fetch age → insert; then score unscored predictions with `scorePrediction` on the re-stamped series and stored funding. Any parse/transport failure for an instrument → that instrument `FAILED`, others continue; run outcome `PARTIAL`/`FAILED`/`OK`.

- [ ] Tests: first run with 72 bars → 24 BACKFILL predictions, 0 LIVE; second run one hour later with one new bar → 1 LIVE; rerun with no new data → no new rows; gap in the middle → no prediction across it; open candle never stored; revision stops the instrument; scores written after horizon.
- [ ] Workflow: hourly at minute 7, `if` requires schedule/dispatch on main and both vars `true`; env `DATABASE_URL: ${{ secrets.MM_PAPER_DATABASE_URL }}`, `FUTURES_SHADOW_RUNTIME: AUTHORIZED`; timeout 5 min; concurrency group.
- [ ] RED → implement → GREEN → commit `feat(futures): hourly shadow tick, CLI and gated schedule`.

### Task 5: Read model, API route, page and panel

**Files:** Create `src/application/futures/futures-shadow-status.ts`, `src/app/api/dashboard/futures-shadow/route.ts`, `src/app/dashboard/futures/page.tsx`, `src/components/futures-shadow-panel.tsx`; Modify `src/app/dashboard/page.tsx` and `src/app/dashboard/paper/page.tsx` (link), `vitest.config.ts` (include the panel test); Test `tests/financial/futures-shadow-panel.test.tsx`.

**Produces:** `FuturesShadowStatusReadModel = { mode: "SHADOW"; generatedAt: string; lastRun: null | { startedAt; finishedAt; outcome }; instruments: readonly { instrumentId; latestMark: null | { priceAtoms: string; priceScale: number; openTime: string; fetchedAt: string }; freshness: "FRESH" | "STALE" | "NONE"; latestPrediction: null | PredictionView; recent: readonly PredictionView[] (≤ 24); scoreboardLive: ScoreboardView; scoreboardAll: ScoreboardView }[] }` (all money/bps as strings). `FuturesShadowPanel({ initial?: FuturesShadowStatusReadModel })` with view switch persisted in localStorage key `mm.futures.view` (try/catch, default `NYBEGYNNER`), pure helpers `newbieSentence(view)` and `gateProgress(view)`.

- [ ] Tests: empty model renders the empty state in both views; newbie markup contains "simulering" and the risk sentence and no "bps"; advanced markup contains reason code, `bps`, and `n / 300`; `JSON.stringify` of a projected model works; route returns 401 without a user.
- [ ] RED → implement → GREEN; `npm run typecheck && npm run lint && npm test && npm run build`; commit `feat(futures): futures dashboard with newbie and advanced views`; push `feat/futures-live-shadow`; open PR.
