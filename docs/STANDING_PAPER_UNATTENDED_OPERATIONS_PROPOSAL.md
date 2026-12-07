# Hosted PAPER drift: rollout status and acceptance plan

Status verified 4 December 2026 against `main` at `ec21eadee3391d5f08de5ba1b9e7a84bcfe4721f`.

## Status update · 7 December 2026

- PR #127 is merged to `main` as `50b2e6553401ad0431ed53a92fee9cc42e38d767`. All seven post-merge CI jobs passed; the matching Vercel Production deployment is `READY` and serves `moneymachine-eta.vercel.app`.
- The workflow API reports `.github/workflows/paper-worker-schedule.yml` as `active`. The 10 schedule runs returned by the repository API span 4–7 December, are irregularly spaced, and all have conclusion `skipped`; their actor is `RobertKilli`. Latest run [#47865893016](https://github.com/RobertKilli/Money_Machine/actions/runs/47865893016) was created 7 December at 16:23 UTC on SHA `98fc3254475f52a7c535d2b8a8b0e0cc90dd5a02`. Neither a five-minute cadence nor a continuous Stage 0 observation window is proven.
- The GitHub Production environment still has `MM_PAPER_SCHEDULER_ENABLED=false` and `MM_PAPER_SCHEDULER_APPROVED=false`. The latest scheduled run had both worker and scheduled-failure notification jobs skipped. No PAPER round ran.
- Alert-only run [#47886817791](https://github.com/RobertKilli/Money_Machine/actions/runs/47886817791) delivered one owner test push; its PAPER worker job was skipped.
- GitHub Community discussion [#214788](https://github.com/orgs/community/discussions/214788) remains unanswered by GitHub staff. Community replies suggest re-enabling the workflow and confirm that some schedule runs exist; these do not establish the cause of irregular cadence. GitHub's official troubleshooting guide documents dropped/delayed scheduled events under high load and says schedules may stop when the associated actor is suspended, deleted, or deprovisioned. It recommends a cron change by a writer to restart a stopped schedule. The workflow currently reports `active`, its observed run actor is `RobertKilli`, and the cron was changed in PR #115; none of this proves the root cause.
- Stage 0 therefore remains **not passed**. Both gates remain false and no runtime setting, secret, database, policy, or worker was changed by this verification.

## Conditional schedule-dispatch fallback · 7 December 2026

GitHub remains the preferred PAPER executor because the existing workflow already runs the bounded Node CLI, keeps worker credentials in the GitHub Production environment, and sends sanitized failure alerts. The public workflow page is stale and lists only its two original runs; the repository API had previously returned ten irregular `schedule` runs across 4–7 December, all skipped. A read-only lookup for a schedule run on current `main` SHA `514a7930f8d6cdbf92af29e6d490fdc469fd2ed0` returned none. The GitHub Community discussion [#214788](https://github.com/orgs/community/discussions/214788) remains unanswered by GitHub staff. Do not treat this as proof of the root cause. Keep both scheduler gates false and the worker stopped.

If GitHub's schedule cadence remains unreliable after support follow-up, the first fallback to evaluate is **Supabase Cron as a clock that dispatches the existing GitHub workflow**, rather than moving worker execution or credentials out of GitHub. A `pg_cron` job could call GitHub's `workflow_dispatch` REST endpoint through `pg_net`; the workflow would need an explicit dispatch input identifying a scheduler tick, and the worker job must still require that input plus both existing production gates. Account, policy, database, worker, and capital values must remain bound to the existing GitHub Production secrets. The failure-alert job would also need to cover this dispatch path. GitHub documents that the dispatch endpoint requires Actions write permission.

This is a proposal only. It requires a narrowly scoped credential for this repository stored in Supabase Vault, and a review of database-role access before using `pg_net`: Supabase warns that a decrypted request secret is present in `net.http_request_queue` while queued and can be read by database login roles. Prefer an isolated GitHub App credential or short-lived fine-grained token over a broad or unbounded personal token. Also verify the current Supabase project plan, extension availability, resource impact, dispatch deduplication, failure observation, and token rotation before configuration. No Supabase extension, cron job, GitHub token, workflow trigger, or gate has been created or changed.

**Alternative if the Supabase-to-GitHub credential boundary is unacceptable:** Render Cron can execute the current repository's Node command directly and guarantees at most one active run per cron service. The connected Render workspace currently has no Cron service. Render documents a $1 monthly minimum per Cron service, plus active compute; at the lowest listed rate ($0.00016 per active minute), a five-minute schedule would cost about $1/month if runs average 30 seconds, or about $1.38/month if they average one minute (30-day month, before any applicable taxes or other charges). This avoids a GitHub dispatch token but requires copying the worker's database and target secrets into Render and managing their rotation there. It is a paid alternate host, not the preferred first fallback while GitHub can remain the executor.

Any fallback remains disabled until its credentials and failure path are reviewed. Only one scheduler may be authorized to run PAPER at a time; keep the existing idempotency/checkpoint controls and both explicit gates. Provider availability is not a guarantee of exact timing, and Stage 0 must still demonstrate the selected scheduler's dispatch while the worker remains gated off.

## Status update · 5 December 2026

- PRs #111–#117 are merged. `main` is now `0ef59af207352741eddbfc0969fb0b533d98886e`; post-merge CI passed all seven jobs and the matching Vercel Production deployment is `READY`.
- A read-only lookup found no `schedule` workflow runs associated with the current merge commit. GitHub Community discussion [#214788](https://github.com/orgs/community/discussions/214788) remains unanswered; its only reply is an automated acknowledgement.
- The schedule gates were last verified as `false` on 4 December. No scheduler settings or secrets were read or changed for this update. No worker run is authorized by this document.
- The evaluation window and stop criteria below are a proposed operations plan, not evidence that unattended operation is ready or approved.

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

## Proposed evaluation window and stop criteria

This plan separates scheduler verification from a PAPER operations pilot. It does not enable the workflow. Obtain task-specific approval before setting either scheduler gate, changing the policy, or starting the worker.

### Stage 0: prove scheduled-event dispatch with the worker gated off

Keep both scheduler variables `false`. Once GitHub's dispatch issue is resolved, observe a continuous 24-hour window at the configured five-minute target cadence. Record expected slots, observed `schedule` events, delays, and gaps. Confirm the worker job remains skipped on every event. The dispatch stage passes only if at least 95% of expected events are visible and no unexplained gap exceeds 15 minutes. These are proposed operational thresholds; GitHub does not guarantee punctual cron delivery. A failed stage means no worker pilot.

### Stage 1: controlled PAPER operations pilot

Start only after Stage 0 passes, all preflight gates in this document are verified, and a separate task explicitly authorizes the worker. Use a seven-consecutive-day observation window with the existing target cadence, one round per invocation, no new contribution, and no changes to policy limits. Review the sanitized Actions outcome, dashboard status, owner-alert delivery, and accounting reconciliation at least daily. Distinguish successful settlement, a deliberate no-op, a skipped invocation, and an error; do not count them as equivalent.

The pilot passes its **operational** checks only when every observed settlement reconciles cash, exposure, NAV, FIFO basis, realized/unrealized P&L, fills, and ledger; no invocation creates a duplicate round or contribution; no unexplained scheduler gap exceeds 15 minutes; and any failure is surfaced through the bounded error path and owner alert. Any missed failure alert, unexplained ledger/checkpoint difference, repeated failure, unexpected contribution, or `PAUSE`/`STOP` violation fails the pilot and triggers the stop procedure below. Record the actual observations rather than inferring success from a green workflow summary alone.

This pilot uses the repository's synthetic fixture prices. Its NAV, P&L, and drawdown are useful only to validate application behavior and accounting invariants; they are not evidence of market performance or likely returns. Do not set a profitability pass threshold from synthetic data. A performance evaluation requires a separately approved, licensed market-data methodology, a declared benchmark, an out-of-sample period, and a new review of costs and limitations.

### Stop procedure

1. Use the dashboard's policy `STOP` control to prevent the next settlement. An invocation already inside its database transaction may finish atomically.
2. Disable recurrence by setting at least one scheduler gate to `false` in the GitHub `Production` environment. This platform change requires explicit task-specific authorization and must be performed even if the policy is already stopped.
3. Confirm subsequent schedule events do not start `run-one-round`; inspect the sanitized run outcome and owner alert without exposing secrets or financial details.
4. Preserve existing ledger and audit records. Do not reset checkpoints, replay a contribution, relax policy limits, or restart the worker until the cause is understood and a separately reviewed recovery is approved.

The trial is not complete until its dates, expected/observed schedule count, completed/no-op/failed round counts, alert outcomes, reconciliation results, stop events, and unresolved limitations are recorded. Keep scheduler gates disabled after the window pending review; this plan does not grant ongoing unattended operation.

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
- [GitHub Actions workflow troubleshooting](https://docs.github.com/en/actions/how-tos/troubleshoot-workflows)
- [Disabling and enabling a workflow](https://docs.github.com/en/actions/how-tos/manage-workflow-runs/disable-and-enable-workflows)
- [GitHub Actions secrets](https://docs.github.com/en/actions/concepts/security/secrets)
- [Vercel environment variables and Secret/Config types](https://vercel.com/docs/environment-variables)
- [cron-job.org FAQ](https://cron-job.org/en/faq/)
- [cron-job.org terms](https://cron-job.org/en/tos/)
