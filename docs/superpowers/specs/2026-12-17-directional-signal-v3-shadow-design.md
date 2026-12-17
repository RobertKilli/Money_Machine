# directional-signal/v3 — BTC trend forward shadow design

Status: APPROVED — Robert, 2026-12-17. Design only; implementation is authorized on a separate branch and activation remains disabled pending an owner-run activation command.

## Intent

Run the preregistered BTC T1 trend rule as a forward-only, read-only shadow track after its offline candidate result. Measure whether the registered result repeats on unseen data while keeping v1 and v2 operational and unchanged. `PAPER_ONLY` remains on; no orders, account access, real positions, or execution are introduced.

## Registered behavior

- Instrument: `BTC-USD-PERP` / Kraken `PF_XBTUSD` only.
- Use the exact T1 target from the approved study: the mean of the 20-, 60-, and 120-calendar-day close-to-close direction signals, producing targets of −1, −1/3, +1/3, or +1 of one fixed BTC quantity. Use exact UTC daily anchors; an unavailable signal day or required anchor holds the current target. Start flat until the first complete 120-day signal window. A missing 01:00Z scheduled fill candle skips that update.
- A signal becomes available at 00:00Z after the previous UTC day's 23:00Z hourly candle closes. Apply it at the 01:00Z close, one hour later. Never use a future bar.
- Size one fixed BTC quantity at the first fill so its notional defines fixed initial capital. Hold that quantity constant as price changes; trade only when the target changes. The benchmark buys and holds the same quantity from the same first fill.
- Reuse `directional-cost/v2` at 13 bps per side, charged on absolute traded quantity, including final close. Apply observed funding to the position held during each hourly interval. If an hourly funding event is present, use it and do not substitute fallback; if it is absent, apply the existing v2 fallback of 13 ppm for that slot and mark it as fallback in evidence.
- Use Amendment 1 accounting on forward observations only: fixed-capital simple annualised return; sample SD of full daily net returns × √365; annual return/volatility; and hourly net-equity maximum drawdown including unrealised P&L. Do not use offline study observations in forward calculations.
- **90-day interim check (stop-only):** at activation + 90 days, if hourly net-equity maximum drawdown is greater than 50% of fixed initial capital, or net return is below −20%, stop v3 as `NOT_CONFIRMED`. A good interim result is not a pass and never ends the test early.
- **Final verdict:** evaluate exactly at activation + 365 days, with no extension. v3 is a forward candidate only if all conditions hold: simple annualised net return > 4%; return/volatility above matched buy-and-hold; maximum drawdown below matched buy-and-hold; positive net return in at least two of four fixed forward quarters; and positive net return in at least two of the three forward-only single-lookback runs (20, 60, 120 days). Otherwise record `NOT_CONFIRMED`.
- Fixed forward quarters are Q1 `[activation, activation + 91 days)`, Q2 `[+91d, +182d)`, Q3 `[+182d, +273d)`, and Q4 `[+273d, +365d]`; the final interval ends at day 365. Quarter returns are measured against fixed initial capital, without compounding position size. The final check uses the complete activation-to-day-365 forward window.
- Dashboard weekly information for the forward period: mean and maximum effective exposure (`abs(position notional) / fixed initial capital`) and the week's largest hourly mark-to-market drawdown from the running equity high-water mark. Label these summaries informational; they do not change the decision rule.
- Dashboard weekly information for the forward period: mean and maximum effective exposure (`abs(position notional) / fixed initial capital`) and the week's largest hourly mark-to-market drawdown from the running equity high-water mark. Label these summaries informational; they do not change the decision rule.

## Isolation and activation

