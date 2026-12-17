import type { PredictionMode, ShadowRunOutcome } from "./shadow-store";

/** Dashboard read model for the futures shadow predictor. Atoms and bps are decimal strings (JSON-safe). */
export interface FuturesShadowStatusReadModel {
  readonly mode: "SHADOW";
  readonly generatedAt: string;
  readonly lastRun: null | { readonly startedAt: string; readonly finishedAt: string | null; readonly outcome: ShadowRunOutcome | "RUNNING" };
  readonly instruments: readonly FuturesShadowInstrumentView[];
  /** Per-minute mark-price health (perp-mark-monitor/v1). Shown in the advanced view only. */
  readonly markMonitor: readonly FuturesMarkMonitorView[];
  /** Isolated BTC T1 forward phase; null while the additive v3 migration is absent. */
  readonly v3?: FuturesShadowV3View | null;
}

export interface FuturesShadowV3View {
  readonly status: "DISABLED" | "ACTIVE" | "NOT_CONFIRMED_STOPPED" | "CANDIDATE_FINAL" | "NOT_CONFIRMED_FINAL";
  readonly activationTime: string | null;
  readonly warmupPlanSha256: string | null;
  readonly warmupRowCount: number | null;
  readonly firstForwardFillTime: string | null;
  readonly fixedCapitalAtoms: string | null;
  readonly weekly: readonly FuturesShadowV3WeekView[];
}

export interface FuturesShadowV3WeekView {
  readonly weekStart: string;
  readonly strategy: "T1" | "B";
  readonly meanExposurePercentMicro: string;
  readonly maximumExposurePercentMicro: string;
  readonly maximumDrawdownScaled: string;
}

export interface FuturesMarkMonitorView {
  readonly instrumentId: string;
  readonly status: "FRESH" | "STALE" | "NO_DATA";
  readonly ageSeconds: number | null;
  readonly missingMinutesLastHour: number;
}

export interface FuturesShadowInstrumentView {
  readonly instrumentId: string;
  readonly latestMark: null | { readonly priceAtoms: string; readonly priceScale: number; readonly openTime: string; readonly closeTime: string; readonly fetchedAt: string };
  readonly freshness: "FRESH" | "STALE" | "NONE";
  readonly latestPrediction: FuturesShadowPredictionView | null;
  /** Latest first, at most 24. */
  readonly recent: readonly FuturesShadowPredictionView[];
  readonly scoreboardLive: FuturesShadowScoreboardView;
  readonly scoreboardAll: FuturesShadowScoreboardView;
  /** directional-signal/v2 (24-hour hold). Null when its tables do not exist yet; absent in older fixtures. */
  readonly v2?: FuturesShadowV2View | null;
}

export interface FuturesShadowV2View {
  readonly scoreboard: FuturesShadowScoreboardView;
  /** Scored directional predictions that do not share a holding period (the honest sample size). */
  readonly independentWindows: number;
  readonly horizonBars: number;
  readonly latestDirection: "LONG" | "SHORT" | "FLAT" | null;
  readonly latestDecisionBarCloseTime: string | null;
}

export interface FuturesShadowPredictionView {
  readonly decisionBarCloseTime: string;
  readonly direction: "LONG" | "SHORT" | "FLAT";
  readonly reasonCode: string;
  readonly mode: PredictionMode;
  readonly horizonBars: number;
  readonly trendBps: string | null;
  readonly momentumBps: string | null;
  readonly meanAbsReturnBps: string | null;
  readonly inputHash: string;
  /** OBSERVED_MINUTE: LIVE, scored from the mark when the prediction was made (v2). BAR_CLOSE: replay from the bar close (v1). */
  readonly scoringBasis: "OBSERVED_MINUTE" | "BAR_CLOSE";
  /** Time from the decision bar's close to when the prediction was made, in ms; null for BAR_CLOSE rows. */
  readonly decisionDelayMs: string | null;
  readonly score: null | { readonly grossBps: string; readonly costBps: string; readonly fundingBps: string; readonly netBps: string; readonly hit: boolean | null };
}

export interface FuturesShadowScoreboardView {
  readonly total: number;
  readonly pending: number;
  readonly scoredDirectional: number;
  readonly hits: number;
  readonly hitRateBps: string | null;
  readonly sumNetBps: string;
  readonly netExpectancyBps: string | null;
  readonly maxDrawdownBps: string;
  readonly gateMinimum: number;
  readonly gateCriteriaMet: boolean;
}

export const FUTURES_SHADOW_RECENT_LIMIT = 24;
/** A mark is FRESH when its bar closed within this time. */
export const FUTURES_SHADOW_FRESH_MS = 3 * 3_600_000;
