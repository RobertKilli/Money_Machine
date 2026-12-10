-- Public perpetual futures market data and the F1 shadow predictor's records (ROB-203).
-- Read-only data from Kraken Derivatives public endpoints; no account, key or order path.
-- Market data is shared, not owner data: the server reads it, client roles get nothing.

create table public.perp_shadow_runs (
  id uuid primary key default gen_random_uuid(),
  started_at timestamptz not null,
  finished_at timestamptz,
  outcome text check (outcome in ('OK', 'PARTIAL', 'FAILED')),
  instrument_status jsonb,
  check ((finished_at is null) = (outcome is null))
);

create table public.perp_market_bars (
  instrument_id text not null check (instrument_id in ('BTC-USD-PERP', 'ETH-USD-PERP')),
  open_time timestamptz not null,
  close_time timestamptz not null,
  close_price_atoms numeric(38, 0) not null check (close_price_atoms > 0),
  price_scale integer not null check (price_scale = 2),
  close_original text not null check (close_original ~ '^[0-9]+(\.[0-9]{1,18})?$'),
  source text not null check (source = 'kraken-perp-public/v1'),
  available_at timestamptz not null,
  fetched_run_id uuid not null references public.perp_shadow_runs (id) on delete restrict,
  primary key (instrument_id, open_time),
  check (close_time = open_time + interval '1 hour'),
  check (available_at >= close_time)
);

create table public.perp_funding_rates (
  instrument_id text not null check (instrument_id in ('BTC-USD-PERP', 'ETH-USD-PERP')),
  funding_time timestamptz not null,
  rate_ppm numeric(38, 0) not null,
  source text not null check (source = 'kraken-perp-public/v1'),
  available_at timestamptz not null check (available_at >= funding_time),
  primary key (instrument_id, funding_time)
);

create table public.perp_shadow_predictions (
  instrument_id text not null check (instrument_id in ('BTC-USD-PERP', 'ETH-USD-PERP')),
  decision_bar_close_time timestamptz not null,
  direction text not null check (direction in ('LONG', 'SHORT', 'FLAT')),
  reason_code text not null,
  mode text not null check (mode in ('LIVE', 'BACKFILL')),
  signal_version text not null check (signal_version = 'directional-signal/v1'),
  input_hash text not null check (input_hash ~ '^[0-9a-f]{64}$'),
  prediction jsonb not null,
  created_run_id uuid not null references public.perp_shadow_runs (id) on delete restrict,
  recorded_at timestamptz not null default now(),
  primary key (instrument_id, decision_bar_close_time)
);

create table public.perp_shadow_scores (
  instrument_id text not null,
  decision_bar_close_time timestamptz not null,
  cost_version text not null check (cost_version = 'directional-cost/v2'),
  gross_bps numeric(38, 0) not null,
  cost_bps numeric(38, 0) not null,
  funding_bps numeric(38, 0) not null,
  net_bps numeric(38, 0) not null check (net_bps = gross_bps - cost_bps - funding_bps),
  hit boolean,
  exit_close_time timestamptz not null,
  recorded_at timestamptz not null default now(),
  primary key (instrument_id, decision_bar_close_time),
  foreign key (instrument_id, decision_bar_close_time) references public.perp_shadow_predictions (instrument_id, decision_bar_close_time) on delete restrict
);

create index perp_shadow_runs_started_idx on public.perp_shadow_runs (started_at desc);
create index perp_shadow_predictions_recent_idx on public.perp_shadow_predictions (instrument_id, decision_bar_close_time desc);

-- Runs are append-only except for closing their own row once.
create function public.guard_perp_shadow_run_update() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if tg_op = 'DELETE' or old.finished_at is not null or new.id <> old.id or new.started_at <> old.started_at then
    raise exception 'perp_shadow_runs records are append-only';
  end if;
  return new;
end; $$;
create trigger perp_shadow_runs_close_once before update or delete on public.perp_shadow_runs
for each row execute function public.guard_perp_shadow_run_update();

create trigger perp_market_bars_immutable before update or delete on public.perp_market_bars
for each row execute function public.standing_paper_append_only();
create trigger perp_funding_rates_immutable before update or delete on public.perp_funding_rates
for each row execute function public.standing_paper_append_only();
create trigger perp_shadow_predictions_immutable before update or delete on public.perp_shadow_predictions
for each row execute function public.standing_paper_append_only();
create trigger perp_shadow_scores_immutable before update or delete on public.perp_shadow_scores
for each row execute function public.standing_paper_append_only();

alter table public.perp_shadow_runs enable row level security;
alter table public.perp_market_bars enable row level security;
alter table public.perp_funding_rates enable row level security;
alter table public.perp_shadow_predictions enable row level security;
alter table public.perp_shadow_scores enable row level security;

revoke all on public.perp_shadow_runs, public.perp_market_bars, public.perp_funding_rates,
  public.perp_shadow_predictions, public.perp_shadow_scores from anon, authenticated;
