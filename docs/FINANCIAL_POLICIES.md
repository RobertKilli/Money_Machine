# Milestone 0 Financial Policies

This is the canonical policy source for Milestone 1 monetary behavior. Policy identifiers are immutable strings; a historical command, fill, snapshot, or replay records every policy/version below. M1 has static configuration only—there is no policy-management UI.

## 1. Simulation and version registry

M1 is **SIMULATION ONLY**: no real money, broker, banking connection, investment execution, financial-advice claim, guaranteed return, live security, or live market price. `MM_*` assets and their prices are synthetic fixtures, not recommendations. The operating jurisdiction is unresolved. Real-money functionality is architecturally blocked until a separately approved legal/regulatory milestone.

| Concern | M1 policy ID |
| --- | --- |
| Precision registry | `precision-registry/v1` |
| Synthetic asset registry | `fixture-asset-registry/v1` |
| Fixture market dataset | `mm-fixture-market-data/v1` |
| Contribution Rebalancing strategy | `contribution-rebalancing/v1` |
| Risk rules | `m1-risk-policy/v1` |
| Market execution | `m1-market-execution/v1` |
| Spread/slippage | `m1-spread-slippage/v1` |
| Transaction fee | `m1-fee/v1` |
| FIFO cost basis | `fifo-cost-basis/v1` |
| Rounding rules | `m1-rounding/v1` |
| Portfolio mark-to-market valuation | `portfolio-valuation/v1` |

## 2. Precision registry

### Currency and money

The currency registry is data/configuration, never an engine `if currency === 'NOK'` branch. M1 runtime accepts NOK accounts only, while the registry reserves USD/EUR for future accounts. `Money` is `{ currencyCode, minorUnits }`, where `minorUnits` is a signed integer atomic value.

| Currency | Monetary scale | Minor unit | Example |
| --- | ---: | --- | --- |
| NOK | 2 | øre | `1250.50 NOK` = `125050` |
| USD | 2 | cent | `1250.50 USD` = `125050` |
| EUR | 2 | cent | `1250.50 EUR` = `125050` |

Persist atomic values as `numeric(38,0)` (or an equivalent integer type with sufficient range). Use TypeScript `bigint` inside the authoritative domain and decimal strings at JSON/API/database-driver boundaries. JavaScript `number` and binary floating point may be used only for non-authoritative display/chart values.

### Asset quantity and price

`AssetQuantity` is separate from Money: `{ assetId, atomicUnits, quantityScale }`. Each asset registry entry fixes `quantityScale` from 0 through 8 and `minimumQuantityIncrementAtoms`, a positive integer multiple of which every order/fill quantity must be. The scale and increment cannot change after an asset is used.

`Price` is also separate: `{ currencyCode, priceAtoms, priceScale }`, where `priceAtoms / 10^priceScale` is quote-currency **minor units per one whole asset unit**. `priceScale` is an explicit non-negative integer from 0 through 8. For quantity `q / 10^quantityScale` and price `p / 10^priceScale`, the unrounded monetary notional in quote-currency minor units is:

```text
q × p / 10^(quantityScale + priceScale)
```

Prices are not Money because they may require precision below a currency minor unit; quantities are not Money because their atomic unit is set by the asset registry.

### Ratios and conversion boundary

M1 percentages, allocation weights, spread, slippage, fees, and limits use integer basis points (bps): `10,000 bps = 100%`, `100 bps = 1%`, and `10 bps = 0.10%`. Target weights must sum to exactly 10,000 bps. Ratios outside this model require a separately versioned fixed-scale type; they must not use floating point.

All external/string input is parsed as text. A money input with more fractional digits than the registered currency scale, a quantity not aligned to its minimum increment, or a price/rate beyond its declared scale is rejected. Exact zero-padding is allowed; non-exact truncation or implicit normalization is forbidden. Any later normalization must name its policy/version, source precision, target precision, rounding mode, and original value in the audit record.

## 3. Rounding policy: `m1-rounding/v1`

There is no global default rounding mode. Every calculation records its purpose, mode, input atoms/scales, output atoms/scales, and policy ID. Integer division is never performed without the specified mode.

