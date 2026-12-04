# Hosted PAPER drift: rollout status and acceptance plan

Status verified 4 December 2026 against `main` at `ec21eadee3391d5f08de5ba1b9e7a84bcfe4721f`.

- PR #111 (scheduler and failure alert), PR #112 (Production environment binding), and PR #113 (manual owner-alert smoke test) are merged.
- Post-merge [CI run #272](https://github.com/RobertKilli/Money_Machine/actions/runs/47392832298) passed all seven jobs. The Vercel Production deployment for this commit is `READY`.
- Manual owner-alert test [run #47393389723](https://github.com/RobertKilli/Money_Machine/actions/runs/47393389723) completed successfully and the Production endpoint returned delivery confirmation. Its worker job was skipped; the test did not run a PAPER round.
- Both schedule gates, `MM_PAPER_SCHEDULER_ENABLED` and `MM_PAPER_SCHEDULER_APPROVED`, were last verified as `false`. The workflow remains configured for a five-minute schedule, but recurring operation is not enabled.
- The only scheduled run currently visible is #47362089715 on the pre-#112 commit; it was skipped and its `run-one-round` job was skipped. No scheduled run on the post-merge commits was visible during the latest check, so recurring schedule behavior after #112/#113 is not yet proven.
- GitHub's Production environment showed seven configured PAPER/alert secrets. Vercel's `PAPER_WORKER_FAILURE_ALERT_SECRET` is configured. Secret values were not read or recorded.
- The existing 66.46 NOK virtual contribution belongs to the completed hosted trial. Scheduled rounds must reuse that account and must not seed additional capital.

This document began as a local rollout proposal. The status below supersedes old statements that PR #111 was open, no PAPER schedule existed, and owner-alert delivery was unverified.

## Current evidence

- The hosted worker is an explicit opt-in CLI. It requires the Supabase project, policy, account, worker ID, start-capital amount, round limit, and interval. It validates the owner/account/policy binding and ledger checkpoint before writing. It permits at most three rounds per invocation and stops on SIGINT, SIGTERM, or `:stop`.
- The dashboard and repository support policy `PAUSE` and `STOP`; tests cover restart, duplicate/concurrent runs, rollback, stale data, and stop behavior.
- `.github/workflows/paper-worker-schedule.yml` defines the PAPER schedule. The cron-job.org evidence is for `/api/internal/notifications/process`, a separate notification-processing job; it is not the PAPER worker schedule. Its current external configuration has not been rechecked.
- Production currently shows the PAPER policy active and the worker ended. The initial 66.46 NOK virtual contribution is already part of the completed trial; recurring operation must not add capital.

## Recommendation

Yes: daily is too sparse for a technical PAPER run. Set a **five-minute target cadence**, with exactly one worker round per invocation and no interval sleep. The repository documents a historical five-minute cron-job.org schedule for notifications, not the PAPER worker. cron-job.org supports calls as often as once per minute, but its FAQ documents a 30-second HTTP timeout and no punctuality guarantee. The worker must finish one round within that limit if called through cron-job.org.

cron-job.org can meet this cadence technically, but its terms advise against transmitting security-critical secrets in headers or payloads. Do not put `DATABASE_URL`, account data, or the existing notification secret there. Prefer a scheduled GitHub Actions workflow that invokes the existing opt-in CLI directly and reads only narrowly scoped GitHub Actions secrets. GitHub documents a five-minute minimum interval and warns scheduled workflows can be delayed during high load, so treat five minutes as a target rather than a precise execution time. Set a concurrency group to prevent overlap; retain worker idempotency/checkpoint guards. If tighter timing becomes a requirement, choose a managed scheduler that stores credentials within the trusted hosting account. The historic cron-job.org notification schedule does not establish that any PAPER schedule is active.

The merged `.github/workflows/paper-worker-schedule.yml` runs only from `main`, requires both `MM_PAPER_SCHEDULER_ENABLED=true` and `MM_PAPER_SCHEDULER_APPROVED=true`, uses a standard Ubuntu runner, grants only `contents: read`, and serializes invocations. Each invocation runs at most one round and captures worker detail output to a temporary file so public Actions logs show only a generic success or a sanitized failure code. GitHub's Production environment contains seven configured secrets, including the worker target and alert token; their values were not read. Only standard GitHub-hosted runners are configured; larger runners are excluded.

On a worker-step failure, the workflow calls the internal Vercel route with only the numeric Actions run ID. The route uses the separate bearer secret `PAPER_WORKER_FAILURE_ALERT_SECRET` (mirrored in GitHub as `MM_PAPER_FAILURE_ALERT_TOKEN`), builds a fixed `SYSTEM_CRITICAL` payload server-side, and uses the existing preferences, active-subscription, durable-claim, and Web Push pipeline. The payload contains no account IDs, balances, exception text, or credential data. GitHub log output is generic. Run-ID identity deduplicates retries of one Actions run; a stable alert fingerprint uses the existing 15-minute critical cooldown. The migration `20261204041059_m8_notification_delivery_summary_outcomes` is applied in Production and records successful/failed notification summaries; the repository reads its persisted cooldown key. `SYSTEM_CRITICAL` bypasses quiet hours but still respects the category preference and requires an active push subscription. The route is deployed in Production. The manual smoke test verified one push through it, but the scheduled worker's actual failure branch has not yet been exercised.

Read-only Vercel environment metadata shows the existing NOTIFICATION_SCHEDULER_SECRET is a readable Config with a readable-secret security finding; it will not be reused for this route. Replace or rotate that bearer value as a separate hosted security action. VAPID values remain undisclosed. The successful Production Web Push smoke test confirms the delivery path worked at test time, but not future key validity or scheduled failure handling. The owner SYSTEM_CRITICAL preference and an active push subscription were previously confirmed read-only. No Vercel environment values, GitHub secrets/variables, preferences, or subscriptions were changed during these verifications.

The scheduled worker must fail closed if credentials or its server-side target configuration are absent or mismatched. Bind one policy/account in the workflow environment and existing worker validation; never pass policy/account IDs, capital amounts, or database URLs through a user-triggered input. Keep the invocation to one round, no interval sleep, no external price provider, and no broker or real-money path.

Use a stable schedule-window identity and the worker's existing idempotency/checkpoint protections. If a scheduled invocation is replayed or overlaps, it must not create a second round or a second contribution. Reuse the already recorded initial contribution binding; reject an empty or mismatched checkpoint rather than silently seeding it. `PAUSED` and `STOPPED` policies must perform no settlement. The dashboard STOP action remains the operator stop control; the schedule can also be disabled at the platform boundary.

For failures, preserve the worker's fixed safe error codes and bounded logs. The deduplicated `SYSTEM_CRITICAL` owner alert path is deployed, and the fixed alert was sent successfully by the manual smoke test. An actual scheduled-worker failure exercise remains unverified and requires separate approval. Never include raw exceptions, SQL details, secrets, or financial records in the alert. Notification failure must not retry or repeat the financial run.

## Local acceptance gates

1. Missing credentials or a mismatched server-side target config fails closed; the job runs only on `main` when both explicit enablement variables are true, and has read-only repository permissions.
2. Each five-minute trigger runs at most one cycle and never creates a new contribution for the existing account.
3. Same-window replay and overlapping invocations produce one settlement, one ledger/checkpoint update, and one alert at most.
4. PAUSED/STOPPED policy, invalid owner binding, stale/missing fixture price, and ledger/checkpoint mismatch produce no new settlement.
5. Worker failure yields a bounded sanitized log and one deduplicated alert; push failure cannot rerun or mutate the paper round. Missing secret, missing VAPID configuration, disabled preference, or no active subscription fails closed and does not claim delivery.
6. Local disposable PostgreSQL tests prove BUY/SELL ledger reconciliation, cash/NAV/FIFO/P&L invariants, and failure rollback before any deployment.

## Rollout boundary

Application code is merged and deployed to Production. The schedule gates remain disabled. Do not set either enablement variable to `true`, start the worker, seed capital, or activate recurring PAPER operation without explicit task-specific approval. Before unattended operation, resolve or explicitly accept the existing readable `NOTIFICATION_SCHEDULER_SECRET` security finding, review the documented evaluation window and stop procedure, and verify post-merge scheduled-run behavior. An actual worker-failure exercise also needs separate approval. No real-market data, broker integration, or live trading is authorized.

## Local verification

The isolated branch passed `npm run typecheck`, `npm run lint`, and `npm run build`. The full unit suite passed with an increased per-test timeout: 172 files passed, 2 skipped; 2,066 tests passed, 36 skipped. The first run under concurrent local load hit the default five-second timeout in two unrelated diagnostics/readiness tests; rerunning the suite with a 20-second timeout passed. Notification processor tests also passed directly, including the added quiet-hours behavior check. These local results do not verify production configuration or delivery.

## Platform references

- [GitHub Actions workflow syntax and schedule timing](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax)
- [GitHub Actions secrets](https://docs.github.com/en/actions/concepts/security/secrets)
- [Vercel environment variables and Secret/Config types](https://vercel.com/docs/environment-variables)
- [cron-job.org FAQ](https://cron-job.org/en/faq/)
- [cron-job.org terms](https://cron-job.org/en/tos/)
