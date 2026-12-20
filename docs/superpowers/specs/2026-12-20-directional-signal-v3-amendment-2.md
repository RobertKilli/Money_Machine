# directional-signal/v3 BTC forward shadow — amendment 2: automatic warm-up and activation

Status: PROPOSED — written 2026-12-20 for Robert's review. It takes effect only when this amendment is merged and `config/futures/v3-activation-approval.json` is changed from `PENDING_OWNER_APPROVAL` to `OWNER_APPROVED` in a merged PR.
Applies to: `docs/superpowers/specs/2026-12-17-directional-signal-v3-shadow-design.md` ("Isolation and activation" and "Builder calls after approval") and amendment 1, decision 1 (activation timing).

## Why

Two manual activation windows (2026-12-17T16:00Z and 2026-12-18T10:00Z) were missed because activation had to be run by hand within one hour. The research rules do not change. Only who triggers warm-up and activation changes.

## Decisions

1. **Owner approval is a merged PR.** The approval file `config/futures/v3-activation-approval.json` has `status` `PENDING_OWNER_APPROVAL` or `OWNER_APPROVED`. Changing it to `OWNER_APPROVED` with an `approvalDate` and merging that PR is the owner approval. The file records the SHA-256 of this amendment (`amendmentSha256`), so a changed amendment invalidates an approval. It also repeats the fixed rules below, and any difference from the rules compiled into the code makes the file invalid.
2. **Fixed acquisition rules.** 121 complete UTC days of hourly `PF_XBTUSD` mark candles immediately before the UTC midnight of the activation day, as 121 daily requests of 24 candles each. Request cap 121 per attempt, retry allowance 100 per attempt (221 attempts at most), at most 1 request per second, only the public host `futures.kraken.com` and path `/api/charts/v1/mark/PF_XBTUSD/1h`. No credentials, no account endpoint, no order path. `PAPER_ONLY` stays on.
3. **No pinned hour.** The existing hourly futures-shadow tick chooses the activation hour: the first UTC hour boundary strictly after the tick started (amendment 1: next UTC hour boundary). If that boundary is 00:00Z, the tick makes no attempt that hour, because the last warm-up day would not yet be complete; it tries on a later tick. The plan is built by the existing `buildBtcTrendV3WarmupPlan` for that hour and gets its own SHA-256.
4. **Preconditions, all required.** The approval file is valid and `OWNER_APPROVED`; `perp_shadow_v3_phase` is `DISABLED` with no activation time; the plan hash is not revoked; v1 and v2 already ran in the same tick; no activation attempt was already made in the same UTC clock hour. If any is false, the tick does nothing (or records a fixed-code note) and the phase stays `DISABLED`.
5. **All or nothing.** Warm-up requests run after v1/v2 and outside the database lock. Every one of the 121 days must return exactly 24 hourly candles at the exact expected times, and the combined 2,904 rows must pass the existing coverage and first-signal-anchor check. Nothing is persisted partway. The attempt is abandoned, leaving no rows, if it is not complete 200 seconds after it started or if the retry allowance or attempt cap is exhausted. The next hourly tick starts again from scratch with its own request caps.
6. **Atomic activation.** In one transaction under the existing tick advisory lock, the phase row is locked `for update` and must still be `DISABLED`; the activation hour must still be in the future; then the 2,904 warm-up rows are inserted with the plan SHA-256, the phase is set `ACTIVE` with `activation_time` = the chosen hour, `warmup_plan_sha256` and `warmup_row_count`, and an `ACTIVATED` event is appended. A second attempt finds the phase no longer `DISABLED` and changes nothing, so activation can never happen twice.
7. **At most one attempt per hour.** Before fetching, the tick records an attempt marker on its own `perp_shadow_runs` row and refuses to attempt if another run started in the same UTC clock hour already carries a marker. This needs no new migration. A failed attempt (including a crash) therefore waits for the next hour.
8. **Isolation.** v1 and v2 run first and are unchanged. Any v3 activation problem only adds a fixed-code note to the BTC status string (`:V3_ACTIVATION_<CODE>`); raw error text is never logged. The workflow file and its schedule are unchanged.
9. **Revoked plans stay revoked.** `83749fc5b42272d6aa9161db5b4442e6a9a08116209497063e643b464f2e3af9`, `0c66a2962738b79abb1d0800f378d2b1cbfe36611828cc17fb588a560f526dca` and `b4bd20733a034c1521e1eb18b7fd61db88751499d7cb98c2773cd2f16ba5e1d0` can never be used for activation, manually or automatically.
10. **Unchanged.** The T1 rule, accounting, checkpoints (activation + 90 and 365 days), directional-cost/v2, v3 tables and all v1/v2 behavior. The manual warm-up and activation scripts remain but still refuse revoked plans.

## Approving

Change two fields in `config/futures/v3-activation-approval.json` — `status` to `OWNER_APPROVED` and `approvalDate` to the date — and merge. To withdraw before activation, merge a PR that sets `status` back to anything other than `OWNER_APPROVED`. After activation the file no longer has any effect.

## Hash record

The SHA-256 of this amendment (file bytes, LF line endings) is recorded in the companion `.sha256` file before implementation.