| Purpose | Formula/output | Mode |
| --- | --- | --- |
| Input acceptance | Money, quantity, price, bps conversion | reject unsupported non-zero precision |
| Target allocation | `floor(NAV_minor × target_bps / 10000)` | `FLOOR` |
| Pro-rata contribution split | `floor(budget × gap / sumGaps)` | `FLOOR`; residual minor units remain cash in M1 |
| BUY execution price | `ceil(midPriceAtoms × (10000 + 5 + 5) / 10000)` | `CEILING` |
| SELL execution price | `floor(midPriceAtoms × (10000 - 5 - 5) / 10000)` | `FLOOR` |
| BUY settlement notional | `ceil(quantityAtoms × executionPriceAtoms / 10^(quantityScale+priceScale))` | `CEILING` |
| SELL settlement proceeds | `floor(quantityAtoms × executionPriceAtoms / 10^(quantityScale+priceScale))` | `FLOOR` |
| Affordable buy quantity | greatest increment-aligned quantity for which notional plus fee is within risk-approved spend | `FLOOR` quantity search |
| Fee | `max(minimumFeeMinor, ceil(notionalMinor × feeBps / 10000))` | `CEILING` |
| Percentage/limit comparison | compare cross-products, e.g. `assetValue × 10000 <= NAV × limitBps` | exact; no division |
| Display only | formatted decimal from atomic value | not authoritative |

The initial total spread is 10 bps; half spread is exactly 5 bps. Combined with 5 bps slippage, the execution impact is 10 bps. These constants are versioned in the execution policies, not embedded in strategy logic.

### Portfolio valuation: `portfolio-valuation/v1`

This explicit FLOOR rule applies specifically to M1E portfolio mark-to-market
valuation; it does not introduce a global/default rounding mode.

For each asset, first aggregate the complete authoritative holding quantity from
ledger evidence. Select the legally eligible fixture price at `asOf`, calculate
`quantityAtoms × priceAtoms / 10^(quantityScale + priceScale)` at full integer
precision, and FLOOR once to the base currency's minor unit. Never round market
values per execution, fill, or FIFO lot before aggregation. Equivalent economic
holdings must have identical market values regardless of acquisition fragmentation.

For COMPLETE valuations, invested value is the sum of these individually rounded
holding market values, and NAV is ledger-derived cash plus invested value. Never
recompute/round NAV independently from unrounded portfolio values. Each holding's
unrealized P&L is its rounded market value minus derived open cost basis; total
unrealized P&L is the sum of holding P&L. `fifo-cost-basis/v1` remains unchanged:
BUY open cost basis includes executed notional plus allocated BUY fee.

Portfolio asset weight is `FLOOR(holdingMarketValueMinor × 10000 / navMinor)`.
If shown, cash weight is `FLOOR(cashMinor × 10000 / navMinor)`. Use integer
arithmetic. Do not redistribute residue to force a 10000-bps total; any remainder
is explicitly rounding residue, not an economic allocation. When NAV is zero,
weights have no denominator and are unknown/not applicable.

If any non-zero holding lacks a legally eligible price at `asOf`, valuation is
INCOMPLETE. Never substitute a future price, use zero, fabricate a value, or omit
that holding and call NAV complete. NAV and unrealized P&L requiring the missing
value remain unknown/incomplete. FLOOR prevents overstating portfolio value;
rounding after aggregation prevents fill/lot fragmentation from changing value.

## 4. M1 synthetic asset and fixture-price registry

`fixture-asset-registry/v1` contains only the following active simulated assets. All are `SYNTHETIC_FIXTURE`, quoted in NOK, have `quantityScale = 4`, `minimumQuantityIncrementAtoms = 1` (0.0001 unit), and `priceScale = 4`. This intentionally leaves headroom for assets needing up to 8 decimal places later.

| assetId | symbol | displayName | currency | quantity/price scale | active |
| --- | --- | --- | --- | --- | --- |
| `mm.fixture.global.v1` | `MM_GLOBAL` | Money Machine Global Fixture | NOK | 4 / 4 | true |
| `mm.fixture.growth.v1` | `MM_GROWTH` | Money Machine Growth Fixture | NOK | 4 / 4 | true |
| `mm.fixture.defensive.v1` | `MM_DEFENSIVE` | Money Machine Defensive Fixture | NOK | 4 / 4 | true |

The canonical M1 dataset is `mm-fixture-market-data/v1`. A price record has `assetId`, `priceAtoms`, `priceScale`, `currencyCode`, `marketTimestamp`, `availableAt`, `ingestedAt`, and `datasetVersion`. It is immutable. All timestamps are UTC. The implementation fixture must contain an eligible mid price for each asset and a later unavailable record to test look-ahead rejection; test data is pinned by record ID/checksum.

