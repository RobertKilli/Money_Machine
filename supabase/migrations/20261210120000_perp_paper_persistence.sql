-- PAPER perpetual futures persistence (F2b-1, ROB-204).
-- Adds a separate PERP_FUTURES product for PAPER/USD accounts, its ledger
-- accounts and journal types, and append-only records of offline simulator
-- runs. No live account, execution adapter, worker or schedule is introduced.

create type public.financial_account_product as enum ('SPOT', 'PERP_FUTURES');

alter table public.financial_accounts
  add column product_kind public.financial_account_product not null default 'SPOT';
alter table public.financial_accounts
  add constraint financial_accounts_perp_is_paper_usd
  check (product_kind = 'SPOT' or (mode = 'PAPER' and base_currency_code = 'USD'));
create unique index financial_accounts_one_perp_per_owner
  on public.financial_accounts (owner_id) where product_kind = 'PERP_FUTURES';

create function public.guard_financial_account_product_kind() returns trigger
language plpgsql security invoker set search_path = '' as $$
begin
  if new.product_kind is distinct from old.product_kind then
    raise exception 'PRODUCT_KIND_IMMUTABLE';
  end if;
  return new;
end; $$;
create trigger financial_accounts_product_kind_immutable before update of product_kind on public.financial_accounts
for each row execute function public.guard_financial_account_product_kind();

alter type public.ledger_transaction_type add value if not exists 'SIMULATED_PERP_OPEN';
alter type public.ledger_transaction_type add value if not exists 'SIMULATED_PERP_CLOSE';
alter type public.ledger_transaction_type add value if not exists 'SIMULATED_PERP_FUNDING';
alter type public.ledger_transaction_type add value if not exists 'SIMULATED_PERP_LIQUIDATION';

-- Same SPOT taxonomy as before; PERP_FUTURES accounts also get their margin,
-- P&L, fee, funding and liquidation-charge accounts. No monetary value is created.
create or replace function public.create_default_ledger_accounts()
returns trigger
language plpgsql
set search_path = public, pg_temp
as $$
begin
  insert into public.ledger_accounts (
    financial_account_id, code, account_class, normal_balance, commodity_kind, commodity_currency_code
  ) values
    (new.id, 'CASH', 'ASSET', 'DEBIT', 'MONEY', new.base_currency_code),
    (new.id, 'VIRTUAL_CONTRIBUTED_CAPITAL', 'EQUITY', 'CREDIT', 'MONEY', new.base_currency_code);
  if new.product_kind = 'PERP_FUTURES' then
    insert into public.ledger_accounts (
      financial_account_id, code, account_class, normal_balance, commodity_kind, commodity_currency_code
    ) values
      (new.id, 'PERP_MARGIN_POSTED', 'ASSET', 'DEBIT', 'MONEY', new.base_currency_code),
      (new.id, 'PERP_REALIZED_PNL', 'INCOME', 'CREDIT', 'MONEY', new.base_currency_code),
      (new.id, 'PERP_FEES', 'EXPENSE', 'DEBIT', 'MONEY', new.base_currency_code),
      (new.id, 'PERP_FUNDING', 'EXPENSE', 'DEBIT', 'MONEY', new.base_currency_code),
      (new.id, 'PERP_LIQUIDATION_FEES', 'EXPENSE', 'DEBIT', 'MONEY', new.base_currency_code);
  end if;
  return new;
end;
$$;

-- Perp journal types only on PERP_FUTURES accounts; spot settlements only on SPOT accounts.
-- Compared as text so this migration does not use the new enum values in its own transaction.
create function public.guard_ledger_transaction_product() returns trigger
language plpgsql security invoker set search_path = '' as $$
declare kind text;
begin
  select fa.product_kind::text into kind from public.financial_accounts fa where fa.id = new.financial_account_id;
  if new.transaction_type::text like 'SIMULATED_PERP_%' and kind is distinct from 'PERP_FUTURES' then
    raise exception 'PERP_JOURNAL_REQUIRES_PERP_ACCOUNT';
  end if;
  if new.transaction_type::text in ('SIMULATED_BUY_SETTLEMENT', 'SIMULATED_SELL_SETTLEMENT') and kind is distinct from 'SPOT' then
    raise exception 'SPOT_JOURNAL_REQUIRES_SPOT_ACCOUNT';
  end if;
  return new;
end; $$;
create trigger ledger_transactions_product_guard before insert or update of transaction_type, financial_account_id on public.ledger_transactions
for each row execute function public.guard_ledger_transaction_product();

