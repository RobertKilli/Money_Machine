# Futures live shadow (F1 live) and futures dashboard — design

Status: **approved by the owner on 2026-12-10.** Linear: ROB-203 (live part), ROB-204.
Parent design: [Paper futures design](2026-12-10-paper-futures-long-short-design.md).

## 1. Intent and why

Robert wants futures and real market data visible in Money Machine now. The
chosen approach (A, 2026-12-10) is to run the F1 shadow predictor on **real
public Kraken Derivatives market data** every hour, store the bars, funding and
predictions, score them, and show them in a new futures section of the
dashboard. No positions are opened; paper futures trading (F3) stays behind the
agreed gate (≥ 300 scored directional predictions and a positive net result).

The dashboard gets a **Nybegynner / Avansert** switch. A new user should be able
to follow what the bot does without trading knowledge; an advanced user wants
the technical terms and values.

## 2. Goals

- G1. Read-only adapter for Kraken Derivatives public data: 1h **mark** candles
  and historical funding for BTC and ETH linear perpetuals. No key, no account.
- G2. Store closed bars and funding in PostgreSQL, append-only and idempotent.
- G3. An hourly job that backfills any missed hours, runs `predictDirection` for
  every new closed bar, stores the prediction, and scores predictions whose
  horizon has passed (`directional-cost/v2`).
- G4. Dashboard page `/dashboard/futures` with latest mark price, latest
  prediction, recent predictions and the scoreboard, in two views.
- G5. Fail closed: bad, late, gapped or unparseable data stops the run for that
  instrument without writing predictions.

## 3. Non-goals

- Opening positions, paper or real (F3). Any order endpoint, API key or account.
- Making money for anyone: the newbie view explains, it does not promise.
- ML predictors, other instruments, WebSocket streaming.

## 4. Anti-goals

- Wording that presents predictions or scores as expected profit, advice or a
  forecast; the newbie view must state plainly that this is a simulation and
  that leveraged futures can lose money fast.
- Look-ahead: using an unclosed candle, or a candle stamped in a way we have not
  verified, as if it were closed.
- A schedule that runs without the existing two-variable approval pattern.

## 5. Facts from the source review (2026-12-10)

- Candles: `GET https://futures.kraken.com/api/charts/v1/{tick_type}/{symbol}/{resolution}`,
  `tick_type` `mark`, `resolution` `1h`, `from`/`to` in epoch seconds, `count`;
  response `candles[{time (epoch ms), open, high, low, close (decimal strings), volume}]`
  and `more_candles`. **Not documented:** whether `time` is open or close, whether
  the unclosed candle is returned, history depth.
- Funding: `GET https://futures.kraken.com/derivatives/api/v3/historical-funding-rates?symbol=PF_XBTUSD`;
  `rates[{timestamp (ISO, start of the period), fundingRate, relativeFundingRate}]`
  ascending; **not documented:** interval, units, history depth.
- Both endpoints declare no authentication. Kraken states public Derivatives
  endpoints have no rate-limit cost, but historical data is rate-limited per IP.
