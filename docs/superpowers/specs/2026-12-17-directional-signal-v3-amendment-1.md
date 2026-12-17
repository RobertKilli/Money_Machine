# directional-signal/v3 BTC forward shadow — amendment 1

Status: APPROVED — Robert, 2026-12-17.
Applies to: `docs/superpowers/specs/2026-12-17-directional-signal-v3-shadow-design.md`.

## Owner decisions

1. **Checkpoint timing.** Set activation to the next UTC hour boundary: `date_trunc('hour', clock_timestamp()) + interval '1 hour'`. Evaluate the 90-day stop-only check at exactly `activated_at + interval '90 days'` and the final verdict at exactly `activated_at + interval '365 days'`, using the hourly mark at each boundary. This supersedes the activation SQL timestamp expression in the design document.
2. **Single-lookback run window.** T1-20, T1-60 and T1-120 all start at T1's first forward fill. Each uses the same fixed BTC quantity, fixed initial capital and `directional-cost/v2` costs as T1.

## Hash record

The SHA-256 of this amendment is recorded in the companion `.sha256` file before implementation.
