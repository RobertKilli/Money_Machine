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
