# Paper Futures F2 (domain simulator) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A deterministic, offline PAPER perpetual-futures simulator: long/short positions with isolated margin (1–3x), fees, hourly funding, simulated stops and liquidation, balanced ledger journals, `perp-risk-policy/v1` veto, and an offline replay that trades the F1 signal on fixture data.

**Architecture:** Pure domain modules under `src/domain/futures/perp/` (policies, math, execution, ledger, risk, simulator) plus one application replay `src/application/futures/run-perp-paper-replay.ts` and a demo script. Journals reuse `createLedgerTransaction`; positions and equity are projections rebuilt from journals. No database, network, scheduler, UI or PAPER gate changes.

**Tech Stack:** TypeScript, Vitest, BigInt, existing `@/domain/financial/*` and `@/domain/ledger/ledger`.

**Spec:** `docs/superpowers/specs/2026-12-10-paper-futures-long-short-design.md` §7.2–7.7 (Linear ROB-204).

**Out of this plan (F2b):** Postgres migrations (`PERP_FUTURES` account kind, ledger enum values), repository, hosted worker, dashboard. Real instrument values from the approved source (data-source review evidence item 5).

## Global Constraints

- PAPER only; no network, database, broker or exchange; never a real-money path.
- BigInt for money, quantity, price; ratios in bps; every rounding named and conservative against the account (costs and losses round up, gains and receipts round down, liquidation earlier rather than later).
- Account currency USD (minor unit cent, scale 2).
- Leverage integer 1..3. One position per instrument; no flip in one decision.
- Loss on a position (P&L + fees at close/liquidation) never exceeds its posted margin; account cash never negative; every journal balances.
- Instrument values in `perp-instrument-registry/v1` are **synthetic placeholders** until the source is approved; the doc and code say so.
- Results are labelled `PAPER – simulated, not a forecast`.

## Review Focus

1. A mark that jumps past both the stop and the liquidation price in one bar → position is liquidated (not stopped at a better price), loss capped at margin.
2. A short whose price rises → liquidation price above entry; a long → below; both rounded so liquidation happens no later than exact math.
3. A close that would leave cash negative → impossible: covered by the margin cap; asserted by an invariant test over a full replay.
4. Funding that a position receives → credited, rounded down; never turns a liquidated position's loss below the cap.
5. A proposal on a day after the daily-loss halt or after the drawdown pause → rejected with the stable code, and no ledger effect.

---

### Task 1: Perp policies and §13

**Files:** Create `src/domain/futures/perp/perp-policies.ts`; Modify `docs/FINANCIAL_POLICIES.md` (append `## 13. PAPER perpetual futures simulator (F2)`); Test `tests/financial/perp-policies.test.ts`.

**Interfaces — Produces:**
- Versions: `PERP_INSTRUMENT_REGISTRY_VERSION = "perp-instrument-registry/v1"`, `PERP_MARGIN_VERSION = "perp-margin/v1"`, `PERP_EXECUTION_VERSION = "perp-execution/v1"`, `PERP_RISK_POLICY_VERSION = "perp-risk-policy/v1"`.
- `interface PerpInstrument { instrumentId: DirectionalInstrumentId; quoteCurrency: "USD"; quantityScale: number; minimumQuantityIncrementAtoms: bigint; priceScale: number; maintenanceMarginBps: bigint; liquidationFeeBps: bigint; maxLeverage: bigint; synthetic: true }`
- `PERP_INSTRUMENTS: readonly PerpInstrument[]` — BTC: qScale 4, increment 1n (0.0001), priceScale 2, maintenance 50n, liquidation fee 50n, maxLeverage 3n; ETH: qScale 3, increment 1n, priceScale 2, same bps.
- `PERP_EXECUTION_PARAMS = { takerFeeBps: 6n, halfSpreadBps: 2n, slippageBps: 5n }`
- `PERP_RISK_PARAMS = { maxLeverage: 3n, maxPositionMarginBpsOfEquity: 1000n, maxTotalMarginBpsOfEquity: 3000n, maxStopDistanceBps: 300n, minLiquidationToStopMultiple: 2n, dailyLossHaltBps: 500n, drawdownPauseBps: 1500n }`
- `getPerpInstrument(id: DirectionalInstrumentId): PerpInstrument` (throws `UNKNOWN_INSTRUMENT`).

- [ ] Test: exact values above, frozen, `synthetic === true` on every instrument, unknown id throws.
- [ ] Run → FAIL; implement constants and §13 (tables + "synthetic placeholders pending source evidence item 5"); run → PASS; typecheck; commit `feat(futures): perp simulator policies (ROB-204)`.

