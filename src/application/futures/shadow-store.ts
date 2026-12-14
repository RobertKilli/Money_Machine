import type { DirectionalPrediction } from "@/domain/futures/directional-signal";
import type { ScoredPrediction } from "@/domain/futures/directional-scoring";
import type { FundingEvent } from "@/domain/futures/mark-bars";
import type { DirectionalInstrumentId } from "@/domain/futures/policies";
import type { StoredMarkBar } from "./kraken-perp-parser";

export type PredictionMode = "LIVE" | "BACKFILL";
export type ShadowRunOutcome = "OK" | "PARTIAL" | "FAILED";

/** A LIVE prediction is made on a bar fetched within this time after it closed. */
export const LIVE_FETCH_WINDOW_MS = 2 * 3_600_000;

export interface StoredPrediction {
  readonly prediction: DirectionalPrediction;
  readonly mode: PredictionMode;
  /** When the prediction was actually made (LIVE only); null for BACKFILL and for rows before directional-scoring/v2. */
  readonly observedAt: number | null;
}

/** One exclusive tick session; every write in it commits together or not at all. */
export interface ShadowStoreSession {
  startRun(at: number): Promise<string>;
  finishRun(runId: string, outcome: ShadowRunOutcome, instrumentStatus: Readonly<Record<string, string>>, at: number): Promise<void>;
  /** Inserts new bars; an existing bar with a different close throws MARKET_DATA_REVISION. */
  insertBars(bars: readonly StoredMarkBar[], runId: string): Promise<number>;
  /** Inserts new funding events; an existing event with a different rate throws MARKET_DATA_REVISION. */
  insertFunding(events: readonly FundingEvent[], availableAt: number): Promise<number>;
  loadBars(instrumentId: DirectionalInstrumentId, sinceOpenTime: number): Promise<readonly StoredMarkBar[]>;
  loadFunding(instrumentId: DirectionalInstrumentId, sinceTime: number): Promise<readonly FundingEvent[]>;
  predictedCloseTimes(instrumentId: DirectionalInstrumentId, sinceCloseTime: number): Promise<ReadonlySet<number>>;
  insertPrediction(prediction: DirectionalPrediction, mode: PredictionMode, runId: string, observedAt: number | null): Promise<void>;
  unscoredPredictions(instrumentId: DirectionalInstrumentId): Promise<readonly StoredPrediction[]>;
  /** Stores a final score; one with `observed` is directional-scoring/v2, otherwise the bar-close v1 replay. */
  insertScore(scored: ScoredPrediction): Promise<void>;
  // directional-signal/v2: separate tables, LIVE predictions only, observed-minute scoring only.
  predictedCloseTimesV2(instrumentId: DirectionalInstrumentId, sinceCloseTime: number): Promise<ReadonlySet<number>>;
  insertPredictionV2(prediction: DirectionalPrediction, runId: string, observedAt: number): Promise<void>;
  unscoredPredictionsV2(instrumentId: DirectionalInstrumentId): Promise<readonly StoredPrediction[]>;
  insertScoreV2(scored: ScoredPrediction): Promise<void>;
}

export interface ShadowStore {
  /** Runs `fn` under the shadow-tick lock in one transaction. */
  runExclusive<T>(fn: (session: ShadowStoreSession) => Promise<T>): Promise<T>;
}
