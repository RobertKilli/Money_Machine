import { buildScoreboard, type DirectionalScoreboard } from "@/domain/futures/directional-scoreboard";
import { scorePrediction, type ScoredPrediction } from "@/domain/futures/directional-scoring";
import { predictDirection } from "@/domain/futures/directional-signal";
import { validateFundingEvents, validateMarkBarSeries, type FundingEvent, type MarkBar } from "@/domain/futures/mark-bars";

export interface ShadowReplayInput {
  readonly bars: readonly MarkBar[];
  readonly funding: readonly FundingEvent[];
  readonly asOf: number;
}

export interface ShadowReplayResult {
  readonly predictions: readonly ScoredPrediction[];
  readonly scoreboard: DirectionalScoreboard;
}

/**
 * Offline SHADOW replay: one decision per bar at the moment that bar becomes available,
 * scored as of `asOf`. Opens no positions and has no ledger effect.
 */
export function runShadowReplay(input: ShadowReplayInput): ShadowReplayResult {
  const bars = validateMarkBarSeries(input.bars);
  const funding = validateFundingEvents(input.funding);
  const predictions = Object.freeze(
    bars.map((bar) => scorePrediction(predictDirection(bars, bar.availableAt), bars, funding, input.asOf)),
  );
  return Object.freeze({ predictions, scoreboard: buildScoreboard(predictions) });
}