**Availability invariant:** the engine may use a price for a strategy/risk/execution decision only when `availableAt <= decisionTimestamp`. It selects the latest eligible record by `(availableAt, marketTimestamp, recordId)` descending. A price later than the decision timestamp, missing, inactive, wrong-currency, or from the wrong dataset is ineligible. No price is invented, forward-filled, or silently substituted.

## 5. Strategy and risk policy

The sole M1 strategy is `contribution-rebalancing/v1`. It is enabled only by an account-owned assignment and produces BUY proposals only; it never sells merely to restore weights. It proposes newly available virtual capital toward underweight assets using the fixture allocation below. This is a simulator fixture, not investment guidance.

| Asset | Target |
| --- | ---: |
| MM_GLOBAL | 6000 bps (60%) |
| MM_GROWTH | 2500 bps (25%) |
| MM_DEFENSIVE | 1500 bps (15%) |

For each asset, the strategy computes the target value from post-deposit virtual NAV, then `gap = max(0, targetValue - currentValue)`. `CASH_RESERVE_BPS = 1000`: deployable cash is `max(0, ledgerCash - ceil(decisionNAV × 1000 / 10000))`, where `decisionNAV` is frozen after the triggering deposit and before any proposed order. It splits deployable cash among positive gaps pro rata with the allocation rounding policy. The only M1 minimum trade is one asset-registry `minimumQuantityIncrementAtoms`; there is no separate money minimum. It creates no proposal when all gaps are zero or a candidate cannot afford one increment plus explicit fee while retaining the reserve. It records the triggering deposit/capital event, target allocation version, eligible price records, input hash, and proposed notional. It cannot write orders, fills, trades, positions, or ledger entries.

`m1-risk-policy/v1` evaluates the following hard rules and returns a machine-readable code, evidence payload, disposition (`APPROVE`, `RESIZE`, `REJECT`, `HALT`), and plain-language explanation:

1. requesting user owns an active simulation FinancialAccount and active portfolio;
2. strategy assignment is enabled and proposal cites `contribution-rebalancing/v1`;
3. referenced asset is active in `fixture-asset-registry/v1` and quoted in the account base currency;
4. eligible fixture market data exists and satisfies the availability invariant;
5. proposed order is a valid increment-aligned M1 MARKET order; `contribution-rebalancing/v1` may emit BUY only, while any SELL must independently prove sufficient owned quantity;
6. resulting ledger-derived cash after execution notional, explicit fee, and the frozen 1000-bps decision-NAV cash reserve is non-negative;
7. resulting asset quantity is non-negative and no sale/short position is created;
8. post-trade asset allocation does not exceed its configured fixture target plus 500 bps (MM_GLOBAL 6500, MM_GROWTH 3000, MM_DEFENSIVE 2000); and
9. command/order state, idempotency, and kill-switch checks permit execution.

Risk veto is absolute. A rejected/cancelled command has no execution path and no ledger side effect.

## 6. Order, execution, fill, and fee policy

M1 supports **MARKET** BUY/SELL orders only: no limits, stops, trailing stops, partial fills, or external routing. `contribution-rebalancing/v1` emits BUY proposals only; deterministic SELL capability exists for ledger/FIFO/reversal simulation and tests, not for a discretionary trading UI. An order is intent, not a financial fact. Its M1 state machine is:

```text
CREATED -> VALIDATED -> RISK_APPROVED -> FILLED
CREATED | VALIDATED -> REJECTED
CREATED -> CANCELLED
```

`REJECTED`, `CANCELLED`, and `FILLED` are terminal. Execution alone can create one full `TradeFill` from a currently `RISK_APPROVED` order. An eligible order either fills completely once or does not fill; M1 has no `PARTIALLY_FILLED`, `EXECUTION_PENDING`, or external settlement state. It records and settles atomically. Failed prerequisites do not mutate the ledger.

For `m1-market-execution/v1`, execution chooses the latest eligible fixture mid price. Under `m1-spread-slippage/v1`, `TOTAL_SPREAD_BPS = 10` and `SLIPPAGE_BPS = 5`. A BUY price is increased by half spread (5 bps) plus slippage (5 bps); a SELL price is decreased by the same 10 bps. The exact integer formulas and conservative rounding are in section 3. Each fill preserves reference mid-price record/value, spread bps, slippage bps, final execution price, price scale, decision timestamp, and execution-policy version.

