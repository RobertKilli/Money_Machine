-- directional-scoring/v2 (ROB-203): score LIVE predictions from the mark price when the
-- prediction was actually made, not from the decision bar's close. Additive only: existing
-- rows keep their meaning (bar-close replay, directional-scoring/v1).

alter table public.perp_shadow_predictions
  add column decision_observed_at timestamptz,
  add constraint perp_shadow_predictions_observed_after_close
    check (decision_observed_at is null or decision_observed_at >= decision_bar_close_time),
  add constraint perp_shadow_predictions_observed_live_only
    check (decision_observed_at is null or mode = 'LIVE');

alter table public.perp_shadow_scores
  add column scoring_version text not null default 'directional-scoring/v1'
    check (scoring_version in ('directional-scoring/v1', 'directional-scoring/v2')),
  add column entry_time timestamptz,
  add column entry_price_atoms numeric(38, 0) check (entry_price_atoms > 0),
  add column exit_price_atoms numeric(38, 0) check (exit_price_atoms > 0),
  add column decision_delay_ms bigint check (decision_delay_ms >= 0),
  add constraint perp_shadow_scores_v2_fields check (
    (scoring_version = 'directional-scoring/v1'
      and entry_time is null and entry_price_atoms is null and exit_price_atoms is null and decision_delay_ms is null)
    or (scoring_version = 'directional-scoring/v2'
      and entry_time is not null and entry_price_atoms is not null and exit_price_atoms is not null and decision_delay_ms is not null
      and exit_close_time = entry_time + interval '4 hours'));
