# PAPER futures shadow predictor (F1)

Linear: ROB-203. Design:
[Paper futures design](superpowers/specs/2026-12-10-paper-futures-long-short-design.md).
Policies: [Financial Policies §12](FINANCIAL_POLICIES.md)
(`directional-signal/v1`, `directional-cost/v2`).

The shadow predictor says `LONG`, `SHORT` or `FLAT` for `BTC-USD-PERP` and
`ETH-USD-PERP` once per closed hourly mark-price bar, and later scores each
prediction against what the price did. It opens no positions, has no ledger
effect and is not a forecast or advice. All values are BigInt atoms or signed
basis points; every rounding is named.

## Modules

| Module | Responsibility |
| --- | --- |
| `src/domain/futures/policies.ts` | Versions, instruments, interval and parameter constants. |
| `src/domain/futures/mark-bars.ts` | `MarkBar`, `FundingEvent`; series validation (`EMPTY_SERIES`, `MIXED_INSTRUMENT`, `MIXED_PRICE_UNIT`, `INVALID_BAR_INTERVAL`, `NON_CONTIGUOUS_BARS`, `AVAILABLE_BEFORE_CLOSE`, `AVAILABILITY_OUT_OF_ORDER`); availability filter. |
| `src/domain/futures/directional-signal.ts` | `predictDirection(bars, decisionTimestamp)`: uses only bars with `availableAt <= decisionTimestamp`, returns direction, reason code, metrics and an input hash. |
| `src/domain/futures/directional-scoring.ts` | `scorePrediction(...)`: gross move (FLOOR), 26 bps round-trip cost, signed funding with an hourly fallback cost for missing funding data, net result; `PENDING` until the exit bar is available. |
| `src/domain/futures/directional-scoreboard.ts` | Hit rate, net sum, net per prediction, max drawdown, F1 gate criteria. |
| `src/application/futures/run-shadow-replay.ts` | Offline replay: validate, decide at each bar's `availableAt`, score as of `asOf`. |

## Gate

The F1 exit criteria are at least 300 scored directional predictions and a
positive net sum after fees, spread, slippage and funding. `gateCriteriaMet`
reports whether they hold; Robert decides whether the gate is passed.

## Timing (directional-scoring/v2)

The hourly job runs at about :07, and GitHub may start it later. A LIVE
prediction records when it was actually made, and it is scored from the 1-minute
mark price at that moment to the mark exactly 4 hours later. The decision delay
is shown in the advanced dashboard. The delay does not matter for a 4-hour signal
on hourly bars, but it would for leveraged positions: F3 needs minute-level mark
monitoring outside GitHub Actions before any paper position is opened.

## Scheduling

GitHub's `schedule` trigger is best effort: it skipped this job for hours on its
first night, and the paper worker's 5-minute schedule fires about twice a day. The
reliable clock is Supabase `pg_cron`. The job `futures-shadow-dispatch` runs at :01
every hour and calls GitHub's `workflow_dispatch` API for
`futures-shadow-schedule.yml` through `pg_net`. A dispatched run starts within
about a minute. The GitHub `schedule` trigger is kept as a harmless fallback: a
second run in the same hour adds nothing new.

- **Token:** a fine-grained GitHub token limited to this repository, with
  Actions read and write only, stored by the owner in Supabase Vault as
  `github_actions_dispatch_token`. It is never in the repo. Without it, the
  clock does nothing.
- **Kill switch:** set `MM_FUTURES_SHADOW_ENABLED` to anything but `true`.
  Dispatched runs are then skipped.
- **Stop the clock:** `select cron.unschedule('futures-shadow-dispatch');`
- **Check the clock:**
  `select * from cron.job_run_details order by start_time desc limit 5;`
  and `select status_code, created from net._http_response order by created desc limit 5;`
  (204 = dispatched).

## Local demo

```sh
npm run futures:shadow-demo
```

Runs the replay over 500 synthetic hourly BTC bars with synthetic funding and
prints the scoreboard. The synthetic series has trends built in, so its numbers
say nothing about real markets. It makes no network, database or scheduler call.

## Not in F1

A live data adapter (pending approval of the source in
[the data-source review](FUTURES_PERP_DATA_SOURCE_QUALIFICATION.md) and an
explicit go-ahead for a run), a stored prediction log, and a dashboard view come
in a later plan.

## Minute monitor (perp-mark-monitor/v1)

The hourly shadow job cannot watch leveraged positions. F3 needs a mark price for every
minute, so a second, separate monitor stores one exact mark price per minute per
instrument in `perp_mark_ticks`. It never opens a position and never uses a private
endpoint or a key.

