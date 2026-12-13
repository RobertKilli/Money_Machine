-- Clock for the perp mark-price monitor (perp-mark-monitor/v1). DO NOT APPLY without the owner's explicit yes.
-- Apply order (each step needs its own approval): 1) 20261213200000_perp_mark_ticks, 2) deploy the Edge Function
-- `perp-mark-monitor` with verify_jwt false, 3) the owner stores the Vault secret `mark_monitor_secret`, 4) this file.
--
-- pg_cron calls the Edge Function once a minute through pg_net. The shared secret lives only in Supabase Vault; without
-- it the function does nothing. Stop the clock with: select cron.unschedule('perp-mark-monitor');
-- Where pg_cron or pg_net is not installed (local and CI Postgres), only the function is created.

do $$
begin
  if exists (select 1 from pg_available_extensions where name = 'pg_net') then
    create extension if not exists pg_net;
  end if;
  if exists (select 1 from pg_available_extensions where name = 'pg_cron') then
    create extension if not exists pg_cron;
  end if;
end $$;

create function public.dispatch_perp_mark_monitor() returns bigint
language plpgsql security invoker set search_path = '' as $$
declare
  monitor_secret text;
  request_id bigint;
begin
  select s.decrypted_secret into monitor_secret from vault.decrypted_secrets s
  where s.name = 'mark_monitor_secret' limit 1;
  if monitor_secret is null or monitor_secret = '' then
    raise notice 'perp mark monitor dispatch skipped: vault secret mark_monitor_secret is missing';
    return null;
  end if;
  select net.http_post(
    url := 'https://flsfallpputejojncyue.supabase.co/functions/v1/perp-mark-monitor',
    body := '{}'::jsonb,
    headers := jsonb_build_object(
      'x-monitor-secret', monitor_secret,
      'Content-Type', 'application/json'),
    timeout_milliseconds := 10000) into request_id;
  return request_id;
end; $$;

revoke all on function public.dispatch_perp_mark_monitor() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('perp-mark-monitor', '* * * * *', 'select public.dispatch_perp_mark_monitor()');
  end if;
end $$;
