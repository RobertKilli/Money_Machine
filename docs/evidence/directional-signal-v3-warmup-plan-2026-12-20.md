# directional-signal/v3 warm-up plan record (2026-12-19)

Paper/shadow research only. No orders, keys, account endpoints or trading. This record changes no spec, amendment or pre-registration hash.

## Revoked plan

| Field | Value |
| --- | --- |
| Plan SHA-256 | `83749fc5b42272d6aa9161db5b4442e6a9a08116209497063e643b464f2e3af9` |
| Activation hour | 2026-12-18T10:00:00Z |
| Revoked on | 2026-12-19 |
| Reason | The activation hour was missed. The warm-up and activation were never run. |
| Enforcement | `REVOKED_BTC_TREND_V3_WARMUP_PLANS` in `src/domain/futures/btc-trend-v3-warmup-plan.ts`. `assertBtcTrendV3WarmupPlanApproved` throws `WARMUP_PLAN_REVOKED`. Both `futures:shadow:v3:warmup:acquire` and `futures:shadow:v3:activate` call it before any network or database access. |
| History | The plan file stays in the gitignored cache. Nothing was deleted. The plan is still reproducible from its activation hour. |

## Second revoked plan

| Field | Value |
| --- | --- |
| Plan SHA-256 | `0c66a2962738b79abb1d0800f378d2b1cbfe36611828cc17fb588a560f526dca` |
| Activation hour | 2026-12-17T16:00:00Z |
| Revoked on | 2026-12-19 |
| Reason | The activation hour is in the past and the plan was superseded. Warm-up and activation were never run. |
| Enforcement | Same revocation list and `WARMUP_PLAN_REVOKED` guard as above. The plan file stays in the gitignored cache. |

## Replacement plan (plan only, zero network requests)

| Field | Value |
| --- | --- |
| Activation hour | 2026-12-20T10:00:00Z |
| Warm-up window | 2026-08-21T00:00:00Z to 2026-12-20T00:00:00Z (exclusive), 121 complete UTC days |
| Requests | 121 unique daily `PF_XBTUSD` 1h mark requests, 24 candles each, hard cap 121 |
| Retry allowance | 100, so at most 221 attempts in total |
| Expected hourly rows | 2,904 |
| Plan SHA-256 | `b4bd20733a034c1521e1eb18b7fd61db88751499d7cb98c2773cd2f16ba5e1d0` |

Acquisition stays owner-run, at 1 request/second, into the resumable gitignored cache. No raw market series is committed.
Activation refuses unless the activation hour is still in the future and less than one hour away, so it can only run between 09:00:00Z and 10:00:00Z.

## Superseded on 2026-12-20

The manual plan `b4bd2073…` above was revoked on 2026-12-20 and was never run. Warm-up and activation are now automatic once the owner approves amendment 2 (`docs/superpowers/specs/2026-12-20-directional-signal-v3-amendment-2.md`). All three plans in this record stay revoked.