Under `m1-fee/v1`, the simulated fee is 10 bps of executed notional, rounded up, with a minimum of one whole base-currency unit. Thus a NOK account has a 100-øre minimum. The currency registry supplies that minimum for a future USD/EUR account; fee logic does not hard-code NOK. Buy cost basis includes executed notional plus buy fee. Sale realised P&L deducts sale fee. Fees are explicit in the fill, ledger, audit event, and projections; they are never folded into price.

Every monetary command has an account-scoped idempotency key and canonical request hash. Retrying equal input returns the original outcome; different input with the same key is rejected. There is at most one fill and one settlement LedgerTransaction per order, enforced by unique links and one server transaction.

## 7. FIFO lots and audit policy

`fifo-cost-basis/v1` is the only M1 lot policy. Each BUY fill creates an identifiable acquisition lot containing acquired quantity, remaining quantity, executed notional, explicit buy fee, total base cost, fill/order IDs, and ledger transaction ID. A SELL consumes eligible lots oldest acquisition time first, then lot ID as the deterministic tie-breaker. If it partially consumes a remaining lot, consumed cost is `floor(remainingCostMinor × consumedQuantityAtoms / remainingQuantityAtoms)`; if it consumes the final unit, it consumes all remaining cost, so lot costs reconcile exactly. Realised P&L is reproducible as `sale proceeds - sale fee - consumed lot cost`. FIFO is an engineering/simulation rule, not a tax-treatment claim.

For every decision, immutable AuditEvent/DecisionLog evidence records: FinancialAccount and triggering deposit; strategy/version and target allocation; eligible market records and their availability; every risk rule/result; approval/rejection; execution, spread/slippage, fee, and rounding policy versions; reference/final prices; fill; ledger transaction/entries; created/consumed lots; and resulting projections/snapshot. It also records command/idempotency/correlation IDs, actor, input/output hashes, engine release, and prior audit hash. Historical audit and ledger records are never edited or deleted.

## 8. Canonical M1 financial invariants

- Ledger transactions balance debits and credits per commodity.
- Authoritative Money never uses JavaScript `number`; authoritative quantity, price, ratios, and rates never depend on binary floating point.
- Every atomic value has a declared currency/asset/price scale and validated precision boundary.
- Every monetary command is idempotent; duplicate keys cannot duplicate deposits, fills, journals, or projections.
- Strategy cannot mutate financial state; Risk veto cannot be bypassed; Execution cannot execute an unapproved order.
- Rejected/cancelled orders cannot fill, and a fill creates no more than one settlement journal transaction.
- No FinancialAccount can spend beyond ledger-derived available cash or end with negative cash/asset quantity.
- Fees are explicit, versioned, and included in affordability, ledger, audit, and P&L.
- Historical ledger/audit/fill records cannot be edited/deleted; corrections are linked compensating transactions.
- A price unavailable at decision time cannot influence a decision, risk assessment, execution, or backtest.
- FIFO lot consumption is deterministic, reproducible, and linked to its fills/journal entries.
- Market, asset, strategy, risk, execution, fee, rounding, lot, and dataset versions are retained with historical results.
- Positions, cash, lots, and snapshots reconcile to ledger/trade state; reconciliation drift fails visibly.
- Every monetary mutation has immutable corresponding audit evidence.

## 9. Mandatory M1 financial tests

No monetary implementation is complete without invariant tests covering:

| Area | Required cases |
| --- | --- |
| Ledger | balanced journal, unbalanced rejection, reversal, replay/reconstruction |
| Idempotency | duplicate deposit, order, fill, and journal attempt |
| Execution | deterministic BUY/SELL price, spread, slippage, minimum fee, percentage fee, full-or-no fill |
| Risk | insufficient cash, unavailable/future data, invalid asset, disabled strategy, allocation violation, veto/no mutation |
| Cost basis | one FIFO lot, multiple lots, partial-lot consumption, fee-aware realised P&L |
| Strategy | underweight allocation, targets satisfied, contribution insufficient for minimum quantity |
| Reconciliation | ledger versus cash, positions, lots, and reproducible snapshot |
| Precision | rejected unsupported precision, increment alignment, every named rounding mode, no float path |
| Portfolio valuation | exact/fractional minor-unit boundaries; aggregate quantity before one FLOOR per holding; equivalent one/many-fill holdings; NAV sums rounded holdings; rounded-value unrealized P&L; fee-inclusive BUY basis; FLOOR asset/cash bps with explicit undistributed residue; future-price exclusion; INCOMPLETE missing-price totals; temporal replay and account isolation under `portfolio-valuation/v1` |
| Audit/state | evidence completeness, transition rejection, rejected/cancelled order cannot fill |