### Task 2: Position math `perp-margin/v1`

**Files:** Create `src/domain/futures/perp/perp-math.ts`; Test `tests/financial/perp-math.test.ts`.

**Interfaces:**
- Consumes: Task 1; `Price`, `ceilingDivision`, `floorDivision`.
- Produces:
  - `type PerpSide = "LONG" | "SHORT"`
  - `interface PerpPosition { positionId: string; instrumentId; side: PerpSide; quantityAtoms: bigint; entryPrice: Price; leverage: bigint; marginMinor: bigint; stopPrice: Price; liquidationPrice: Price; openedAt: number }`
  - `notionalMinor(quantityAtoms, price, instrument, mode: "FLOOR" | "CEIL"): bigint` — `qty × priceAtoms / 10^(qScale + pScale)`.
  - `initialMarginMinor(notional: bigint, leverage: bigint): bigint` — CEIL.
  - `unrealizedPnlMinor(position, mark: Price, instrument): bigint` — long `notional(mark) − notional(entry)`, short the reverse; FLOOR on the result.
  - `maintenanceMarginMinor(position, mark, instrument): bigint` — CEIL of `notional(mark, CEIL) × mmBps / 10000`.
  - `liquidationPrice(side, quantityAtoms, entryPrice, marginMinor, instrument): Price` — long `P = (q·E − M′)/(q·(1 − mmr))`, short `P = (M′ + q·E)/(q·(1 + mmr))`, in price atoms, where `M′` is margin in the same atom units; LONG rounds **up**, SHORT rounds **down**. Throws `NO_LIQUIDATION_PRICE` when the long numerator ≤ 0 (cannot happen at ≤3x).
  - `isLiquidated(position, mark): boolean` — long `mark ≤ liquidationPrice`, short `mark ≥ liquidationPrice`.

- [ ] Tests (golden, BTC qScale 4, price $100,000.00 = `10_000_000` atoms, qty `1000` atoms = 0.1 BTC): notional = `1_000_000` cents ($10,000); 3x margin = `333_334`; long +1% mark → upnl `10_000`; short +1% → `-10_000`; long liquidation price ≈ entry × (1 − 1/3) / (1 − 0.005) rounded up, exact atoms asserted; short mirror rounded down; `isLiquidated` true exactly at the boundary price (equality); maintenance at entry = `5_000`.
- [ ] Run → FAIL; implement; run → PASS; commit `feat(futures): perp margin and liquidation math (ROB-204)`.

### Task 3: Execution and funding `perp-execution/v1`

**Files:** Create `src/domain/futures/perp/perp-execution.ts`; Test `tests/financial/perp-execution.test.ts`.

**Interfaces:**
- Consumes: Tasks 1–2; `buyExecutionPrice`, `sellExecutionPrice`, `basisPoints`.
- Produces:
  - `interface PerpFill { side: "BUY" | "SELL"; quantityAtoms: bigint; referenceMark: Price; executionPrice: Price; notionalMinor: bigint; feeMinor: bigint }`
  - `fillOpen(side: PerpSide, quantityAtoms, mark, instrument): PerpFill` — LONG opens with BUY, SHORT with SELL; buy price via `buyExecutionPrice`, sell via `sellExecutionPrice` with half spread 2 and slippage 5 bps; notional CEIL; fee CEIL of 6 bps, minimum 1 cent.
  - `fillClose(position, mark, instrument): PerpFill` — opposite side.
  - `realizedPnlMinor(position, closeFill, instrument): bigint` — from entry and close execution prices, FLOOR.
  - `fundingPaymentMinor(position, mark, ratePpm: bigint, instrument): bigint` — signed cost to the position (positive = paid): `notional(mark) × ratePpm / 1_000_000`, LONG pays positive rates, SHORT negative; paid CEIL, received FLOOR in size.

- [ ] Tests: long open fill price = mark × 1.0007 rounded up; short open = mark × 0.9993 rounded down; fee on $10,000 notional = 600 cents; funding +100 ppm on $10,000 → long pays 100, short receives −100; +150 ppm on $333.33 notional → long pays 5 (CEIL), short −4 (FLOOR in size).
- [ ] Run → FAIL; implement; run → PASS; commit `feat(futures): perp fills and funding (ROB-204)`.

### Task 4: Ledger journals

**Files:** Create `src/domain/futures/perp/perp-ledger.ts`; Modify `src/domain/ledger/ledger.ts` (extend `LedgerTransaction["type"]` with `"SIMULATED_PERP_OPEN" | "SIMULATED_PERP_CLOSE" | "SIMULATED_PERP_FUNDING" | "SIMULATED_PERP_LIQUIDATION"`); Test `tests/financial/perp-ledger.test.ts`.

