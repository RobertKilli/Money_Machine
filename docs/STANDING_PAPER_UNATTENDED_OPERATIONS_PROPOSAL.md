# Hosted PAPER drift: local proposal

Status: review proposal on branch `codex/rob-119-paper-actions-review`, based on `origin/main` at `539ae824ab6b399dc218ba6db7a847c215744869`. PR #111 is open; its Preview deployment is READY and its seven GitHub CI jobs passed. The operational notification-summary migration is applied in Production. No secrets were created, the schedule was not enabled, no worker was started, and no deposit was created.

## Current evidence

- The hosted worker is an explicit opt-in CLI. It requires the Supabase project, policy, account, worker ID, start-capital amount, round limit, and interval. It validates the owner/account/policy binding and ledger checkpoint before writing. It permits at most three rounds per invocation and stops on SIGINT, SIGTERM, or `:stop`.
- The dashboard and repository support policy `PAUSE` and `STOP`; tests cover restart, duplicate/concurrent runs, rollback, stale data, and stop behavior.
- No PAPER scheduling route or schedule declaration exists in the repository. `docs/M8_NOTIFICATION_SCHEDULER_EVIDENCE.md` documents a separate cron-job.org schedule for `/api/internal/notifications/process`; that job processes notifications and does not start PAPER rounds. Its current external configuration has not been rechecked.
- Production currently shows the PAPER policy active and the worker ended. The initial 66.46 NOK virtual contribution is already part of the completed trial; recurring operation must not add capital.

## Recommendation

Yes: daily is too sparse for a technical PAPER run. Set a **five-minute target cadence**, with exactly one worker round per invocation and no interval sleep. The repository documents a historical five-minute cron-job.org schedule for notifications, not the PAPER worker. cron-job.org supports calls as often as once per minute, but its FAQ documents a 30-second HTTP timeout and no punctuality guarantee. The worker must finish one round within that limit if called through cron-job.org.

cron-job.org can meet this cadence technically, but its terms advise against transmitting security-critical secrets in headers or payloads. Do not put `DATABASE_URL`, account data, or the existing notification secret there. Prefer a scheduled GitHub Actions workflow that invokes the existing opt-in CLI directly and reads only narrowly scoped GitHub Actions secrets. GitHub documents a five-minute minimum interval and warns scheduled workflows can be delayed during high load, so treat five minutes as a target rather than a precise execution time. Set a concurrency group to prevent overlap; retain worker idempotency/checkpoint guards. If tighter timing becomes a requirement, choose a managed scheduler that stores credentials within the trusted hosting account. The historic cron-job.org notification schedule does not establish that any PAPER schedule is active.

The isolated review branch now contains `.github/workflows/paper-worker-schedule.yml`. It runs only from `main`, requires both `MM_PAPER_SCHEDULER_ENABLED=true` and `MM_PAPER_SCHEDULER_APPROVED=true`, uses a standard Ubuntu runner, grants only `contents: read`, and serializes invocations. It runs at most one round and captures worker detail output to a temporary file so public Actions logs show only a generic success or the worker's sanitized failure code. Worker configuration is expected in GitHub Actions secrets: `MM_PAPER_DATABASE_URL`, `MM_PAPER_PROJECT_ID`, `MM_PAPER_POLICY_ID`, `MM_PAPER_ACCOUNT_ID`, `MM_PAPER_WORKER_ID`, and `MM_PAPER_INITIAL_CAPITAL_NOK`; none have been created or read. The repository is public, so standard GitHub-hosted runner compute is free under current GitHub billing rules; larger runners are excluded.

On a worker-step failure, the workflow calls a new internal Vercel route with only the numeric Actions run ID. The route uses a separate bearer secret `PAPER_WORKER_FAILURE_ALERT_SECRET` (mirrored as Actions secret `MM_PAPER_FAILURE_ALERT_TOKEN`), builds a fixed `SYSTEM_CRITICAL` payload server-side, and routes it through the existing preferences, active-subscription, durable-claim, and Web Push pipeline. The payload contains no account IDs, balances, exception text, or credential data. GitHub log output is generic. Run-ID identity deduplicates retries of one Actions run; a stable alert fingerprint uses the existing 15-minute critical cooldown. The migration `20261204041059_m8_notification_delivery_summary_outcomes` is applied in Production and records successful/failed notification summaries; the repository now reads its persisted cooldown key. `SYSTEM_CRITICAL` bypasses quiet hours but still respects the category preference and requires an active push subscription. The route remains in PR #111 and has not been deployed to Production.