## 10. Opt-in PAPER profit allocation: `paper-profit-allocation/v1`

This separate, pure model does not change M1, standing-paper execution, FIFO,
existing risk limits, ledger balances or any active policy. It proposes no
orders and grants no authority. A separate opt-in
[RECORD_ONLY repository boundary](PAPER_PROFIT_ALLOCATION_PERSISTENCE.md) now
binds approved terms and records allocations atomically with simulated sales.
It does not enforce reserve-backed spending or expose dashboard activation.
The pure projection is explicitly
`MODEL_ONLY` and uses caller-supplied PAPER settlement evidence.

One fixed allocation policy binds owner, FinancialAccount, currency and policy
identity. Its `enabled` flag is explicit; `reinvestmentBps` is an integer from
0 through 10,000. Disabled allocation treats all newly distributable profit as
retained for trading and creates no reserve. The model must not be used to
retroactively change historical allocation terms.

Only settled simulated SELL results enter this model. For each sale:

`netRealizedPnl = grossSaleProceeds - sellFee - consumedFifoCostBasis`

Consumed FIFO basis already includes allocated BUY fees, as required by the
existing FIFO contract. Never subtract those fees again. Deposits, returned
principal, gross proceeds by themselves, unrealized valuations and BUY events
are not distributable profit. No platform/customer performance fee is applied.

Replay starts at zero with the complete ordered sale history. Let `R` be
cumulative net realized P&L, `H` its previous nonnegative high-water mark,
and `b` the fixed reinvestment bps (10,000 when allocation is disabled):

- `nextR = R + netRealizedPnl`
- `nextH = max(H, nextR)`
- `newDistributableProfit = nextH - H`
- `lossCarryForward = nextH - nextR`
- `cumulativeReinvestmentTarget = FLOOR(nextH * b / 10000)`
- `cumulativeReserveTarget = nextH - cumulativeReinvestmentTarget`

Each sale allocates only the difference between new and prior cumulative
targets. Cumulative rounding, rather than independent rounding per sale, keeps
the final split invariant to fragmentation of otherwise equivalent gains.
Rounding residue belongs to reserve; no previously allocated reserve is released
by a later gain. Losses and recovery below the previous high-water mark allocate
nothing. The high-water mark and accumulated reserve do not fall with losses.

Example: fee-inclusive FIFO basis 500 NOK, gross proceeds 551 NOK, SELL fee
1 NOK → net profit 50 NOK → 25 NOK reinvestment allocation and 25 NOK reserve
at 50%. If later net losses are 20 NOK, the next 20 NOK of gains recover the
loss only. New allocation begins above the old realized-profit peak. This
realized-P&L high-water mark is distinct from the existing deposit-adjusted NAV
drawdown risk limit; neither replaces or resets the other.

All authoritative amounts use integer minor units and BigInt. Input amounts,
cumulative P&L and carry-forward must fit numeric(38,0). Sale history has a
contiguous positive sequence from 1 and nondecreasing canonical UTC timestamps;
equal times use the explicit sequence. Exact settlement replay is ignored;
changed material for the same settlement or reuse of one fill under another
settlement is rejected. Scope and policy/settlement material are fingerprinted.

The application boundary must prove ownership, authentic ledger/FIFO
bindings, full history and original policy terms, then persist allocations
atomically and idempotently. The record-only repository implements this for new
opt-in cycle-v2 policies on dedicated, initially empty PAPER/NOK accounts.
A hash or a contiguous caller-supplied sequence does not prove those facts. An existing account must never start a new history
epoch or policy merely to erase losses. Configuration changes, corrections,
withdrawals and reserve releases require an explicit later contract that carries
the previous state forward; none is supported by this model.

The allocation model records a reserve entitlement. The separate opt-in
`paper-reserve-protection/v1` policy below constrains simulated spending.

## 11. PAPER reserve protection

New cycle-v2 PAPER/NOK policies with enabled profit allocation can opt in to
`paper-reserve-protection/v1` using both owner-bound activation confirmations.
Legacy confirmation hashes and RECORD_ONLY spending behavior are stable.

