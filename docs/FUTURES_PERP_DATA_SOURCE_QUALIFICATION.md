# PAPER futures — perpetuals data-source review (F0)

**Review date:** 2026-12-10
**Status:** comparative documentation review only. No provider is approved, no
endpoint was called, no account or credential was created. Official
documentation lookup only. Linear: ROB-202. Design:
[Paper futures design](superpowers/specs/2026-12-10-paper-futures-long-short-design.md).

## Scope

The F1 shadow predictor (`directional-signal/v1`, `directional-cost/v2` in
[Financial Policies §12](FINANCIAL_POLICIES.md)) needs, for `BTC-USD-PERP` and
`ETH-USD-PERP`:

1. closed 1-hour **mark-price** candles with unambiguous open/close time;
2. **funding-rate history** with its interval and sign convention;
3. a published **taker fee** schedule to check the cost assumptions;
4. public access (no account, no trading-scope key), known limits and usage
   terms.

F2 additionally needs contract size, tick size and maintenance-margin tiers.
Access restrictions for real trading from Norway are recorded only as context;
F0–F3 never trade.

`DOCUMENTED` = stated in the cited official source. `INFERRED` = our reading of
it. `UNKNOWN` = not established by the reviewed official sources.

## Comparison

| Need | Kraken Derivatives (Futures API) | Coinbase derivatives (INTX → Deribit) |
|---|---|---|
| Venue status | Active. DOCUMENTED: Kraken offers perpetual and fixed-maturity derivatives to EEA clients under a MiFID II licence ([EEA offering](https://support.kraken.com/no/articles/derivatives-offerings-for-eea-clients)). | DOCUMENTED: on 2026-10-01 Advanced Trade moved international derivatives from INTX to a Deribit-powered gateway and INTX perpetuals trading ended ([Coinbase derivatives overview](https://docs.cdp.coinbase.com/coinbase-app/advanced-trade-apis/guides/derivatives/overview)). |
| 1h mark-price candles | DOCUMENTED: public charts API `GET https://futures.kraken.com/api/charts/v1/{tick_type}/{symbol}/{resolution}` with tick types `spot`, `mark`, `trade` and resolution `1h`, no security scheme ([Market candles](https://docs.kraken.com/api-reference/candles/market-candles.md)). Candle time semantics (open vs close stamp) and maximum history: UNKNOWN. | INTX documents aggregated candles ([INTX instruments](https://docs.cdp.coinbase.com/international-exchange/concepts/instruments.md)), but INTX is now read-only (above). Deribit-gateway mark-price candles: UNKNOWN. |
| Funding history | DOCUMENTED: `GET https://futures.kraken.com/derivatives/api/v3/historical-funding-rates`, no security scheme, returns `relativeFundingRate` ([Historical funding rates](https://docs.kraken.com/api-reference/historical-funding-rates/historical-funding-rates.md)). | DOCUMENTED: `public/get_funding_rate_history` returns hourly funding data for a PERPETUAL instrument on the Deribit gateway ([Funding rate history](https://docs.cdp.coinbase.com/api-reference/market-data/public-get_funding_rate_history.md)). |
| Funding interval | DOCUMENTED for Kraken MTF linear contracts: perpetual funding is paid hourly in USD and settles at the end of each one-hour funding period ([Kraken MTF linear contract specifications](https://support.mtf.kraken.com/hc/en-us/articles/25499987607837)). That this applies to the exact BTC/ETH contracts available to this product: INFERRED. | DOCUMENTED: hourly values (same source as above). |
| Taker fee | UNKNOWN for BTC/ETH perpetuals. The fee article's only maker/taker table is a promotional schedule for xStocks, index, equity and commodity perpetuals; crypto contracts stay on the main schedule, which the article links to but does not list ([Fee schedule](https://support.kraken.com/hc/en-us/articles/360048917612-Fee-Schedule), main schedule at [kraken.com fee schedule](https://www.kraken.com/features/fee-schedule#futures), not reviewed). | UNKNOWN for the Deribit-gateway retail tier in the reviewed sources. |
| Contract specs / margin | DOCUMENTED: linear Multi-M perpetual specs list min lot, tick size, max position and margin class per symbol, with leverage by position size in a separate margin schedule ([Linear Multi-M specs](https://support.kraken.com/ca/articles/4844359082772-Linear-Multi-Collateral-Perpetual-Contract-Specifications)). Exact BTC/ETH values: not extracted here (F2). | UNKNOWN. |
| Symbols | INFERRED: linear USD perpetuals use `PF_` symbols (e.g. `PF_XBTUSD`, `PF_ETHUSD`); legacy inverse uses `PI_XBTUSD`. Exact mapping must be confirmed from the instruments endpoint. | UNKNOWN. |
| Rate limits (public charts/funding) | UNKNOWN. | UNKNOWN. |
| Storage/display/licence terms | UNKNOWN. | UNKNOWN. |
| Real trading from Norway (context only) | DOCUMENTED: EEA futures clients complete an appropriateness questionnaire and give a TIN ([EEA offering](https://support.kraken.com/no/articles/derivatives-offerings-for-eea-clients)). Not used by this product. | UNKNOWN. |

## Effect on `directional-cost/v2`

- The assumed taker fee (6 bps per side) is **not yet checked** against a
  documented BTC/ETH fee: the reviewed article does not list the main crypto
  schedule. Confirming it is evidence item 6 below.
- Kraken MTF documents **hourly** funding. `directional-cost/v2` scores funding
  per hourly slot and charges a fallback cost for any hour without an event, so
  a gap in the funding series cannot score as zero.
- Half spread (2 bps) and slippage (5 bps) are not documented by either venue;
  they stay scenario assumptions.

## Conditional recommendation

**First technical candidate (conditional, not approved): Kraken Derivatives
public market data** — `mark` 1h candles from the charts API and historical
funding rates, for the linear USD BTC and ETH perpetuals. It is the only
reviewed venue that is active, documents public mark-price candles at 1h, and
documents hourly funding (Kraken MTF). Its crypto fee tier still has to be confirmed (evidence item 6). Coinbase's international
perpetuals moved to a new gateway on 2026-10-01; revisit only if Kraken fails
the checks below.

## Required evidence before source approval

1. Candle time semantics: whether `time` is bar open or close, timezone, and
   whether the latest (unclosed) bar is returned.
2. History depth for 1h mark candles and funding, and pagination behaviour.
3. Public rate limits for the charts and funding endpoints.
4. Usage, storage and display terms for Kraken market data in a private,
   non-commercial simulation.
5. Exact symbols, contract size, tick size and maintenance-margin tiers for
   BTC and ETH linear perpetuals (needed for F2).
6. The main crypto perpetual fee schedule (lowest tier maker/taker) from the
   official fee schedule page, to confirm or replace the 6 bps assumption.
7. A transport plan in the style of
   [Standing PAPER market source review](STANDING_PAPER_MARKET_SOURCE_REVIEW.md)
   (fixed host/path allowlist, deadlines, bounded body, exact decimal parsing,
   immutable receipts), reviewed before any network call.

No endpoint may be called, and no scheduled run enabled, until Robert approves
the source and authorizes the run.