- Instruments: `GET https://futures.kraken.com/derivatives/api/v3/instruments`
  gives `contractSize`, `tickSize`, `contractValueTradePrecision`,
  `retailMarginLevels`, `maxRelativeFundingRate` (for F3's real registry).

## 6. Design

### 6.1 Approaches (chosen: A)

| | Approach | Trade-off |
|---|---|---|
| **A** | Live shadow on real data + futures dashboard | Real data and a live page fast; no positions until the gate. |
| B | Live paper trading now (F3) | Skips the shadow gate. Rejected by the owner's choice. |
| C | Dashboard with a simulate button on synthetic/historical data | Shows something today, but not real data. |

### 6.2 Adapter `kraken-perp-public/v1` (infrastructure)

- Fixed host and path allowlist (`futures.kraken.com`, the two paths above),
  GET only, no credentials, connect 2 s / total 5 s deadline, 256 KiB body cap,
  ≥ 1 s between calls, `User-Agent` naming Money Machine. Same shape as
  `kraken-post-trade-transport`.
- Symbols: `BTC-USD-PERP → PF_XBTUSD`, `ETH-USD-PERP → PF_ETHUSD` (verified by
  the instruments endpoint on first run; mismatch stops the run).
- Exact decimal parsing with `kraken-exact-values` into price atoms at scale 2
  (cents per whole unit); prices that need more than 2 decimals round **down**
  for the close used in the signal (the policy is ratio-based) and the original
  string is kept.
- **Time rule (fail-safe):** `time` is treated as the bar **open** time. A candle
  is accepted as closed only if `time % 3_600_000 = 0` and
  `time + 3_600_000 ≤ fetchedAt − 60_000`. If Kraken actually stamps close time,
  this only delays use by one hour; it can never look ahead. `availableAt` is
  the fetch time.
- Funding: `relativeFundingRate` × 1,000,000 → ppm (exact, rounded toward zero);
  `fundingTime` = `timestamp` + the observed spacing; spacing must be constant
  (1h or the documented 4h example) inside a response or funding is marked
  unavailable and `directional-cost/v2`'s hourly fallback cost applies.

### 6.3 Storage (migration `perp_market_data`)

- `perp_market_bars(instrument_id, open_time, close_time, close_price_atoms, price_scale, close_original, source, available_at, fetched_run_id, primary key(instrument_id, open_time))`
- `perp_funding_rates(instrument_id, funding_time, rate_ppm, rate_original, source, available_at, primary key(instrument_id, funding_time))`
- `perp_shadow_runs(id, started_at, finished_at, outcome, per-instrument status jsonb, error_code)`
- `perp_shadow_predictions(instrument_id, decision_bar_close_time, prediction jsonb incl. input hash, direction, reason_code, mode LIVE|BACKFILL, created_run_id, primary key(instrument_id, decision_bar_close_time))`
- `perp_shadow_scores(instrument_id, decision_bar_close_time, gross/cost/funding/net bps, hit, scored_at, primary key same)`
- All append-only; market data is not owner data, so reads go through the
  server only (RLS on, no client grants). Inserts are `on conflict do nothing`;
  a conflicting **different** value for an existing key stops the run
  (`MARKET_DATA_REVISION`) instead of overwriting.

### 6.4 Hourly job `futures-shadow-tick`

- GitHub Actions workflow `futures-shadow-schedule.yml`, cron at minute 7 every
  hour, gated like the spot worker by `vars.MM_FUTURES_SHADOW_ENABLED == 'true'`
  and `vars.MM_FUTURES_SHADOW_APPROVED == 'true'`, `workflow_dispatch` for a
  manual run. Uses the existing `MM_PAPER_DATABASE_URL` secret.
- Each run, per instrument: fetch the last 72 hours (covers missed schedules),
  validate, store new bars and funding, then for every stored closed bar without
  a prediction and with ≥ 49 bars of history, predict at that bar's
  `availableAt`; then score every prediction whose exit bar is stored. Fully
  idempotent; a skipped hour is filled by the next run.
- One run lock (`pg_advisory_xact_lock`) so two runs cannot interleave.
- **Live vs backfill.** Each prediction is made on the stored series cut at its
  decision bar (never later bars), with the signal's availability set to
  `closeTime + 60 s` for every bar in that cut. A prediction is `LIVE` when its
  bar was fetched within 2 hours of closing and `BACKFILL` otherwise (first run,
  missed schedules). Both are stored and scored; **only `LIVE` predictions count
  toward the F1 gate** and are what the newbie view reports, so a 72-hour
  backfill cannot fill the gate at once.

### 6.5 Dashboard `/dashboard/futures`

- Server route `GET /api/dashboard/futures-shadow` (authenticated users; market
  data is shared, not owner-scoped) returns: per instrument the latest mark,
  latest prediction, last 24 predictions with scores, the scoreboard
  (`buildScoreboard`), data freshness, and the last run outcome.
- Client panel with a **Nybegynner / Avansert** switch, remembered per browser
  (localStorage in try/catch; default Nybegynner).
  - **Nybegynner:** price in USD; one sentence per instrument such as "Boten
    tror BTC vil stige de neste 4 timene, men handler ikke ennå — dette er en
    test"; a simple track record ("Av 120 spådommer var 54 % riktige etter
    kostnader"); a traffic-light for data freshness; a fixed box explaining what
    long/short and leverage mean and that this is a simulation that can lose.
  - **Avansert:** mark in atoms and USD, direction and reason code, trend /
    momentum / volatility in bps, cost, funding and net bps per prediction,
    hit rate, net expectancy, max drawdown, gate progress (n / 300), input hash,
    policy versions, source and fetch times.
- Link from `/dashboard` and `/dashboard/paper`.

## 7. Tests

- Adapter: parsing golden responses (fixtures copied from the documented
  shapes), the time rule (unclosed and misaligned candles rejected), host/path
  allowlist, body cap, timeouts, malformed JSON — no network in tests.
- Job: backfill after a gap, idempotent re-run, revision conflict stops, gapped
  series produces no predictions, scoring after the horizon, advisory lock.
- PostgreSQL integration for the new tables (task-owned DB, same runner).
- Dashboard: read model shape, both views render the same data, newbie copy
  contains the simulation/risk statement, no bigint in JSON.

## 8. Calls made by the designer

1. Kraken Derivatives public REST, 1h mark candles; `time` treated as open time
   with the fail-safe rule above.
2. GitHub Actions hourly with catch-up, behind two new repository variables;
   not Vercel Schedules (plan/limits unknown).
3. Market data shared across users (not owner-scoped), read only server-side.
4. Newbie view is the default.

## 9. Needs the owner's explicit go-ahead before it runs

- Calling Kraken's public endpoints from the job.
- Setting `MM_FUTURES_SHADOW_ENABLED` and `MM_FUTURES_SHADOW_APPROVED` to `true`.
- Applying the `perp_market_data` migration to the hosted project.