The hourly runner continues to run v1 and v2 with their present inputs, outputs, and scoring. v3 runs as an independently reported BTC-only phase; a v3 error must not block or rewrite v1/v2 results. It uses the existing public Kraken hourly mark/funding fetch and persisted market-data rows. Persist a separate v3 phase activation time, signal/fill/accounting observations, and hourly equity path in append-only v3 tables; compute weekly dashboard summaries from that forward-only path. A new phase row is disabled and has no activation timestamp until an explicit owner-controlled activation after approval. The implementation and migration must not enable the scheduler gates, apply the migration, or activate the phase. Existing pre-activation hourly bars may supply the registered 120-day signal warm-up only; all positions, P&L, funding, benchmark returns, and decision metrics start at activation/first forward fill.

## Approaches considered

1. Reuse v1/v2 prediction and score tables. Rejected because a continuously held fractional target, changing position quantity, funding stream, and hourly equity/drawdown are different records from fixed-horizon direction scores.
2. Add an isolated v3 phase and append-only accounting tables, then expose read-only weekly summaries in the existing futures dashboard. Selected because it supports a persistent position and auditable equity path without changing v1/v2 data or gates.
3. Add a second scheduled workflow. Rejected because the existing hourly futures-shadow workflow already fetches and stores the needed BTC marks and funding; a second schedule would duplicate requests and complicate activation.

## Exact implementation file scope

Expected changes after approval:

- Create `src/domain/futures/directional-signal-v3.ts` for the exact T1 daily signal and forward accounting rules; extend `src/domain/futures/policies.ts` only to register the additive v3 version/cost reference.
- Modify `src/application/futures/shadow-store.ts` and `src/application/futures/run-futures-shadow-tick.ts` to store and run the separately gated v3 phase alongside v1/v2, with isolated failure reporting.
- Modify `src/application/futures/futures-shadow-status.ts`, `src/infrastructure/postgres/perp-market-repository.ts`, and `src/components/futures-shadow-panel.tsx` to read and display v3's BTC status and weekly informational summaries.
- Extend `docs/FINANCIAL_POLICIES.md` with the additive v3 policy entry, without editing v1/v2 policy text.
- Create `supabase/migrations/20261217150000_perp_shadow_v3_tables.sql` with a disabled phase-control row/table and append-only v3 signal/fill and hourly accounting tables, indexes, immutable guards, RLS, and no client grants. This is the only database migration proposed; it is additive and does not alter v1/v2 tables.
- Add fixture tests in `tests/financial/directional-signal-v3.test.ts`, extend `tests/financial/futures-shadow-tick.test.ts`, add persistence/migration coverage in `tests/financial/perp-shadow-v3-migration.test.ts`, and extend `tests/financial/futures-shadow-panel.test.tsx`.

No scheduler file is expected to change: keep `.github/workflows/futures-shadow-schedule.yml` and the existing `supabase/migrations/20261211050000_futures_shadow_dispatch_clock.sql` pg_cron schedule as-is. They continue to invoke the single hourly tick; the persisted v3 phase must remain disabled until separately activated. No scheduler gate or production database is changed by this design.

## Non-goals and boundaries

- Do not change v1/v2 signal code, input hashes, prediction/score tables, scoring behavior, dashboards, or decision history.
- Do not alter `directional-cost/v2`, enable unattended execution, add orders/execution integrations, or claim trading performance.
- Do not backfill pre-activation positions, P&L, funding, benchmark returns, or candidate metrics into the forward decision window. Pre-activation bars are permitted only for the 120-day signal warm-up.

## Builder calls after approval

The builder may choose the precise v3 SQL column types and weekly summary labels. After the migration is applied by the owner, activate the prepared phase with `psql "$DATABASE_URL" -v ON_ERROR_STOP=1 -c "UPDATE public.perp_shadow_v3_phase SET status = 'ACTIVE', activated_at = clock_timestamp() WHERE phase_key = 'btc-trend-t1' AND status = 'DISABLED' AND activated_at IS NULL RETURNING activated_at;"`. This command must update exactly one row and return its activation timestamp; otherwise do not start the phase. The builder must preserve the rules and file scope above; any required scope change or uncovered result-affecting rule returns for owner review before implementation.
