-- Reliable clock for the futures SHADOW tick (ROB-203). GitHub's own `schedule` trigger is best
-- effort and has skipped this job for hours; a manual workflow_dispatch starts within a minute.
-- pg_cron calls GitHub's workflow_dispatch API at :01 every hour through pg_net.
--
-- The GitHub token is never in this file or the repo: the owner stores a fine-grained token
-- (Actions: read and write, this repository only) in Supabase Vault as
-- `github_actions_dispatch_token`. Without it the function does nothing.
-- The repository variables MM_FUTURES_SHADOW_ENABLED / _APPROVED stay the kill switch:
-- a dispatched run is skipped unless both are 'true'.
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

create function public.dispatch_futures_shadow_tick() returns bigint
language plpgsql security invoker set search_path = '' as $$
declare
  token text;
  request_id bigint;
begin
  select s.decrypted_secret into token from vault.decrypted_secrets s
  where s.name = 'github_actions_dispatch_token' limit 1;
  if token is null or token = '' then
    raise notice 'futures shadow dispatch skipped: vault secret github_actions_dispatch_token is missing';
    return null;
  end if;
  select net.http_post(
    url := 'https://api.github.com/repos/RobertKilli/Money_Machine/actions/workflows/futures-shadow-schedule.yml/dispatches',
    body := jsonb_build_object('ref', 'main'),
    headers := jsonb_build_object(
      'Authorization', 'Bearer ' || token,
      'Accept', 'application/vnd.github+json',
      'X-GitHub-Api-Version', '2022-11-28',
      'User-Agent', 'money-machine-futures-shadow-clock',
      'Content-Type', 'application/json'),
    timeout_milliseconds := 10000) into request_id;
  return request_id;
end; $$;

revoke all on function public.dispatch_futures_shadow_tick() from public, anon, authenticated;

do $$
begin
  if exists (select 1 from pg_extension where extname = 'pg_cron') then
    perform cron.schedule('futures-shadow-dispatch', '1 * * * *', 'select public.dispatch_futures_shadow_tick()');
  end if;
end $$;