The repository reconciles the approved terms and the complete recorded reserve
history under the policy and account locks. Each settled SELL updates the
reserve used by later BUY decisions in the same round. BUY buying power is
`max(0, ledger cash - protected reserve - open-order reservations)`. The
fee-inclusive debit must fit within this limit and the existing risk limits.
Insufficient backing blocks BUY. The full ledger cash remains part of NAV,
and SELL follows the cycle's existing exit controls.

The decision evidence binds the reserve contract, cash, reserve, reservations,
buying power and fee-inclusive debit. Absent or inconsistent stored history
fails reconciliation. Reconciliation after settlement must reproduce the reserve
projection used by the runner, or the transaction rolls back. The reserve is
a restriction on simulated spending and remains in the ledger cash balance.

## 12. PAPER futures shadow predictor (F1)

Approved design: [Paper futures design](superpowers/specs/2026-12-10-paper-futures-long-short-design.md).
These policies apply only to the F1 shadow predictor. It records and scores
`LONG`, `SHORT` or `FLAT` predictions for `BTC-USD-PERP` and `ETH-USD-PERP`
(quote currency USD). It opens no positions and has no ledger effect. Results
are simulated observations, not forecasts or advice. Changing any value below
creates a new version (`v2`); values are never edited in place. Code constants:
`src/domain/futures/policies.ts`.

### `directional-signal/v1`

Input is closed 1-hour mark-price bars (`3,600,000` ms) whose `availableAt` is
at or before the decision timestamp.

| Parameter | Value |
| --- | --- |
| `fastWindowBars` | 12 |
| `slowWindowBars` | 48 |
| `momentumWindowBars` | 24 |
| `minTrendBps` | 20 |
| `volatilityWindowBars` | 24 |
| `maxMeanAbsReturnBps` | 150 |
| `horizonBars` | 4 |

Rules, in order: fewer than 49 available bars gives `FLAT / INSUFFICIENT_HISTORY`;
a latest close older than one interval gives `FLAT / STALE_DATA`; mean absolute
1-bar return over 24 bars above 150 bps gives `FLAT / VOLATILITY_TOO_HIGH`;
trend (fast vs slow floor-mean close, truncated toward zero) below 20 bps in
absolute value gives `FLAT / WEAK_TREND`; 24-bar momentum of opposite sign or
zero gives `FLAT / MOMENTUM_DISAGREES`; otherwise `LONG` or `SHORT` in the trend
direction.

### `directional-signal/v2`

Pre-registered 2026-12-14 (`docs/superpowers/specs/2026-12-14-directional-signal-v2-design.md`) after v1 showed no
modeled edge at a 4-hour hold. Same rules, bar source, costs (`directional-cost/v2`) and observed-entry scoring
(`directional-scoring/v2`) as v1; only these values differ, and changing any of them makes `v3`:

| Parameter | Value |
| --- | --- |
| `fastWindowBars` | 24 |
| `slowWindowBars` | 96 |
| `momentumWindowBars` | 48 |
| `minTrendBps` | 40 |
| `volatilityWindowBars` | 24 |
| `maxMeanAbsReturnBps` | 150 |
| `horizonBars` | 24 |

Fewer than 97 available bars gives `FLAT / INSUFFICIENT_HISTORY`. v2 stores LIVE predictions only, in its own tables.
Hourly decisions with a 24-hour hold overlap, so the gate result is shown next to the count of non-overlapping
24-hour windows and means "not yet disproved", never "proved".

### `directional-signal/v3` — BTC T1 forward shadow

This is a separate BTC-only forward shadow track, not a change to v1 or v2. At each 00:00Z UTC signal time, compare the previous complete UTC day's 23:00 candle close with exact calendar-day anchors 20, 60 and 120 days earlier. The T1 target is their mean, represented as −3, −1, +1 or +3 thirds of one fixed BTC quantity. Fill target changes at the close of the 00:00–01:00Z candle. Hold the current target when the signal day or any anchor is unavailable; skip an update when its fill candle is missing. Start flat until the first complete signal window.

One fixed BTC quantity is sized at its first forward fill; that initial mark notional is fixed capital. Do not rebalance for price changes. The matched benchmark holds the same quantity. Charge the existing `directional-cost/v2` 13 bps per side on absolute traded quantity. Apply observed hourly funding whenever present; use and flag the existing 13 ppm hourly fallback only for an absent slot. Pre-activation hourly bars may be used solely for the signal warm-up and never for P&L or decision metrics.