create table public.perp_paper_runs (
  id uuid primary key default gen_random_uuid(),
  financial_account_id uuid not null references public.financial_accounts (id) on delete restrict,
  idempotency_record_id uuid not null unique references public.idempotency_records (id) on delete restrict,
  idempotency_key text not null check (length(trim(idempotency_key)) > 0),
  request_hash text not null check (request_hash ~ '^[0-9a-f]{64}$'),
  policy_versions jsonb not null,
  starting_cash_minor numeric(38, 0) not null check (starting_cash_minor > 0),
  leverage integer not null check (leverage between 1 and 3),
  instrument_id text not null check (instrument_id in ('BTC-USD-PERP', 'ETH-USD-PERP')),
  bar_count integer not null check (bar_count > 0),
  first_bar_at timestamptz not null,
  last_bar_at timestamptz not null check (last_bar_at >= first_bar_at),
  summary jsonb not null,
  recorded_at timestamptz not null default now(),
  unique (financial_account_id, idempotency_key),
  unique (id, financial_account_id)
);

create table public.perp_paper_positions (
  financial_account_id uuid not null references public.financial_accounts (id) on delete restrict,
  position_id text not null check (length(position_id) between 1 and 200),
  run_id uuid not null,
  instrument_id text not null check (instrument_id in ('BTC-USD-PERP', 'ETH-USD-PERP')),
  side text not null check (side in ('LONG', 'SHORT')),
  quantity_atoms numeric(38, 0) not null check (quantity_atoms > 0),
  quantity_scale integer not null check (quantity_scale between 0 and 18),
  entry_price_atoms numeric(38, 0) not null check (entry_price_atoms > 0),
  price_scale integer not null check (price_scale between 0 and 18),
  leverage integer not null check (leverage between 1 and 3),
  margin_minor numeric(38, 0) not null check (margin_minor > 0),
  open_fee_minor numeric(38, 0) not null check (open_fee_minor > 0),
  stop_price_atoms numeric(38, 0) not null check (stop_price_atoms > 0),
  liquidation_price_atoms numeric(38, 0) not null check (liquidation_price_atoms > 0),
  opened_at timestamptz not null,
  open_ledger_transaction_id uuid not null unique references public.ledger_transactions (id) on delete restrict,
  primary key (financial_account_id, position_id),
  foreign key (run_id, financial_account_id) references public.perp_paper_runs (id, financial_account_id) on delete restrict
);

create table public.perp_paper_position_closes (
  financial_account_id uuid not null,
  position_id text not null,
  reason text not null check (reason in ('HORIZON', 'STOP', 'LIQUIDATION')),
  close_mark_atoms numeric(38, 0) not null check (close_mark_atoms > 0),
  closed_at timestamptz not null,
  funding_minor numeric(38, 0) not null,
  net_minor numeric(38, 0) not null,
  close_ledger_transaction_id uuid not null unique references public.ledger_transactions (id) on delete restrict,
  primary key (financial_account_id, position_id),
  foreign key (financial_account_id, position_id) references public.perp_paper_positions (financial_account_id, position_id) on delete restrict
);

create table public.perp_paper_funding_postings (
  financial_account_id uuid not null,
  position_id text not null,
  funding_at timestamptz not null,
  amount_minor numeric(38, 0) not null check (amount_minor <> 0),
  ledger_transaction_id uuid not null unique references public.ledger_transactions (id) on delete restrict,
  primary key (financial_account_id, position_id, funding_at),
  foreign key (financial_account_id, position_id) references public.perp_paper_positions (financial_account_id, position_id) on delete restrict
);

create table public.perp_paper_rejections (
  run_id uuid not null,
  financial_account_id uuid not null references public.financial_accounts (id) on delete restrict,
  decided_at timestamptz not null,
  side text not null check (side in ('LONG', 'SHORT')),
  codes text[] not null check (cardinality(codes) > 0),
  primary key (run_id, decided_at),
  foreign key (run_id, financial_account_id) references public.perp_paper_runs (id, financial_account_id) on delete restrict
);

-- Every linked ledger transaction and idempotency record must belong to the same account
-- and have the matching type; RLS keys on financial_account_id, so this keeps owner scope sound.
create function public.guard_perp_paper_links() returns trigger
language plpgsql security invoker set search_path = '' as $$
declare
  link_id uuid;
  expected text[];
  linked_account uuid;
  linked_type text;
