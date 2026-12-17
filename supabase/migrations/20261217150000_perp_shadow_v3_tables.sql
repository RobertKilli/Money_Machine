-- Isolated, disabled-by-default directional-signal/v3 paper shadow tables.
-- Owner applies only after reviewing the draft PR; this migration is never run by the scripts.

create table public.perp_shadow_v3_phase (
  singleton boolean primary key default true check (singleton),
  status text not null default 'DISABLED' check (status in ('DISABLED','ACTIVE','NOT_CONFIRMED_STOPPED','CANDIDATE_FINAL','NOT_CONFIRMED_FINAL')),
  activation_time timestamptz,
  warmup_plan_sha256 text,
  warmup_row_count integer,
  first_forward_fill_time timestamptz,
  fixed_capital_atoms numeric(38,0),
  updated_at timestamptz not null default now(),
  check (warmup_plan_sha256 is null or warmup_plan_sha256 ~ '^[0-9a-f]{64}$'),
  check ((activation_time is null and warmup_plan_sha256 is null and warmup_row_count is null) or
         (activation_time is not null and warmup_plan_sha256 is not null and warmup_row_count = 2904))
);
insert into public.perp_shadow_v3_phase(singleton) values (true);

-- These marks are used only to initialize signal history. They are not market/P&L rows.
create table public.perp_shadow_v3_warmup_bars (
  open_time timestamptz primary key,
  close_time timestamptz not null,
  close_price_atoms numeric(38,0) not null check (close_price_atoms > 0),
  price_scale smallint not null check (price_scale = 2),
  plan_sha256 text not null check (plan_sha256 ~ '^[0-9a-f]{64}$'),
  check (close_time = open_time + interval '1 hour')
);

create table public.perp_shadow_v3_decisions (
  decision_time timestamptz primary key,
  target_thirds smallint not null check (target_thirds between -3 and 3),
  fill_time timestamptz,
  fill_price_atoms numeric(38,0),
  reason_code text not null,
  created_at timestamptz not null default now(),
  check ((fill_time is null and fill_price_atoms is null) or (fill_time = decision_time + interval '1 hour' and fill_price_atoms > 0))
);

create table public.perp_shadow_v3_hourly_accounting (
  strategy text not null check (strategy in ('T1','B','T1_20','T1_60','T1_120')),
  close_time timestamptz not null,
  position_thirds smallint not null check (position_thirds between -3 and 3),
  mark_price_atoms numeric(38,0) not null check (mark_price_atoms > 0),
  price_pnl_scaled numeric(38,0) not null,
  funding_pnl_scaled numeric(38,0) not null,
  fee_scaled numeric(38,0) not null check (fee_scaled >= 0),
  net_equity_scaled numeric(38,0) not null,
  effective_exposure_percent_micro numeric(38,0) not null check (effective_exposure_percent_micro >= 0),
  created_at timestamptz not null default now(),
  primary key (strategy, close_time)
);

create table public.perp_shadow_v3_events (
  id bigint generated always as identity primary key,
  event_time timestamptz not null,
  event_type text not null check (event_type in ('ACTIVATED','STOPPED','FINAL_VERDICT')),
  details jsonb not null,
  created_at timestamptz not null default now()
);

create index perp_shadow_v3_accounting_recent_idx on public.perp_shadow_v3_hourly_accounting(strategy, close_time desc);
create index perp_shadow_v3_events_recent_idx on public.perp_shadow_v3_events(event_time desc);

create trigger perp_shadow_v3_warmup_immutable before update or delete on public.perp_shadow_v3_warmup_bars
for each row execute function public.standing_paper_append_only();
create trigger perp_shadow_v3_decisions_immutable before update or delete on public.perp_shadow_v3_decisions
for each row execute function public.standing_paper_append_only();
create trigger perp_shadow_v3_accounting_immutable before update or delete on public.perp_shadow_v3_hourly_accounting
for each row execute function public.standing_paper_append_only();
create trigger perp_shadow_v3_events_immutable before update or delete on public.perp_shadow_v3_events
for each row execute function public.standing_paper_append_only();

alter table public.perp_shadow_v3_phase enable row level security;
alter table public.perp_shadow_v3_warmup_bars enable row level security;
alter table public.perp_shadow_v3_decisions enable row level security;
alter table public.perp_shadow_v3_hourly_accounting enable row level security;
alter table public.perp_shadow_v3_events enable row level security;
revoke all on public.perp_shadow_v3_phase, public.perp_shadow_v3_warmup_bars, public.perp_shadow_v3_decisions,
  public.perp_shadow_v3_hourly_accounting, public.perp_shadow_v3_events from anon, authenticated;
