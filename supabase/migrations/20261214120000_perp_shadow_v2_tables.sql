-- directional-signal/v2 shadow predictions and scores (pre-registered hypothesis, 24-hour hold).
-- Additive only: v1 tables, keys and rows are not touched. v2 stores LIVE predictions only and is scored only from
-- observed 1-minute marks (directional-scoring/v2). DO NOT APPLY without the owner's explicit yes.

create table public.perp_shadow_v2_predictions (
  instrument_id text not null check (instrument_id in ('BTC-USD-PERP', 'ETH-USD-PERP')),
  decision_bar_close_time timestamptz not null,
  decision_observed_at timestamptz not null,
  direction text not null check (direction in ('LONG', 'SHORT', 'FLAT')),
  reason_code text not null,
  signal_version text not null check (signal_version = 'directional-signal/v2'),
  input_hash text not null check (input_hash ~ '^[0-9a-f]{64}$'),
  prediction jsonb not null,
  created_run_id uuid not null references public.perp_shadow_runs (id) on delete restrict,
  recorded_at timestamptz not null default now(),
  primary key (instrument_id, decision_bar_close_time),
  check (decision_observed_at >= decision_bar_close_time)
);

create table public.perp_shadow_v2_scores (
  instrument_id text not null,
  decision_bar_close_time timestamptz not null,
  cost_version text not null check (cost_version = 'directional-cost/v2'),
  gross_bps numeric(38, 0) not null,
  cost_bps numeric(38, 0) not null,
  funding_bps numeric(38, 0) not null,
  net_bps numeric(38, 0) not null check (net_bps = gross_bps - cost_bps - funding_bps),
  hit boolean,
  entry_time timestamptz not null,
  exit_close_time timestamptz not null,
  entry_price_atoms numeric(38, 0) not null check (entry_price_atoms > 0),
  exit_price_atoms numeric(38, 0) not null check (exit_price_atoms > 0),
  decision_delay_ms bigint not null check (decision_delay_ms >= 0),
  recorded_at timestamptz not null default now(),
  primary key (instrument_id, decision_bar_close_time),
  foreign key (instrument_id, decision_bar_close_time) references public.perp_shadow_v2_predictions (instrument_id, decision_bar_close_time) on delete restrict,
  check (exit_close_time = entry_time + interval '24 hours')
);

create index perp_shadow_v2_predictions_recent_idx on public.perp_shadow_v2_predictions (instrument_id, decision_bar_close_time desc);

create trigger perp_shadow_v2_predictions_immutable before update or delete on public.perp_shadow_v2_predictions
for each row execute function public.standing_paper_append_only();
create trigger perp_shadow_v2_scores_immutable before update or delete on public.perp_shadow_v2_scores
for each row execute function public.standing_paper_append_only();

alter table public.perp_shadow_v2_predictions enable row level security;
alter table public.perp_shadow_v2_scores enable row level security;
revoke all on public.perp_shadow_v2_predictions, public.perp_shadow_v2_scores from anon, authenticated;
