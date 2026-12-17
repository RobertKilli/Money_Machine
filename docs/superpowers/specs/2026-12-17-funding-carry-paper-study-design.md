# Funding-carry paper study — pre-registration

Status: APPROVED — Robert, 2026-12-17. Approval authorizes the registered research-only study and reuse of the already-cached Kraken historical funding and hourly mark responses from the SEC 8-K study. It does not authorize any new fetch. Record the SHA-256 of this approved registration in the detached evidence file before reading any study data.
Scope: research and paper only. `PAPER_ONLY` stays on. No real orders, positions, keys or account endpoints.

## 1. Question

Does a delta-neutral BTC funding-carry position (long BTC spot, short the same notional of Kraken `PF_XBTUSD`) earn a positive return after all costs, and does it beat a cash hurdle, over the period where we have observed hourly funding?

Why test this: the return has a structural source (longs paying for leverage), not a price forecast. The draft's first description of cached funding (2025-12-10 to 2026-12-17, 8,919 hourly rates; about 3.6% annualised before costs, positive in 67% of hours and negative in 3 of 13 calendar months) is descriptive, not a test, and ignores costs, basis and margin.

## 2. Data

- **Funding:** reuse the already-cached Kraken historical funding response from the SEC 8-K study; observed funding only, with no fallback funding in this study.
- **Perp price:** reuse cached hourly mark candles from the SEC 8-K study; use only the funding window.
- **Spot leg price:** Kraken Futures `spot` (index) hourly candles for `PF_XBTUSD`, from 2025-12-10 through the acquisition date. This is new acquisition and requires separate approval of its exact hash-pinned request plan before any fetch (public endpoint, 1 request/second, resumable cache, plan-derived hard cap, retry allowance, no raw series committed).
- **Window:** first observed funding hour (2025-12-10T09:00Z) through the last settled hour at acquisition. Fix the window in the approved request plan and bind it to its hash.
- Candle `time` is interval open; a price is available at interval end, matching the event study rule.

## 3. Strategies (fixed; no tuning after seeing results)

- **S0 — always on:** enter at the first hour of the window, hold to the last, no rebalancing except as in §4.
- **S1 — funding filter:** hold only while the trailing 168-hour mean relative funding, annualised, is above 10%; exit when it falls below 0%. Evaluate once per hour using only funding already published. Thresholds are fixed.

Both: equal notional on both legs at entry; one unit of notional = 1 BTC-equivalent, results reported per unit of capital.

## 4. Accounting

- **Funding:** received by the short perp leg each hour = relative funding × perp notional (sign as Kraken reports; negative funding is paid).
- **Costs (per entry or exit, each leg):**
  - perp: existing `directional-cost/v2` per-side cost (13 bps per side, 26 bps round trip) — reused, not duplicated.
  - spot: Kraken Pro lowest spot volume tier taker fee is **0.80% = 80 bps per side**. Source: [Kraken Support, Cross-Platform Fee Tiers Explained](https://support.kraken.com/articles/cross-platform-fee-tier-changes), Tier 1, $0+ spot volume, taker 0.80% (accessed 2026-12-17). The registered spot cost is `max(80 bps, 40 bps) = 80 bps per side`.
- **Basis:** P&L of (spot − mark) between entry and exit is included; report it separately.
- **Capital:** spot notional + perp margin of 50% of notional (perp leverage 2×) = 1.5 × notional. Returns are on this capital.
- **Rebalance rule:** if BTC moves so that perp margin falls below 25% of notional, rebalance the legs back to equal notional and margin; each rebalance pays per-side costs on the traded amount. Count rebalances.
- **Liquidation check:** report the worst hourly mark move against the short leg within any 24 h and whether a 2× short would have hit its maintenance margin before a rebalance; any such hour is a failure flag.

## 5. Results reported

For S0 and S1: net annualised return on capital; funding received; costs; basis P&L; number of entries/exits and rebalances; max drawdown of hedged P&L; monthly net returns and number of negative months; liquidation flags.

## 6. Decision rule (fixed)

A strategy is a **carry candidate** only if all hold:

1. Net annualised return on capital > **4% cash hurdle** (owner-set for this study before the run).
2. At most 4 calendar months in the window have negative net return.
3. No liquidation flag.

Otherwise: **no carry edge demonstrated.** Judge S0 and S1 separately; report both regardless.

## 7. Then, only if a candidate passes: forward paper phase

Eight weeks of live paper tracking with the existing paper-trading infrastructure (`PAPER_ONLY`): same rules, live funding and prices, recorded hourly. Apply the same decision rule to the forward period. Live trading is entirely out of scope.

## 8. Limitations (known in advance)

- One year of funding is one market regime; a bull-funding year can flatter carry.
- Spot index is a proxy for a real spot fill; real spot prices, fees and slippage differ.
- Exchange/custody risk and counterparty failure are not modelled and are the main real-world risk of this trade.
- Personal research only. Commercial use of Kraken market data requires Kraken's prior permission (marketdata@kraken.com).
