# BTC trend-following paper study — pre-registration

Status: APPROVED — owner (Robert, 2026-12-17).
Scope: offline research and, if it passes, paper/shadow only. `PAPER_ONLY` stays on. No real orders, keys or account endpoints. No change to directional-signal v1/v2, their scoring or trading code.

## 1. Question

Does a slow time-series-momentum rule on BTC perpetual futures (positions held for days to weeks, long or short) earn more after costs and funding than (a) a 4 % cash hurdle and (b) simply holding BTC, with smaller drawdowns?

Why this, after two negative studies: trend-following is the futures pattern with the longest published track record, and it trades rarely, so costs matter far less than in v1/v2 (12–96 h horizons). The honest caveat is in §8: one asset and under three years of data is weak evidence either way.

## 2. Data (no new acquisition)

- **Price:** hourly `PF_XBTUSD` mark candles already in the local cache from the SEC 8-K study, 2024-01-01 → 2026-12-16 19:00Z (25,939 candles). Reuse for this study needs owner approval.
- **Funding:** the cached Kraken historical funding (observed from 2025-12-10). Before that, the existing `directional-cost/v2` fallback applies, unchanged; every day that uses it is flagged.
- **Daily bars:** built from hourly candles; a day's close is the close of the 23:00Z hourly candle, available at 00:00Z. Candle `time` = interval open; a price is available at interval end. A day with any missing hourly candle is a gap: no signal update that day, position kept.

## 3. Rules (fixed now; no tuning after seeing results)

- **Lookbacks:** 20, 60 and 120 days (my pick; common, round values, chosen before looking).
- **Signal per lookback:** +1 if the close-to-close return over the lookback is > 0, else −1.
- **T1 — combined, long/short (primary):** target position = mean of the three signals, i.e. one of −1, −⅓, +⅓, +1 times one unit of notional.
- **T2 — long-only variant:** same mean, but negative values become 0 (flat). Reported because BTC rose over much of the window and shorting it is a real risk.
- **Timing:** signals computed from the 00:00Z daily close; the new position is filled at the close of the 00:00Z–01:00Z hourly candle (i.e. one hour later), never at the price that produced the signal.
- **Warm-up:** first position on the first day with 120 days of history (≈ 2024-04-30). Results are measured from then to the window end.
- **Benchmark B — buy and hold:** long one unit of perp from the same start to the end, same costs and funding.

## 4. Accounting

- **Capital:** one unit of notional at the start, held as full margin (1× leverage). Returns are on that capital; no compounding of position size.
- **Costs:** `directional-cost/v2` per-side perp cost (13 bps), charged on every change in position size (e.g. +⅓ → +1 pays on ⅔ of a unit). Reused, not duplicated.
- **Funding:** hourly, on the position held in that hour: longs pay positive funding, shorts receive it. Observed where available, else the v2 fallback, flagged.
- **Liquidation:** not possible at 1× with full margin; still report the worst 24-hour adverse move against the position held.

## 5. Results reported

For T1, T2 and B: net annualised return; annualised volatility of daily net returns; return/volatility ratio; maximum drawdown; number of position changes and total costs; funding paid/received (observed vs fallback separately); net return per calendar year (2024 partial, 2025, 2026). Also, for information only, T1 run with each single lookback (20, 60, 120) alone.

## 6. Decision rule (fixed now)

T1 or T2 is a **trend candidate** only if **all** hold:

1. Net annualised return > **4 %** (cash hurdle; owner may change it before the run, not after).
2. Return/volatility ratio higher than B's.
3. Maximum drawdown smaller than B's.
4. Net return positive in at least 2 of the 3 calendar years.
5. Robustness: at least 2 of the 3 single-lookback versions of T1 have positive net return (guards against one lucky lookback).

Otherwise: **no trend edge demonstrated.** T1 and T2 are judged separately; both are reported regardless.

## 7. Only if a candidate passes: forward shadow phase

Add it as a new shadow track, `directional-signal/v3`, in the existing shadow infrastructure (paper only, `PAPER_ONLY`), run for at least 3 months, and apply the same decision rule to the forward period. Live trading is out of scope for this study.

## 8. Limitations (known in advance)

- One asset, about 2.6 years after warm-up: only a handful of independent trends. A pass is weak evidence; a fail does not disprove trend-following in general (published evidence uses many markets over decades).
- Funding before 2025-12-10 uses the fallback, which may over- or under-state the true cost of holding.
- Mark price is a proxy for fills; real slippage on larger sizes is not modelled.
- Personal research only. Commercial use of Kraken market data requires Kraken's prior permission (marketdata@kraken.com).