Activation is aligned to the next UTC hour boundary and stays disabled until explicit owner activation. At exactly 90 days, stop only if hourly net-equity drawdown exceeds 50% of fixed capital or net return is below −20%; this can only end as `NOT_CONFIRMED`. Otherwise continue to exactly day 365, with no extension. The forward candidate rule requires annualised net return >4%, return/volatility above the matched buy-and-hold benchmark, lower max drawdown than that benchmark, positive net return in at least two activation-relative quarters `[0,91)`, `[91,182)`, `[182,273)`, `[273,365]` days, and positive net return in at least two of three single-lookback runs (20/60/120) sharing T1's first forward fill and fixed quantity. Any failed condition is `NOT_CONFIRMED`.

Each hourly runner tick computes the evaluation from forward-only v3 rows. The 121-day warm-up comes from a separate owner-run, hash-pinned Kraken public mark-candle acquisition: 121 daily requests, one per UTC day, each capped at 24 hourly candles, 1 request/second, 100 retries (221 total attempts), resumable local cache. The exact plan hash must be approved before acquisition. Persist warm-up bars separately with append-only guards, RLS and no client grants; record the plan hash and row count at activation and refuse activation if any required anchor is absent. Weekly dashboard exposure and drawdown are informational only. No scheduler files or scheduler gates change.

### `directional-cost/v2`

`directional-cost/v1` (8-hour fallback) was superseded on 2026-12-10 before any
use: with a 4-hour horizon its fallback never applied, so missing funding data
was charged as zero. v2 replaces it.

Scenario assumptions pending the F0 data-source review
(`FUTURES_PERP_DATA_SOURCE_QUALIFICATION.md`):

| Parameter | Value |
| --- | --- |
| `takerFeeBpsPerSide` | 6 |
| `halfSpreadBpsPerSide` | 2 |
| `slippageBpsPerSide` | 5 |
| `fallbackFundingPpmPerHour` | 13 |

Round-trip cost is 26 bps. Gross move uses FLOOR (toward negative infinity).
The scoring window is split into hourly slots `(entry + (k-1)h, entry + kh]`.
In a slot that has funding events for the instrument, the rates are charged by
sign: positive rates are paid by LONG and received by SHORT, negative rates the
reverse. A slot with no funding event is charged `fallbackFundingPpmPerHour` as
a cost in either direction (fail closed). The window's funding is summed in ppm
and converted to bps once: a net payment rounds up, a net receipt rounds down
in size. A prediction counts as a hit only when its net result after
all costs is positive. The F1 exit gate criteria are at least 300 scored
directional predictions and a positive net sum; the owner decides whether the
gate is passed.

### `directional-scoring/v2`

Adopted 2026-12-11. `directional-scoring/v1` scored every prediction as if it
entered at its decision bar's close. A LIVE prediction is only made when the
hourly job runs, usually several minutes after that close, so v1 credited it
with a price it could not have had. v2 applies to LIVE predictions made from
2026-12-11 on:

- Only the newest bar a tick predicts can be LIVE; older bars predicted in the
  same tick (after a skipped run) are BACKFILL, since nobody would act on a
  decision made from stale data.
- `decision_observed_at` is the job's clock when the prediction was stored.
- Entry is the open of the first 1-minute mark candle at or after that time
  (`ceil` to the minute); exit is the open of the 1-minute mark candle exactly
  `horizonBars` hours after entry. Prices are floored to cents.
- Costs and funding are unchanged (`directional-cost/v2`), with the hourly
  funding slots counted from the entry minute.
- A score is written only after the exit minute has started plus one minute.
  A minute Kraken does not publish leaves the prediction pending (fail closed)
  and is reported in the run status (`MINUTE_MISSING_n`); 48 hours past its
  exit it is no longer fetched and is reported as `MINUTE_UNSCORABLE_n`.
- The database only accepts a v2 score for a prediction with an observed time,
  and a v1 score only for one without.

BACKFILL predictions, and LIVE predictions stored before v2 without an observed
time, keep the v1 bar-close replay. They are shown but **do not count toward
the F1 gate**: the gate counts only LIVE predictions scored under v2.

## 13. PAPER perpetual futures simulator (F2)

Approved design: [Paper futures design](superpowers/specs/2026-12-10-paper-futures-long-short-design.md)
§7.2–7.7. The simulator is PAPER only: it opens simulated long and short
positions with isolated margin on a separate USD account, posts balanced ledger
journals and never routes an order. Results are simulated, not forecasts.
Code constants: `src/domain/futures/perp/perp-policies.ts`. Changing any value
creates a new version.

