-- One exact mark price per minute per perpetual instrument (perp-mark-monitor/v1, ROB-205 prerequisite).
-- Written by the perp-mark-monitor Edge Function; read for health. Append-only, closed to client roles.
-- Nothing here schedules anything: the clock is a separate migration that is applied only on the owner's approval.

create table public.perp_mark_ticks (
  instrument_id text not null check (instrument_id in ('BTC-USD-PERP', 'ETH-USD-PERP')),
  minute_open_time timestamptz not null,
  mark_price_atoms numeric(38, 0) not null check (mark_price_atoms > 0),
  price_scale integer not null check (price_scale = 2),
  fetched_at timestamptz not null default now(),
  primary key (instrument_id, minute_open_time),
  check (date_trunc('minute', minute_open_time) = minute_open_time)
);

create trigger perp_mark_ticks_immutable before update or delete on public.perp_mark_ticks
for each row execute function public.standing_paper_append_only();

alter table public.perp_mark_ticks enable row level security;
revoke all on public.perp_mark_ticks from anon, authenticated;