**Interfaces:**
- Produces:
  - `interface PerpLedgerAccounts { cash; marginPosted; realizedPnl; fees; funding; liquidationFees }` — each a `LedgerAccount`, USD money commodity; codes `CASH`, `PERP_MARGIN_POSTED` (ASSET, DEBIT), `PERP_REALIZED_PNL` (INCOME, CREDIT), `PERP_FEES` (EXPENSE, DEBIT), `PERP_FUNDING` (EXPENSE, DEBIT), `PERP_LIQUIDATION_FEES` (EXPENSE, DEBIT).
  - `createPerpLedgerAccounts(financialAccountId: string): PerpLedgerAccounts` (deterministic ids `${financialAccountId}:${code}`).
  - `openJournal({ id, accounts, occurredAt, marginMinor, feeMinor })` — Dr margin / Cr cash margin; Dr fees / Cr cash fee.
  - `closeJournal({ id, accounts, occurredAt, marginMinor, realizedPnlMinor, feeMinor })` — release margin to cash; gain Dr cash / Cr realized; loss Dr realized / Cr cash; fee Dr fees / Cr cash.
  - `fundingJournal({ id, accounts, occurredAt, fundingMinor })` — paid Dr funding / Cr cash; received the reverse; zero → throws `ZERO_FUNDING` (caller skips).
  - `liquidationJournal({ id, accounts, occurredAt, marginMinor, lossMinor, liquidationFeeMinor })` — Dr realized `lossMinor`, Dr liquidation fees, Cr margin posted `marginMinor`, Dr cash remainder; requires `lossMinor + fee ≤ margin`, else throws `LIQUIDATION_EXCEEDS_MARGIN`.
  - All return `createLedgerTransaction(...)` results (balanced, frozen); transaction types as above.

- [ ] Tests: each journal balances and moves cash by the expected amount (`calculateAccountBalance`); open then close at a loss returns `margin − loss − fees` to cash; liquidation leaves margin posted at 0; `LIQUIDATION_EXCEEDS_MARGIN`; `ZERO_FUNDING`; existing ledger tests still pass.
- [ ] Run → FAIL; implement; run → PASS + `npm test`; commit `feat(futures): perp ledger journals (ROB-204)`.

### Task 5: Risk `perp-risk-policy/v1`

**Files:** Create `src/domain/futures/perp/perp-risk.ts`; Test `tests/financial/perp-risk.test.ts`.

**Interfaces:**
- Produces:
  - `interface PerpProposal { instrumentId; side: PerpSide; quantityAtoms: bigint; leverage: bigint; referenceMark: Price; markAvailableAt: number; stopPrice: Price; decisionTimestamp: number }`
  - `interface PerpRiskContext { paperOnly: boolean; accountActive: boolean; equityMinor: bigint; cashMinor: bigint; marginInUseMinor: bigint; openInstrumentIds: readonly string[]; dayStartEquityMinor: bigint; highWaterEquityMinor: bigint; maxPriceAgeMs: number }`
  - `type PerpRiskCode = "ACCOUNT_NOT_PAPER" | "ACCOUNT_NOT_ACTIVE" | "UNKNOWN_INSTRUMENT" | "PRICE_STALE" | "LOOKAHEAD_PRICE" | "INVALID_QUANTITY" | "LEVERAGE_ABOVE_CAP" | "POSITION_MARGIN_LIMIT" | "TOTAL_MARGIN_LIMIT" | "INSUFFICIENT_CASH" | "STOP_MISSING_OR_WRONG_SIDE" | "STOP_TOO_WIDE" | "LIQUIDATION_TOO_CLOSE" | "POSITION_ALREADY_OPEN" | "DAILY_LOSS_HALT" | "DRAWDOWN_PAUSE"`
  - `assessPerpProposal(proposal, context): { policyVersion; disposition: "APPROVE" | "REJECT"; violations: readonly { code: PerpRiskCode; message: string }[] }`

Rules use Task 2 math on the expected fill (Task 3): margin ≤ 10% of equity; margin in use + margin ≤ 30% of equity; margin + fee ≤ cash; stop on the losing side of entry and within 300 bps; `|entry − liquidation| ≥ 2 × |entry − stop|`; daily loss `dayStart − equity ≥ 5% of dayStart` → `DAILY_LOSS_HALT`; `highWater − equity ≥ 15% of highWater` → `DRAWDOWN_PAUSE`; increment alignment and `quantityAtoms > 0`.

