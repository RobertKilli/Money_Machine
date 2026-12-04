-- Persisted SENT/FAILED summaries are part of the same operational history
-- used for cooldown dedupe. Keep them separate from financial evidence.
alter table public.notification_suppression_events
  drop constraint if exists notification_suppression_events_status_check;

alter table public.notification_suppression_events
  add constraint notification_suppression_events_status_check
  check (status in ('DEFERRED', 'SUPPRESSED', 'SENT', 'FAILED'));