Read-only Vercel environment metadata shows the existing `NOTIFICATION_SCHEDULER_SECRET` is a readable Config and carries a `readable-secret` security finding; it will not be reused for this route. Replace/rotate that existing bearer value as a separate hosted security action. VAPID variable names and the configured scheduler admin ID are present in Production metadata, but values were not decrypted, and their non-empty/current validity, the owner's `SYSTEM_CRITICAL` preference, and active push subscriptions have not been verified. No Vercel environment values, GitHub secrets/variables, preferences, or subscriptions were changed.

The scheduled worker must fail closed if credentials or its server-side target configuration are absent or mismatched. Bind one policy/account in the workflow environment and existing worker validation; never pass policy/account IDs, capital amounts, or database URLs through a user-triggered input. Keep the invocation to one round, no interval sleep, no external price provider, and no broker or real-money path.

Use a stable schedule-window identity and the worker's existing idempotency/checkpoint protections. If a scheduled invocation is replayed or overlaps, it must not create a second round or a second contribution. Reuse the already recorded initial contribution binding; reject an empty or mismatched checkpoint rather than silently seeding it. `PAUSED` and `STOPPED` policies must perform no settlement. The dashboard STOP action remains the operator stop control; the schedule can also be disabled at the platform boundary.

For failures, preserve the worker's fixed safe error codes and bounded logs. The draft now contains a deduplicated `SYSTEM_CRITICAL` owner alert path through the established server-side transport. Hosted delivery remains unverified until the separate bearer secret exists, VAPID values are confirmed non-empty without exposing them, the owner preference and active push subscription are confirmed, and a controlled failure exercise is approved. Never include raw exceptions, SQL details, secrets, or financial records in the alert. Notification failure must not retry or repeat the financial run.

## Local acceptance gates

1. Missing credentials or a mismatched server-side target config fails closed; the job runs only on `main` when both explicit enablement variables are true, and has read-only repository permissions.
2. Each five-minute trigger runs at most one cycle and never creates a new contribution for the existing account.
3. Same-window replay and overlapping invocations produce one settlement, one ledger/checkpoint update, and one alert at most.
4. PAUSED/STOPPED policy, invalid owner binding, stale/missing fixture price, and ledger/checkpoint mismatch produce no new settlement.
5. Worker failure yields a bounded sanitized log and one deduplicated alert; push failure cannot rerun or mutate the paper round. Missing secret, missing VAPID configuration, disabled preference, or no active subscription fails closed and does not claim delivery.
6. Local disposable PostgreSQL tests prove BUY/SELL ledger reconciliation, cash/NAV/FIFO/P&L invariants, and failure rollback before any deployment.

## Rollout boundary

PR #111 is open and its Vercel Preview is deployed; the notification-summary migration is applied, but no application code is merged to `main`. Do not create GitHub Actions/Vercel secrets, set either enablement variable to `true`, deploy to Production, seed capital, start the worker, or activate the schedule until the workflow, target binding, owner preferences/subscription, VAPID configuration, the readable existing scheduler-secret finding, concurrency/idempotency behavior, and disable procedure have been verified.

## Local verification

The isolated branch passed `npm run typecheck`, `npm run lint`, and `npm run build`. The full unit suite passed with an increased per-test timeout: 172 files passed, 2 skipped; 2,066 tests passed, 36 skipped. The first run under concurrent local load hit the default five-second timeout in two unrelated diagnostics/readiness tests; rerunning the suite with a 20-second timeout passed. Notification processor tests also passed directly, including the added quiet-hours behavior check. These local results do not verify production configuration or delivery.

## Platform references

- [GitHub Actions workflow syntax and schedule timing](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax)
- [GitHub Actions secrets](https://docs.github.com/en/actions/concepts/security/secrets)
- [Vercel environment variables and Secret/Config types](https://vercel.com/docs/environment-variables)
- [cron-job.org FAQ](https://cron-job.org/en/faq/)
- [cron-job.org terms](https://cron-job.org/en/tos/)
