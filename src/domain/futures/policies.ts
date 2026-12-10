// PAPER futures shadow predictor policies (F1). Canonical text: docs/FINANCIAL_POLICIES.md section 12.
// Changing any value creates a new version; never edit these in place.

export const DIRECTIONAL_SIGNAL_VERSION = "directional-signal/v1" as const;
// directional-cost/v1 (8-hour fallback) was superseded before any use: it charged missing funding as zero.
export const DIRECTIONAL_COST_VERSION = "directional-cost/v2" as const;

/** v1: bar-close replay (BACKFILL and pre-v2 rows). v2: LIVE, from the observed entry minute's mark. */
export const DIRECTIONAL_SCORING_VERSIONS = Object.freeze({
  barClose: "directional-scoring/v1",
  observed: "directional-scoring/v2",
} as const);
export const DIRECTIONAL_INSTRUMENTS = Object.freeze(["BTC-USD-PERP", "ETH-USD-PERP"] as const);
export type DirectionalInstrumentId = (typeof DIRECTIONAL_INSTRUMENTS)[number];

export const BAR_INTERVAL_MS = 3_600_000;

export const DIRECTIONAL_SIGNAL_PARAMS = Object.freeze({
  fastWindowBars: 12,
  slowWindowBars: 48,
  momentumWindowBars: 24,
  minTrendBps: 20n,
  volatilityWindowBars: 24,
  maxMeanAbsReturnBps: 150n,
  horizonBars: 4,
});

export const DIRECTIONAL_COST_PARAMS = Object.freeze({
  takerFeeBpsPerSide: 6n,
  halfSpreadBpsPerSide: 2n,
  slippageBpsPerSide: 5n,
  fallbackFundingPpmPerHour: 13n,
});
