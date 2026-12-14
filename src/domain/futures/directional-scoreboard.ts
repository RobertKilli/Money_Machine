import { floorDivision } from "@/domain/financial/rounding";
import type { ScoredPrediction } from "./directional-scoring";
import { BAR_INTERVAL_MS } from "./policies";

export const F1_GATE_MIN_SCORED_DIRECTIONAL = 300;

export interface DirectionalScoreboard {
  readonly total: number;
  readonly pending: number;
  readonly scoredFlat: number;
  readonly scoredDirectional: number;
  readonly hits: number;
  readonly hitRateBps: bigint | null;
  readonly sumNetBps: bigint;
  readonly netExpectancyBps: bigint | null;
  readonly maxDrawdownBps: bigint;
  /** Whether the F1 exit criteria are met. The owner decides whether the gate is passed. */
  readonly gateCriteriaMet: boolean;
}

export function buildScoreboard(scored: readonly ScoredPrediction[]): DirectionalScoreboard {
  const directional = scored
    .filter((item) => item.status === "SCORED" && item.prediction.direction !== "FLAT")
    .sort((a, b) => a.prediction.decisionTimestamp - b.prediction.decisionTimestamp);
  const pending = scored.filter((item) => item.status === "PENDING").length;
  const scoredFlat = scored.filter((item) => item.status === "SCORED" && item.prediction.direction === "FLAT").length;
  const hits = directional.filter((item) => item.hit === true).length;

  let sumNetBps = 0n;
  let peak = 0n;
  let maxDrawdownBps = 0n;
  for (const item of directional) {
    sumNetBps += item.netBps ?? 0n;
    if (sumNetBps > peak) peak = sumNetBps;
    if (peak - sumNetBps > maxDrawdownBps) maxDrawdownBps = peak - sumNetBps;
  }

  const count = BigInt(directional.length);
  return Object.freeze({
    total: scored.length,
    pending,
    scoredFlat,
    scoredDirectional: directional.length,
    hits,
    hitRateBps: count === 0n ? null : floorDivision(BigInt(hits) * 10_000n, count),
    sumNetBps,
    netExpectancyBps: count === 0n ? null : floorDivision(sumNetBps, count),
    maxDrawdownBps,
    gateCriteriaMet: directional.length >= F1_GATE_MIN_SCORED_DIRECTIONAL && sumNetBps > 0n,
  });
}

/**
 * Scored directional predictions that do not share a holding period: greedy by decision time, each next one at least
 * `horizonBars` hours after the last one counted. Hourly predictions with a long hold overlap, so this is the honest
 * sample size to show next to the 300-prediction gate.
 */
export function countIndependentWindows(scored: readonly ScoredPrediction[], horizonBars: number): number {
  const times = scored
    .filter((item) => item.status === "SCORED" && item.prediction.direction !== "FLAT")
    .map((item) => item.prediction.decisionTimestamp)
    .sort((a, b) => a - b);
  let count = 0;
  let last = Number.NEGATIVE_INFINITY;
  for (const time of times) {
    if (time - last >= horizonBars * BAR_INTERVAL_MS) { count += 1; last = time; }
  }
  return count;
}
