import type { DirectionalPrediction } from "@/domain/futures/directional-signal";
import type { ScoredPrediction } from "@/domain/futures/directional-scoring";
import type { FundingEvent } from "@/domain/futures/mark-bars";
import type { DirectionalInstrumentId } from "@/domain/futures/policies";
import type { StoredMarkBar } from "./kraken-perp-parser";
import type { DirectionalSignalV3AccountingPoint } from "@/domain/futures/directional-signal-v3";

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

export interface DirectionalSignalV3PhaseState {
  readonly status: "DISABLED" | "ACTIVE" | "NOT_CONFIRMED_STOPPED" | "CANDIDATE_FINAL" | "NOT_CONFIRMED_FINAL";
  readonly activationTime: number | null;
  readonly lastAccountedCloseTime: number | null;
}

/** One validated warm-up hour to persist with an automatic activation. */
export interface DirectionalSignalV3WarmupRow {
  readonly openTime: number;
  readonly closeTime: number;
  readonly closePriceAtoms: bigint;
}

export interface DirectionalSignalV3ActivationInput {
  readonly activationTime: number;
  readonly planSha256: string;
  readonly rows: readonly DirectionalSignalV3WarmupRow[];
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
  /** Optional until the owner applies the isolated v3 migration. */
  directionalSignalV3Phase?(): Promise<DirectionalSignalV3PhaseState | null>;
  loadDirectionalSignalV3WarmupBars?(): Promise<readonly StoredMarkBar[]>;
  appendDirectionalSignalV3Accounting?(points: readonly DirectionalSignalV3AccountingPoint[]): Promise<void>;
  /** True when another run that started at or after `sinceMs` already attempted an automatic v3 activation. */
  v3ActivationAttemptedSince?(sinceMs: number, excludeRunId: string): Promise<boolean>;
  /** Marks this unfinished run as an activation attempt so a later run in the same hour sees it, even after a crash. */
  markV3ActivationAttempt?(runId: string): Promise<void>;
  /**
   * Atomically persists the warm-up rows, activates the phase and appends the ACTIVATED event. Throws
   * V3_PHASE_NOT_DISABLED, without writing, unless the phase row is still DISABLED with no activation time.
   */
  activateDirectionalSignalV3?(input: DirectionalSignalV3ActivationInput): Promise<void>;
  setDirectionalSignalV3Verdict?(status: DirectionalSignalV3PhaseState["status"], fillTime: number | null, capitalAtoms: bigint | null, eventTime: number): Promise<void>;
}

export interface ShadowStore {
  /** Runs `fn` under the shadow-tick lock in one transaction. */
  runExclusive<T>(fn: (session: ShadowStoreSession) => Promise<T>): Promise<T>;
}
