import { ceilingDivision, floorDivision } from "@/domain/financial/rounding";
import type { DirectionalPrediction } from "./directional-signal";
import type { FundingEvent, MarkBar } from "./mark-bars";
import { BAR_INTERVAL_MS, DIRECTIONAL_COST_PARAMS } from "./policies";

export type ScoreStatus = "SCORED" | "PENDING";

export interface ScoredPrediction {
  readonly prediction: DirectionalPrediction;
  readonly status: ScoreStatus;
  readonly entryCloseTime: number | null;
  readonly exitCloseTime: number | null;
  readonly grossBps: bigint | null;
  readonly costBps: bigint | null;
  readonly fundingBps: bigint | null;
  readonly netBps: bigint | null;
  readonly hit: boolean | null;
  /** Present only for directional-scoring/v2: entry and exit at observed 1-minute marks. */
  readonly observed?: ObservedEntryExit;
}

export interface ObservedEntryExit {
  /** When the prediction was actually made (the tick's clock), not when its bar closed. */
  readonly observedAt: number;
  readonly decisionDelayMs: number;
  readonly entryTime: number;
  readonly entryPriceAtoms: bigint;
  readonly exitTime: number;
  readonly exitPriceAtoms: bigint;
}

/** A 1-minute mark price: the open of the minute starting at `time` (USD, scale 2). */
export interface MinuteMark {
  readonly time: number;
  readonly priceAtoms: bigint;
  readonly priceScale: 2;
}

const BPS = 10_000n;
const PPM_PER_BPS = 100n;

export const ROUND_TRIP_COST_BPS =
  2n * (DIRECTIONAL_COST_PARAMS.takerFeeBpsPerSide + DIRECTIONAL_COST_PARAMS.halfSpreadBpsPerSide + DIRECTIONAL_COST_PARAMS.slippageBpsPerSide);

/**
 * Funding cost in bps for the position: positive is paid (rounded up), negative is received
 * (rounded down in size). The window is split into hourly slots (entry, entry + 1h], ...;
 * a slot with no funding event for this instrument is charged the fallback as a cost.
 */
function fundingCostBps(
  direction: "LONG" | "SHORT",
  funding: readonly FundingEvent[],
  instrumentId: string,
  entryCloseTime: number,
  exitCloseTime: number,
): bigint {
  const relevant = funding.filter((event) => event.instrumentId === instrumentId);
  let costPpm = 0n;
  for (let slotStart = entryCloseTime; slotStart < exitCloseTime; slotStart += BAR_INTERVAL_MS) {
    const slotEnd = slotStart + BAR_INTERVAL_MS;
    const inSlot = relevant.filter((event) => event.fundingTime > slotStart && event.fundingTime <= slotEnd);
    if (inSlot.length === 0) {
      costPpm += DIRECTIONAL_COST_PARAMS.fallbackFundingPpmPerHour;
    } else {
      const ratePpm = inSlot.reduce((sum, event) => sum + event.ratePpm, 0n);
      costPpm += direction === "LONG" ? ratePpm : -ratePpm;
    }
  }
  return costPpm >= 0n ? ceilingDivision(costPpm, PPM_PER_BPS) : -floorDivision(-costPpm, PPM_PER_BPS);
}

