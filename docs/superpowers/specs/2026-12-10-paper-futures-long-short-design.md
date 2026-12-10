# Paper futures (long/short) — design

Status: **proposed design, awaiting owner approval.** Nothing in this document
is implemented or enabled. Mode stays `PAPER_ONLY`.

## 1. Intent and why

Robert wants Money Machine to offer futures as a choice alongside spot, so the
bot can take a direction: **long** when it expects the price to rise, **short**
when it expects it to fall. His stated motive is fast gains, which he does not
see happening on spot.

Leverage does not create an edge; it multiplies whatever the strategy does,
including losses, fees and funding. The honest goal of this phase is therefore
to **measure, in paper, whether a fast long/short strategy has a net edge
after every cost**, and to make that answer visible. Real money is out of scope
(section 9).

## 2. Goals

- G1. A directional predictor that, per decision interval, outputs `LONG`,
  `SHORT` or `FLAT`, with the inputs it used, and is scored against what the
  market actually did.
- G2. A paper perpetual-futures simulator: open/close long and short positions
  with isolated margin, capped leverage, fees, funding and liquidation, posted
  to the double-entry ledger.
- G3. Risk Engine rules for derivatives that keep veto power over every
  proposal (leverage cap, margin, stop-loss, daily loss, liquidation distance).
- G4. A scoreboard: hit rate, net P&L after fees and funding, max drawdown,
  number of liquidations, exposure time — for shadow predictions and for
  paper trades, side by side.
- G5. Spot keeps working exactly as today. Futures is a separate, opt-in mode.

## 3. Non-goals

- Real futures trading, exchange accounts, API keys with trading scope, order
  routing, custody or any real money.
- ML/LLM-driven decisions in this phase (still excluded by
  `PRODUCT_PROPOSAL.md`). The predictor is deterministic and versioned. An ML
  predictor may be proposed later and must be scored on the same scoreboard.
- Cross margin, portfolio margin, options, dated futures with expiry/roll,
  limit/stop orders on a venue, partial fills.
- Changing M1 spot rules: `m1-risk-policy/v1` rule 7 (no short positions) stays
  in force for spot accounts.

## 4. Anti-goals (failure even if it "works")

- Any UI text that presents paper results as expected, likely or "quick"
  profit, a forecast, or a recommendation (AGENTS.md).
- A position that can lose more than its posted margin without being
  liquidated in the simulation (would hide the real risk).
- Results that ignore fees, funding or slippage.
- Look-ahead: a prediction or fill that uses data not available at the
  decision timestamp.
- Leverage that can be raised from the browser without a server-side,
  versioned policy change.

## 5. Constraints (from the repo)

- Strategy → Risk → Execution → Ledger; strategy proposes intent only
  (`RISK_MODEL.md`, AGENTS.md).
- Integer atomic values and BigInt for money, quantity, price; basis points for
  ratios; explicit, versioned rounding (`FINANCIAL_POLICIES.md`).
- Every monetary command idempotent and auditable; corrections by reversal.
- Every financial record scoped by an owned `FinancialAccount`.
- No broker/exchange execution integrations during simulation milestones.
  Public market data only, after source qualification like
  `STANDING_PAPER_MARKET_SOURCE_REVIEW.md`.
- Scheduler gates and PAPER workers are not enabled without task-specific
  authorization from the owner.

## 6. Approaches considered

| | Approach | Trade-off |
|---|---|---|
| **A (chosen)** | Paper perpetual futures on crypto with long/short, capped leverage, isolated margin, simulated funding and liquidation; preceded by a shadow-prediction phase (C). | Most work: new ledger accounts and risk rules. Gives the real mechanics and an honest scoreboard. |
| B | Allow negative spot quantity in paper with a borrow fee, no leverage. | Quick, but not the futures mechanics Robert wants; would be rebuilt. |
| C | Shadow predictions only, scored but never traded. | Cheapest way to learn if the signal is worth anything; no trades on its own. Used as phase F1 of A. |

Robert chose **A with C as the first step** (chat, 2026-12-10).

## 7. Design

### 7.1 Phases

| Phase | What ships | Exit gate (owner decides) |
|---|---|---|
| **F0 – Policy & data** | This doc; scope edits to `PRODUCT_PROPOSAL.md`, `RISK_MODEL.md`, `MVP_ROADMAP.md`; qualification of a public perpetuals data source (mark/index price, funding rate history, fee schedule). | Source qualified and written up. |
| **F1 – Shadow predictor** | Deterministic predictor + prediction log + scoreboard, fed by fixtures in CI and by qualified data when the owner authorizes a run. No positions. | Owner reviews scoreboard. Proposed default: ≥ 300 scored predictions and positive net expectancy after modeled costs. |
| **F2 – Futures simulator** | Instrument registry, margin/funding/liquidation engine, ledger accounts, derivative risk rules, offline fixture replay and backtest. Can be built in parallel with F1. | All invariant/golden tests green; replay deterministic. |
| **F3 – Paper futures trading** | Predictor → proposal → risk → simulated fill on a PAPER futures account; dashboard section with clear PAPER labelling. Disabled by default. | Owner explicitly activates a policy (same DRAFT/ACTIVATE/PAUSE/STOP lifecycle as `standing-paper-policy/v1`). |

### 7.2 Account and currency

- A futures paper position lives in its **own PAPER `FinancialAccount` with
  `productKind = PERP_FUTURES`** and base currency **USD** (already reserved in
  the currency registry), because perpetuals are quoted and margined in USD and
  FX conversion is still a non-goal. Builder's call; see section 10.
- Spot accounts are untouched. An account is spot or futures, never both.

### 7.3 Instruments