begin
  if tg_table_name = 'perp_paper_runs' then
    select ir.financial_account_id into linked_account from public.idempotency_records ir where ir.id = new.idempotency_record_id;
    if linked_account is distinct from new.financial_account_id then raise exception 'PERP_LINK_ACCOUNT_MISMATCH'; end if;
    return new;
  elsif tg_table_name = 'perp_paper_positions' then
    link_id := new.open_ledger_transaction_id; expected := array['SIMULATED_PERP_OPEN'];
  elsif tg_table_name = 'perp_paper_position_closes' then
    link_id := new.close_ledger_transaction_id;
    expected := case when new.reason = 'LIQUIDATION' then array['SIMULATED_PERP_LIQUIDATION'] else array['SIMULATED_PERP_CLOSE'] end;
  else
    link_id := new.ledger_transaction_id; expected := array['SIMULATED_PERP_FUNDING'];
  end if;
  select lt.financial_account_id, lt.transaction_type::text into linked_account, linked_type from public.ledger_transactions lt where lt.id = link_id;
  if linked_account is distinct from new.financial_account_id then raise exception 'PERP_LINK_ACCOUNT_MISMATCH'; end if;
  if not (linked_type = any (expected)) then raise exception 'PERP_LINK_TYPE_MISMATCH'; end if;
  return new;
end; $$;
create trigger perp_paper_runs_link_guard before insert on public.perp_paper_runs
for each row execute function public.guard_perp_paper_links();
create trigger perp_paper_positions_link_guard before insert on public.perp_paper_positions
for each row execute function public.guard_perp_paper_links();
create trigger perp_paper_position_closes_link_guard before insert on public.perp_paper_position_closes
for each row execute function public.guard_perp_paper_links();
create trigger perp_paper_funding_postings_link_guard before insert on public.perp_paper_funding_postings
for each row execute function public.guard_perp_paper_links();

create index perp_paper_runs_account_idx on public.perp_paper_runs (financial_account_id, recorded_at desc);
create index perp_paper_closes_account_idx on public.perp_paper_position_closes (financial_account_id, closed_at desc);
create index perp_paper_rejections_account_idx on public.perp_paper_rejections (financial_account_id, decided_at);

create trigger perp_paper_runs_immutable before update or delete on public.perp_paper_runs
for each row execute function public.standing_paper_append_only();
create trigger perp_paper_positions_immutable before update or delete on public.perp_paper_positions
for each row execute function public.standing_paper_append_only();
create trigger perp_paper_position_closes_immutable before update or delete on public.perp_paper_position_closes
for each row execute function public.standing_paper_append_only();
create trigger perp_paper_funding_postings_immutable before update or delete on public.perp_paper_funding_postings
for each row execute function public.standing_paper_append_only();
create trigger perp_paper_rejections_immutable before update or delete on public.perp_paper_rejections
for each row execute function public.standing_paper_append_only();

alter table public.perp_paper_runs enable row level security;
alter table public.perp_paper_positions enable row level security;
alter table public.perp_paper_position_closes enable row level security;
alter table public.perp_paper_funding_postings enable row level security;
alter table public.perp_paper_rejections enable row level security;

create policy "perp paper runs owner read" on public.perp_paper_runs for select to authenticated
  using (exists (select 1 from public.financial_accounts fa where fa.id = financial_account_id and fa.owner_id = (select auth.uid())));
create policy "perp paper positions owner read" on public.perp_paper_positions for select to authenticated
  using (exists (select 1 from public.financial_accounts fa where fa.id = financial_account_id and fa.owner_id = (select auth.uid())));
create policy "perp paper closes owner read" on public.perp_paper_position_closes for select to authenticated
  using (exists (select 1 from public.financial_accounts fa where fa.id = financial_account_id and fa.owner_id = (select auth.uid())));
create policy "perp paper funding owner read" on public.perp_paper_funding_postings for select to authenticated
  using (exists (select 1 from public.financial_accounts fa where fa.id = financial_account_id and fa.owner_id = (select auth.uid())));
create policy "perp paper rejections owner read" on public.perp_paper_rejections for select to authenticated
  using (exists (select 1 from public.financial_accounts fa where fa.id = financial_account_id and fa.owner_id = (select auth.uid())));

revoke all on public.perp_paper_runs, public.perp_paper_positions, public.perp_paper_position_closes,
  public.perp_paper_funding_postings, public.perp_paper_rejections from anon, authenticated;
grant usage on schema public to authenticated;
grant select on public.perp_paper_runs, public.perp_paper_positions, public.perp_paper_position_closes,
  public.perp_paper_funding_postings, public.perp_paper_rejections to authenticated;