- **What runs:** `pg_cron` calls the Edge Function `perp-mark-monitor` every minute
  through `pg_net`. The function fetches the last 10 closed one-minute mark candles from
  Kraken, parses them with the same exact parser as the shadow job, and inserts them with
  `on conflict do nothing`. Re-fetching 10 minutes heals gaps up to 10 minutes. A minute
  that is open, absent or invalid is never stored and never filled in.
- **Code:** `src/domain/futures/mark-monitor.ts` (rules), `src/application/futures/run-mark-monitor-tick.ts`
  (tick), `src/infrastructure/postgres/perp-mark-tick-repository.ts` (storage and health),
  `scripts/edge/*` (handler, Kraken fetch, entry). The deployed file
  `supabase/functions/perp-mark-monitor/index.ts` is generated: rebuild it with
  `npm run edge:build:mark-monitor`; a test fails if it is out of date.
- **Health:** the advanced view shows one line per instrument: `FRESH`, `STALE` (the newest
  minute closed more than 3 minutes ago) or `Ingen minuttpris ennå`, plus how many of the
  last 60 minutes are missing.
- **Rule for F3:** the paper engine must not open a position, and must not report one as
  valued, unless the newest tick is `FRESH`. Otherwise it says "no fresh price" and does nothing.

### Turning it on (four separate approvals, in this order)

1. Apply `supabase/migrations/20261213200000_perp_mark_ticks.sql` to Money_Machine.
2. Deploy the Edge Function `perp-mark-monitor` from `supabase/functions/perp-mark-monitor/index.ts`
   with `verify_jwt` off (pg_net sends no JWT; the function checks its own secret).
3. The owner picks a long random string and stores it in the Supabase SQL editor:
   `select vault.create_secret('<the string>', 'mark_monitor_secret');`
   It is never given to the assistant and never put in the repo.
4. Apply `supabase/migrations/20261213210000_perp_mark_monitor_clock.sql`, which creates
   `public.dispatch_perp_mark_monitor()` and schedules the job `perp-mark-monitor` every minute.

Record each applied migration in `supabase_migrations.schema_migrations` with one row, as for the
earlier migrations. Never run `supabase db push`.

### Checking and stopping

- Dispatches: `select status_code, created from net._http_response order by created desc limit 5;`
  (200 = ran, 401 = wrong secret, 503 = secret missing in Vault).
- Cron: `select * from cron.job_run_details where command like '%perp_mark_monitor%' order by start_time desc limit 5;`
- Data: `select instrument_id, max(minute_open_time), count(*) from perp_mark_ticks group by 1;`
- Stop the clock: `select cron.unschedule('perp-mark-monitor');`

## directional-signal/v2 (24-hour hold)

Runs next to v1 in the same hourly tick, in its own sessions: a v2 failure never changes v1's outcome, status
prefix or data (it only appends `:V2_FAILED_<code>` to that instrument's status). It stores LIVE predictions only
(newest bar, same freshness rules as v1), needs 97 contiguous bars, and is scored from observed 1-minute marks after
its 24-hour exit minute. Parameters and the hypothesis are fixed in `docs/FINANCIAL_POLICIES.md` section 12 and the
design in `docs/superpowers/specs/2026-12-14-directional-signal-v2-design.md`.

- **Tables:** `perp_shadow_v2_predictions`, `perp_shadow_v2_scores`, added by
  `supabase/migrations/20261214120000_perp_shadow_v2_tables.sql`. Additive, append-only, closed to client roles.
- **Turning it on:** apply that migration to Money_Machine (owner's explicit yes; record one row in
  `supabase_migrations.schema_migrations`; never `supabase db push`). Do it before or right after this code reaches
  main. Until then the tick records `:V2_FAILED_UNKNOWN` on each instrument's status and the dashboard shows no v2
  section; nothing else is affected.
- **Dashboard:** the advanced view shows a "v2 (24 t hold)" scoreboard with the number of independent 24-hour
  windows. The newbie view is unchanged.
- **Check:** `select instrument_id, count(*) from public.perp_shadow_v2_predictions group by 1;` should grow by one
  per instrument per hour once there are 97 contiguous stored bars.

## directional-signal/v3 automatic activation (amendment 2)

The hourly tick can warm up and activate the v3 BTC phase itself, but only when
`config/futures/v3-activation-approval.json` says `OWNER_APPROVED` (a merged PR) and the phase is still `DISABLED`.
It runs after v1/v2, fetches the 121 planned daily `PF_XBTUSD` mark requests at 1 request/second (retry allowance 100,
200-second attempt deadline, once per UTC clock hour) and activates in one transaction at the next UTC hour boundary.
Any failure leaves the phase `DISABLED` and adds only a `:V3_ACTIVATION_…` status note. See
[amendment 2](superpowers/specs/2026-12-20-directional-signal-v3-amendment-2.md). Paper only; no orders or account endpoints.