### `perp-instrument-registry/v1` (synthetic placeholders)

These values are **synthetic placeholders**. They must be replaced from the
approved data source (data-source review, evidence item 5) in a new registry
version before any paper futures policy can be activated (F3).

| Instrument | Quantity scale | Minimum increment | Price scale | Maintenance margin | Liquidation fee | Max leverage |
| --- | --- | --- | --- | --- | --- | --- |
| `BTC-USD-PERP` | 4 (0.0001 BTC) | 1 atom | 2 | 50 bps | 50 bps (not applied in v1) | 3x |
| `ETH-USD-PERP` | 3 (0.001 ETH) | 1 atom | 2 | 50 bps | 50 bps (not applied in v1) | 3x |

Prices follow §2: `priceAtoms / 10^priceScale` is USD cents per whole unit, so
at price scale 2, `1_000_000_000` atoms is $100,000.00 per BTC. Marks and stops
in any other currency or price scale are rejected (`PRICE_UNIT_MISMATCH`).
Bars must become available strictly one after another.

### `perp-margin/v1`

Notional is `quantity × price` in USD cents. Initial margin is notional divided
by an integer leverage from 1 to 3, rounded up. Unrealized P&L is the change in
notional in the position's favour, rounded down. Maintenance margin is the
maintenance rate of notional at the mark, rounded up. The liquidation price is
the price where margin plus unrealized P&L equals maintenance margin; it is
rounded up for a long and down for a short, so liquidation never happens later
than the exact price. A position is liquidated when the mark reaches it
(equality liquidates). At close or liquidation, the
realized loss plus the close or liquidation charge never exceeds the posted
margin: a close that would exceed it is booked as a liquidation. Liquidation
consumes the whole posted margin (loss at the liquidation price, the remainder as
liquidation charge), so the 50 bps registry fee is not applied in v1. The open fee
and funding are charged to cash separately and are not part of this cap.

### `perp-execution/v1`

MARKET only, full-or-no-fill, at the latest available mark: buys at
mark × (1 + 2 bps half spread + 5 bps slippage) rounded up, sells at
mark × (1 − 7 bps) rounded down. Taker fee 6 bps of notional, rounded up,
minimum 1 cent. Funding is charged on mark notional (rounded up when the position
pays, down when it receives): positive rates are paid by longs and received by
shorts, negative rates the reverse; a payment rounds up and a receipt rounds down
in size. Funding is paid from cash; a payment larger than the available cash fails
closed (`INSUFFICIENT_CASH_FOR_FUNDING`). In the offline replay a funding event is
priced at the first mark available at or after its funding time. Stops are checked on each available mark and
fill at that mark (not at the stop price).

### `perp-risk-policy/v1`

| Rule | Value | Code |
| --- | --- | --- |
| Account is PAPER and active | — | `ACCOUNT_NOT_PAPER`, `ACCOUNT_NOT_ACTIVE` |
| Instrument in registry; mark and stop in its price unit; mark available and fresh | — | `UNKNOWN_INSTRUMENT`, `PRICE_UNIT_MISMATCH`, `LOOKAHEAD_PRICE`, `PRICE_STALE` |
| Quantity positive and increment-aligned | — | `INVALID_QUANTITY` |
| Leverage | ≤ 3x | `LEVERAGE_ABOVE_CAP` |
| Margin per position | ≤ 10 % of equity | `POSITION_MARGIN_LIMIT` |
| Total margin in use | ≤ 30 % of equity | `TOTAL_MARGIN_LIMIT` |
| Margin plus fee | ≤ cash | `INSUFFICIENT_CASH` |
| Stop-loss | required, on the losing side, ≤ 300 bps from entry | `STOP_MISSING_OR_WRONG_SIDE`, `STOP_TOO_WIDE` |
| Liquidation distance | ≥ 2 × stop distance | `LIQUIDATION_TOO_CLOSE` |
| One position per instrument | — | `POSITION_ALREADY_OPEN` |
| Daily loss (UTC day) | halt new positions at ≥ 5 % of start-of-day equity | `DAILY_LOSS_HALT` |
| Drawdown from high-water equity | pause at ≥ 15 % | `DRAWDOWN_PAUSE` |

Risk veto is absolute: a rejected proposal has no ledger effect.