export function scorePrediction(
  prediction: DirectionalPrediction,
  bars: readonly MarkBar[],
  funding: readonly FundingEvent[],
  asOf: number,
): ScoredPrediction {
  const pending: ScoredPrediction = Object.freeze({
    prediction,
    status: "PENDING",
    entryCloseTime: prediction.decisionBarCloseTime,
    exitCloseTime: null,
    grossBps: null,
    costBps: null,
    fundingBps: null,
    netBps: null,
    hit: null,
  });

  const entryIndex = bars.findIndex((bar) => bar.closeTime === prediction.decisionBarCloseTime);
  if (entryIndex < 0) return pending;
  const entry = bars[entryIndex];
  const exit = bars[entryIndex + prediction.horizonBars];
  if (exit === undefined || exit.availableAt > asOf) return pending;

  const scored = (grossBps: bigint, costBps: bigint, fundingBps: bigint, directional: boolean): ScoredPrediction => {
    const netBps = grossBps - costBps - fundingBps;
    return Object.freeze({
      prediction,
      status: "SCORED",
      entryCloseTime: entry.closeTime,
      exitCloseTime: exit.closeTime,
      grossBps,
      costBps,
      fundingBps,
      netBps,
      hit: directional ? netBps > 0n : null,
    });
  };

  if (prediction.direction === "FLAT") return scored(0n, 0n, 0n, false);

  const entryAtoms = entry.close.priceAtoms;
  const move = exit.close.priceAtoms - entryAtoms;
  const grossBps = floorDivision((prediction.direction === "LONG" ? move : -move) * BPS, entryAtoms);
  const fundingBps = fundingCostBps(prediction.direction, funding, prediction.instrumentId, entry.closeTime, exit.closeTime);
  return scored(grossBps, ROUND_TRIP_COST_BPS, fundingBps, true);
}

const MINUTE_MS = 60_000;

/** The first full minute at or after the decision: the earliest price a real order could have had. */
export function observedEntryMinute(observedAt: number): number {
  return Math.ceil(observedAt / MINUTE_MS) * MINUTE_MS;
}

export function observedExitMinute(prediction: DirectionalPrediction, observedAt: number): number {
  return observedEntryMinute(observedAt) + prediction.horizonBars * BAR_INTERVAL_MS;
}

/**
 * directional-scoring/v2: a LIVE prediction is scored from the mark price when it was actually
 * made (first full minute after `observedAt`) to the mark exactly `horizonBars` hours later.
 * Same costs and funding rules as v1 (directional-cost/v2).
 */
export function scoreObservedPrediction(
  prediction: DirectionalPrediction,
  observedAt: number,
  entry: MinuteMark,
  exit: MinuteMark,
  funding: readonly FundingEvent[],
): ScoredPrediction {
  if (prediction.decisionBarCloseTime === null || observedAt < prediction.decisionBarCloseTime) {
    throw new Error("OBSERVED_BEFORE_BAR_CLOSE: a prediction cannot be observed before its bar closed");
  }
  const entryTime = observedEntryMinute(observedAt);
  const exitTime = entryTime + prediction.horizonBars * BAR_INTERVAL_MS;
  if (entry.time !== entryTime) throw new Error(`OBSERVED_ENTRY_TIME_MISMATCH: expected ${entryTime}, got ${entry.time}`);
  if (exit.time !== exitTime) throw new Error(`OBSERVED_EXIT_TIME_MISMATCH: expected ${exitTime}, got ${exit.time}`);
  if (entry.priceAtoms <= 0n || exit.priceAtoms <= 0n) throw new Error("OBSERVED_PRICE_INVALID: marks must be positive");

  const observed: ObservedEntryExit = Object.freeze({
    observedAt, decisionDelayMs: observedAt - prediction.decisionBarCloseTime,
    entryTime, entryPriceAtoms: entry.priceAtoms, exitTime, exitPriceAtoms: exit.priceAtoms,
  });
  const scored = (grossBps: bigint, costBps: bigint, fundingBps: bigint, directional: boolean): ScoredPrediction => {
    const netBps = grossBps - costBps - fundingBps;
    return Object.freeze({
      prediction, status: "SCORED", entryCloseTime: entryTime, exitCloseTime: exitTime,
      grossBps, costBps, fundingBps, netBps, hit: directional ? netBps > 0n : null, observed,
    });
  };
  if (prediction.direction === "FLAT") return scored(0n, 0n, 0n, false);
  const move = exit.priceAtoms - entry.priceAtoms;
  const grossBps = floorDivision((prediction.direction === "LONG" ? move : -move) * BPS, entry.priceAtoms);
  const fundingBps = fundingCostBps(prediction.direction, funding, prediction.instrumentId, entryTime, exitTime);
  return scored(grossBps, ROUND_TRIP_COST_BPS, fundingBps, true);
}
