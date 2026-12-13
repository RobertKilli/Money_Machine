# Perp mark-price monitor (F3 prerequisite) — design

Status: proposed, awaiting owner approval. Nothing here is built or activated.

## Intent
F3 will hold leveraged PAPER positions. Stop-loss and liquidation must be checked against the
latest mark price every minute, not once an hour. The hourly shadow job (GitHub Actions) cannot
do that. This monitor records one mark price per minute per instrument, outside GitHub Actions,
and says plainly when data is missing or stale.

## Goals
- Store the mark price of BTC-USD-PERP and ETH-USD-PERP once per minute, exactly (atoms + scale 2).
- Heal short gaps by itself; make long gaps visible.
- Give F3 a fail-closed freshness rule: no fresh mark, no new position and no "all is well".

## Non-goals / anti-goals
- No positions, orders, liquidation logic or risk rules (that is F3).
- No Kraken keys, no private endpoints, no execution path of any kind. Public data only.
- Not sub-minute. Not real money. A monitor that looks healthy while data is stale is a failure.

## Approaches
1. **Supabase pg_cron + Edge Function (chosen).** Same platform as the existing clock; no new vendor.
2. Vercel Schedules: app already there, but minute schedules need a paid plan.
3. Docker on the home NAS: free and always on, but depends on home power and network.

## Design (my calls, owner can change them)
- **Clock:** pg_cron job `perp-mark-monitor` every minute calls the Edge Function `perp-mark-monitor`
  through pg_net. The call carries a shared secret from Vault (`mark_monitor_secret`); the function
  rejects calls without it.
- **Function:** for each instrument, fetch the last 10 one-minute mark candles from Kraken
  (`/api/charts/v1/mark/{symbol}/1m`), drop the still-open candle, parse with the existing exact
  parser, insert with `on conflict do nothing`. Re-fetching 10 minutes heals gaps up to 10 minutes.
- **Code reuse:** the parser stays in `src/application/futures/kraken-perp-parser.ts` and is tested
  with the existing recorded fixtures. A build script bundles parser + function into one generated
  file under `supabase/functions/perp-mark-monitor/`, so the deployed code is the tested code.
- **Table `perp_mark_ticks`:** `instrument_id`, `minute_open_time`, `mark_price_atoms`,
  `price_scale`, `fetched_at`; primary key (instrument, minute). Append-only trigger, RLS on,
  anon/authenticated revoked, same as the other perp tables.
- **Health read model:** newest tick age and count of missing minutes in the last 60 minutes, per
  instrument. `STALE` when the newest tick is older than 3 minutes. Shown in the advanced futures view.
- **F3 rule (recorded now, enforced in F3):** a position may only be opened or kept valued when the
  newest tick is not STALE; otherwise the engine reports "no fresh price" and does nothing.
- **Kill switch:** `select cron.unschedule('perp-mark-monitor');`

## Needs the owner's explicit yes before it happens
Each of: applying the migration to Money_Machine, deploying the Edge Function, creating the Vault
secret (the owner types it, never the assistant), and scheduling the cron job.

## Left to the builder
Edge Function DB access (`SUPABASE_DB_URL`), bundler choice, exact health-view layout, test list.
Not confirmed: how long Kraken keeps 1-minute history (matters only for manual backfill of long gaps).