New registry `perp-instrument-registry/v1`, initially `BTC-USD-PERP` and
`ETH-USD-PERP` (exact venue symbols set in F0). Each entry fixes:
contract size and quantity scale, price scale, minimum increment, maker/taker
fee bps, maintenance-margin bps, max leverage allowed by policy, funding
interval. Immutable once used, like the asset registry.

### 7.4 Predictor: `directional-signal/v1`

- Input: closed bars of the mark price at a fixed interval (proposed 1h) with
  `availableAt <= decisionTimestamp`; funding rate as a cost input.
- Output: `{ direction: LONG | SHORT | FLAT, horizonBars, inputsHash, explanation }`.
- Proposed rule (deterministic, integer math): trend from fast vs slow moving
  average of closes, confirmed by momentum over N bars; `FLAT` when the trend
  is weak or recent volatility exceeds a cap. Exact parameters are fixed and
  versioned in F1 before the first scored run; changing them makes `v2`.
- Scoring: each prediction is resolved after `horizonBars`. Record gross move in
  bps, modeled cost in bps (round-trip taker fee + slippage + funding over the
  horizon), and net result. Hits count only when the net result is positive.

### 7.5 Margin, P&L, funding, liquidation (`perp-margin/v1`)

All in integer atoms, rounding conservative against the account (losses and
fees round up, gains round down), recorded per calculation as in
`m1-rounding/v1`.

- Notional = |quantity| × mark price.
- Initial margin = notional ÷ leverage; leverage is an integer from 1 to the
  policy cap.
- Unrealized P&L: long = qty × (mark − entry); short = qty × (entry − mark).
- Funding at each interval: long pays and short receives when the rate is
  positive, reversed when negative; amount = notional × rate.
- Maintenance margin = notional × maintenance-margin bps.
- **Liquidation** when margin + unrealized P&L ≤ maintenance margin, evaluated
  on every mark update the simulator sees. The position is closed at the
  liquidation price plus a liquidation fee; loss is capped at posted margin, so
  account cash can never go negative.
- Fill price: mark ± half spread ± slippage, against the trader
  (`perp-execution/v1`), MARKET only, full-or-no-fill.

### 7.6 Ledger

New account classes per futures account (all USD):

- `ASSET: futures margin posted` — cash moved in when a position opens, out when
  it closes.
- `INCOME/EXPENSE: realized futures P&L` — on close or liquidation.
- `EXPENSE: futures fees`, `EXPENSE/INCOME: funding`, `EXPENSE: liquidation fee`.
- Unrealized P&L is a **projection**, not a journal, recomputed from position +
  latest eligible mark price, like `portfolio-valuation/v1`.

Every open, close, funding accrual and liquidation is one balanced, idempotent
journal with an audit event. Positions are a projection rebuildable from
journals.

### 7.7 Risk rules: `perp-risk-policy/v1`

Evaluated in priority order after platform/account/kill-switch gates; each has
a stable ID, explicit inputs and a human explanation. Proposed defaults:

| Rule | Default |
|---|---|
| Account is PAPER and `PERP_FUTURES` | reject otherwise |
| Instrument in allowlist, price fresh (`maxPriceAgeMs`) | reject/halt |
| Leverage ≤ policy cap | **3x** |
| Margin per position ≤ share of account equity | 10 % |
| Total margin in use ≤ share of equity | 30 % |
| Liquidation price at least X away from entry | ≥ 2 × stop distance |
| Every position has a stop-loss | required; stop ≤ 3 % adverse move |
| Daily realized + unrealized loss | halt new positions at 5 % of start-of-day equity |
| Drawdown from high-water mark | pause policy at 15 % |
| One position per instrument; no flip in the same decision (close first) | reject |

Stops are simulated: checked on each mark update, filled at the stop price plus
slippage. Defaults are product examples, not advice, and are locked in
`FINANCIAL_POLICIES.md` before F2 merges.

### 7.8 Dashboard

A separate "Futures (paper)" section: open positions with direction, leverage,
entry, mark, liquidation price, margin, unrealized P&L; closed trades; funding
paid/received; the scoreboard for shadow and paper side by side. Persistent
`PAPER – simulated, not real money` labelling. No wording about expected or
fast profit.

## 8. Tests required

- Golden examples for long and short P&L, funding both signs, maintenance
  margin and the exact liquidation boundary (equality case).
- Invariants: cash never negative; loss per position ≤ posted margin; every
  journal balances; projection = rebuild from journals.
- Idempotency of open/close/funding/liquidation commands; replay determinism.
- Look-ahead tests for predictor and fills.
- Risk-veto tests for each rule; leverage cap cannot be bypassed via input.
- Spot regression: `m1-risk-policy/v1` rule 7 still rejects spot shorts.

## 9. Out of scope until a separate approved phase

Real-money futures: needs a new proposal covering legal and regulatory review
for Norway/EEA (leveraged crypto derivatives for retail are restricted in
several jurisdictions), venue choice, key handling, and the owner's explicit
authorization. Nothing in F0–F3 prepares an execution path.

## 10. Calls made by the designer (owner may override)

1. Futures runs in a separate USD PAPER account, not inside the NOK spot
   account.
2. Perpetuals only (no dated futures) on BTC and ETH.
3. Leverage cap 3x and the other risk defaults in 7.7.
4. 1h decision interval; trend + momentum predictor.
5. F1 and F2 built in parallel; F3 waits for both gates.
6. F1 exit gate proposal: ≥ 300 scored predictions and positive net expectancy.

## 11. Left to the builder

File/module layout, migration names, exact predictor parameters (fixed before
the first scored run), and the data-source qualification document in F0.
