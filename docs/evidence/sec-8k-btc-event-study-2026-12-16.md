# SEC 8-K BTC purchase event study — fixture run

**Status: FIXTURE DEMONSTRATION ONLY — no real filings or market history evaluated.** Values verify arithmetic, cost/funding reuse, matching, and report wiring. They are synthetic and must not be treated as an empirical study, profit claim, forecast, or edge conclusion.

- Pre-registration: [design](../superpowers/specs/2026-12-16-sec-8k-btc-event-study-design.md)
- Pre-registration SHA-256: 5ce198a5a50f3887d7d91d1c352771a7589be7f574e22e62845713cb2cb9428c
- Study version: sec-8k-btc-event-study/v1
- Baseline version/seed: sec-8k-btc-baseline/v1 / 0x8b7c2026
- Cost implementation: existing directional-scoring/v2 and directional-cost/v2; fixture round trip is 26 bps and funding is zero.
- Owner approval: SIGNAL_RESEARCH only, approved by Robert on 2026-12-16. Acquisition, storage, signalGeneration, scheduler and trading remain blocked.
- Synthetic filings excluded for missing/invalid acceptanceDateTime: 0

## Synthetic event rows

| Accession (synthetic) | Issuer | Event UTC | Reaction UTC | Pre-event drift bps | +1h net bps | +4h net bps | +24h net bps |
|---|---|---|---|---:|---:|---:|---:|
| 0000000001-26-000001 | Synthetic Issuer 1 | 2026-01-05T09:00:00.000Z | 2026-01-05T09:06:00.000Z | 10 | 4 | 4 | 4 |
| 0000000002-26-000002 | Synthetic Issuer 2 | 2026-01-12T09:00:00.000Z | 2026-01-12T09:06:00.000Z | 10 | 4 | 4 | 4 |

## Synthetic aggregate compared with matched baseline

| Horizon | Event n | Mean net bps | Median net bps | Hit rate bps | Net sum bps | Baseline n | Baseline mean net bps | Decision rule |
|---|---:|---:|---:|---:|---:|---:|---:|---|
| +1h | 2 | 4 | 4 | 10000 | 8 | 20 | -26 | NO_TRADABLE_EDGE (fixture only) |
| +4h | 2 | 4 | 4 | 10000 | 8 | 20 | -26 | NO_TRADABLE_EDGE (fixture only) |
| +24h | 2 | 4 | 4 | 10000 | 8 | 20 | -26 | NO_TRADABLE_EDGE (fixture only) |

The fixture demonstrates the arithmetic, but correctly fails the registered minimum event count (2 < 10) at every horizon. It provides no evidence about actual filings. Pre-event drift is reported separately from post-reaction returns.

## Limitations and next gate

No owner-reviewed accession labels or verified issuer CIKs were used. The issuer list remains a proposal with placeholders, and manual labels remain empty. The sparse synthetic series also leaves some matched baseline samples with data gaps. Repository tables are schema evidence only: hourly perp_market_bars and perp_funding_rates were introduced by migration 20261210180000_perp_market_data.sql; minute perp_mark_ticks by migration 20261213200000_perp_mark_ticks.sql. No hosted DB query or data fetch occurred; exact row coverage is unverified.

Kraken's documented 1-minute candle resolution is suitable in granularity, but history depth, timestamp meaning, gaps, funding completeness and usage rights remain unresolved in the source qualification proposal. Stop before any live SEC or market-data acquisition until Robert separately reviews and approves that source and a specific historical window. Few real BTC-purchase filings per year will leave low statistical power even after qualification.