- [ ] Tests: a valid 3x long approves; one case per code; 4x → `LEVERAGE_ABOVE_CAP`; daily loss exactly 5% → halt (equality halts); drawdown 14.99% → approve.
- [ ] Run → FAIL; implement; run → PASS; commit `feat(futures): perp risk policy v1 (ROB-204)`.

### Task 6: Simulator core and projection

**Files:** Create `src/domain/futures/perp/perp-simulator.ts`; Test `tests/financial/perp-simulator.test.ts`.

**Interfaces:**
- Produces:
  - `interface PerpAccountState { financialAccountId: string; accounts: PerpLedgerAccounts; journals: readonly LedgerTransaction[]; positions: readonly PerpPosition[] }`
  - `openPosition(state, proposal, approval, at: number): PerpAccountState` — requires `approval.disposition === "APPROVE"` (else throws `NOT_RISK_APPROVED`); fills, computes margin and liquidation price, appends open journal and position. Idempotent by `positionId = ${instrumentId}:${at}`: a second call with the same id returns the state unchanged.
  - `closePosition(state, positionId, mark, at, reason: "HORIZON" | "STOP")` — close fill, P&L capped so `loss + fee ≤ margin` (excess goes to liquidation path), close journal.
  - `applyMark(state, instrumentId, mark, at): PerpAccountState` — for an open position: if `isLiquidated` → liquidate (loss = margin − liquidation fee … capped; fee = liquidation fee bps of notional at liquidation price, capped so loss + fee = margin when the price gapped through); else if stop crossed → close with reason `STOP` at the **mark** (not the stop price).
  - `applyFunding(state, instrumentId, ratePpm, mark, at)`.
  - `projectAccount(state, marks: Record<string, Price>, instrumentLookup): { cashMinor; marginPostedMinor; unrealizedPnlMinor; equityMinor }` — cash and margin from journals only.

- [ ] Tests: open → cash down by margin + fee; stop at mark beyond stop; gap through both stop and liquidation → liquidation, cash change = −margin exactly (Review Focus 1); funding received credited; replaying the same `openPosition` twice is a no-op; `projectAccount` cash equals the sum computed from journals.
- [ ] Run → FAIL; implement; run → PASS; commit `feat(futures): perp simulator core (ROB-204)`.

### Task 7: Offline paper replay, demo and doc

**Files:** Create `src/application/futures/run-perp-paper-replay.ts`, `scripts/run-futures-paper-demo.ts`, `docs/FUTURES_PAPER_SIMULATOR.md`; Modify `package.json` (`"futures:paper-demo"`); Test `tests/financial/perp-paper-replay.test.ts`.

**Interfaces:**
- Consumes: Tasks 1–6, F1 `predictDirection`, `validateMarkBarSeries`, `validateFundingEvents`.
- Produces: `runPerpPaperReplay({ financialAccountId, startingCashMinor: bigint, bars, funding, leverage: bigint }): { state: PerpAccountState; trades: readonly PerpTradeRecord[]; summary: PerpPaperSummary }` where `PerpTradeRecord = { positionId; side; openedAt; closedAt; reason: "HORIZON" | "STOP" | "LIQUIDATION"; netMinor: bigint }` and `PerpPaperSummary = { trades: number; wins: number; liquidations: number; netMinor: bigint; maxDrawdownMinor: bigint; endingEquityMinor: bigint }`.

Per bar at `availableAt`: apply funding events with `fundingTime ≤ availableAt` not yet applied; `applyMark`; close positions older than `horizonBars`; if no position and the signal says LONG/SHORT: size margin = 10% of equity (FLOOR), quantity = FLOOR to increment of `margin × leverage / mark`, stop = mark ∓ 3% (inside 300 bps: use 290 bps), assess, open if approved. Starting cash is a virtual deposit journal. Day boundaries are UTC.

- [ ] Tests: deterministic; every journal balances and cash is never negative after any journal (Review Focus 3); a crash series (−40% over 3 bars) with 3x long produces a `LIQUIDATION` with net = −margin; a rising series produces HORIZON trades; no position opened while `DAILY_LOSS_HALT` (Review Focus 5); `projectAccount` equals a fresh rebuild from `state.journals`.
- [ ] Run → FAIL; implement replay, demo (prints `PAPER – simulated, not a forecast. Synthetic fixture data.` and the summary) and doc; `npm run futures:paper-demo`; `npm run typecheck && npm run lint && npm test`; commit `feat(futures): offline perp paper replay and demo (ROB-204)`; push branch `feat/paper-futures-f2-simulator`; open PR referencing ROB-204.
