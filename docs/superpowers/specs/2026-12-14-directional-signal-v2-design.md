# directional-signal/v2 — pre-registered hypothesis (design)

Status: approved by the owner's delegation (2026-12-14: "Ta det du mener er best"). Paper and shadow only. Nothing here opens a position.

## Why
After 103 LIVE directional predictions scored with `directional-scoring/v2`, `directional-signal/v1` loses money
in the model: BTC 50 predictions, 36.0 % hits, average net -37.8 bps; ETH 53 predictions, 35.8 % hits, average net
-28.2 bps. Average gross is -11.4 bps (BTC) and -1.7 bps (ETH). Average modeled cost is about 26.5 bps per prediction.
The sample is small, but gross is near zero, so the cost, not luck, is the main problem: a 4-hour hold must move
more than about 26.5 bps just to break even.

v1 keeps running unchanged to its own 300-prediction gate. Its parameters and scoreboard are not touched.

## Goals / non-goals
- Goal: test ONE hypothesis, written down before any v2 result exists, on live data, in shadow, next to v1.
- Non-goals: tuning on the 103 v1 results; positions; orders; any change to costs; claiming profit.
- Anti-goal: a v2 that passes only because its parameters were adjusted after looking at its own results.

## Hypothesis (fixed now)
Trend persistence is a slower effect than 4 hours. The same kind of trend-following signal, held 24 hours instead of
4, spends the same ~26 bps of fees, spread and slippage over a much larger average move, so a modest real edge can
survive costs. v1 shows no edge at 4 hours; v2 asks whether there is one at 24 hours.

## Parameters (fixed; any change makes v3)
| Parameter | v1 | v2 |
|---|---|---|
| fastWindowBars | 12 | 24 |
| slowWindowBars | 48 | 96 |
| momentumWindowBars | 24 | 48 |
| minTrendBps | 20 | 40 |
| volatilityWindowBars | 24 | 24 |
| maxMeanAbsReturnBps | 150 | 150 |
| horizonBars | 4 | 24 |

Same bar source, same hourly decision time, same reason codes, same observed-entry scoring
(`directional-scoring/v2`) and the same costs (`directional-cost/v2`, funding over the 24-hour hold). Only the
numbers above differ.

## Gate (owner decides, as for v1)
`gateCriteriaMet`: at least 300 LIVE scored directional predictions per instrument and a positive net sum.
Honest caveat shown next to it: hourly decisions with a 24-hour hold overlap, so 300 predictions are about 12
independent 24-hour windows per instrument. The gate therefore says "not yet disproved", never "proved".
The scoreboard also shows non-overlapping windows (every 24th decision) so the owner sees the real sample size.
Time to 300 predictions: roughly 15 to 17 days after v2 starts, since the first scores arrive after 24 hours.

## What changes in the code (for the plan, after approval)
- Domain: `DIRECTIONAL_SIGNAL_PARAMS_V2`, `predictDirection` takes a params object; v1 behaviour and hashes unchanged.
- Storage (revised after reading the code): v2 gets its OWN tables, `perp_shadow_v2_predictions` and
  `perp_shadow_v2_scores`, added by one migration (applied only with the owner's explicit yes). v1 tables, keys and
  rows are not touched, so v1's gate history cannot be affected. v2 stores LIVE predictions only (no BACKFILL) and is
  scored only from observed 1-minute marks (`directional-scoring/v2`).
- Shadow run: one tick produces both versions; a v2 failure never blocks v1.
- Dashboard (Avansert): a second scoreboard line per instrument, "v2 (24 t)". Newbie view unchanged.

## Risks
- A 24-hour hold can still lose: crypto has long sideways stretches, and the trend filter may flip often.
- Fewer, larger moves mean more variance in the net sum, so the gate result will be noisy.
- Passing the gate would show an edge in simulation only, not in real money.

## Left to the builder
Migration name, exact SQL for the key change, view layout. Parameters above are not left open.
