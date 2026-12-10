# PAPER perpetual futures simulator (F2)

Linear: ROB-204. Design:
[Paper futures design](superpowers/specs/2026-12-10-paper-futures-long-short-design.md) §7.2–7.7.
Policies: [Financial Policies §13](FINANCIAL_POLICIES.md)
(`perp-instrument-registry/v1`, `perp-margin/v1`, `perp-execution/v1`,
`perp-risk-policy/v1`).

The simulator opens simulated long and short positions on BTC and ETH
perpetuals with isolated margin (1–3x), fees, hourly funding, stops and
liquidation, and books every step as a balanced ledger journal. It is PAPER
only: it never routes an order and never touches real money. Results are
simulated, not forecasts or advice. Instrument values are **synthetic
placeholders** until a data source is approved.

## Modules

| Module | Responsibility |
| --- | --- |
| `src/domain/futures/perp/perp-policies.ts` | Versions, synthetic instrument registry, execution and risk parameters. |
| `src/domain/futures/perp/perp-math.ts` | Notional, initial and maintenance margin, unrealized P&L, liquidation price (rounded so liquidation is never late). |
| `src/domain/futures/perp/perp-execution.ts` | Open/close fills at mark ± 7 bps with a 6 bps fee; realized P&L; signed funding. |
| `src/domain/futures/perp/perp-ledger.ts` | USD ledger accounts and open, close, funding and liquidation journals. |
| `src/domain/futures/perp/perp-risk.ts` | `perp-risk-policy/v1` veto with stable reason codes. |
| `src/domain/futures/perp/perp-simulator.ts` | Account state: open, close, stops at the mark, liquidation that consumes the posted margin, funding, projection. |
| `src/application/futures/run-perp-paper-replay.ts` | Offline replay that trades the F1 signal: sizing at just under 10 % of equity as margin, stop 290 bps from the mark, 4-hour horizon, UTC daily-loss halt and drawdown pause. |

## Safety properties (tested)

- Every journal balances; cash is never negative after any journal.
- At close or liquidation, a position's realized loss plus its close or
  liquidation charge never exceeds its posted margin; a gap through both stop and
  liquidation price is a liquidation, not a stop. The open fee and funding are
  charged to cash separately.
- Funding that cash cannot cover fails closed; marks and stops in the wrong
  price unit are rejected.
- A rejected proposal has no ledger effect; after the daily-loss halt no new
  position opens for the rest of the UTC day.
- Posted margin always equals the margin of open positions.
- The daily-loss baseline is equity before the first bar of each UTC day, so a
  loss on that bar counts toward the halt.

## Local demo

```sh
npm run futures:paper-demo
```

Replays 500 synthetic hourly BTC bars with synthetic hourly funding at 3x and
prints trades, liquidations, rejected proposals, net result, max drawdown and
ending equity. The synthetic series has trends built in, so its numbers say
nothing about real markets. No network, database or scheduler call.

## Persistence (F2b-1)

Migration `supabase/migrations/20261210120000_perp_paper_persistence.sql` adds:

- `financial_accounts.product_kind` (`SPOT` default, `PERP_FUTURES`). A
  `PERP_FUTURES` account must be PAPER and USD, cannot change product, and each
  owner has at most one. It gets seven ledger accounts: `CASH`,
  `VIRTUAL_CONTRIBUTED_CAPITAL`, `PERP_MARGIN_POSTED`, `PERP_REALIZED_PNL`,
  `PERP_FEES`, `PERP_FUNDING`, `PERP_LIQUIDATION_FEES`.
- Journal types `SIMULATED_PERP_OPEN`, `_CLOSE`, `_FUNDING`, `_LIQUIDATION`,
  allowed only on `PERP_FUTURES` accounts; spot settlements only on `SPOT`.
- Append-only, owner-readable tables `perp_paper_runs`, `perp_paper_positions`,
  `perp_paper_position_closes`, `perp_paper_funding_postings`,
  `perp_paper_rejections`.

`src/infrastructure/postgres/perp-paper-repository.ts`:

- `createOwnedPerpPaperAccount(actorId)`: one account per owner, safe under
  concurrent requests.
- `persistReplayRun(...)`: runs the offline replay itself and stores every
  journal and record in one transaction with the account row locked. Same key and
  input returns the stored run; a different input is `IDEMPOTENCY_CONFLICT`; a
  second run on a non-empty account is `PERP_ACCOUNT_NOT_EMPTY`.
- `rebuildPerpAccountState(accountId)`: reproduces the in-memory simulator
  state from the database (tested equal).
- `loadOwnedPerpPaperStatus(actorId)`: owner-only balances, open positions, the
  latest 50 closes and the latest run, labelled PAPER.

The migration is **not applied to the hosted project**. That needs Robert's
explicit go-ahead. Tests run against a task-owned local PostgreSQL via
`npm run test:standing-paper:postgres`.

## Not yet built

The dashboard section (F2b-2), any worker or schedule (F3, needs an approved
data source), and real instrument values from the approved source. F3 stays off
until Robert activates a policy.
