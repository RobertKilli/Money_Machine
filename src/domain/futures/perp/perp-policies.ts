// PAPER perpetual futures simulator policies (F2). Canonical text: docs/FINANCIAL_POLICIES.md section 13.
// Instrument values are SYNTHETIC placeholders until a data source is approved
// (FUTURES_PERP_DATA_SOURCE_QUALIFICATION.md, evidence item 5). Changing any value creates a new version.
import type { DirectionalInstrumentId } from "../policies";

export const PERP_INSTRUMENT_REGISTRY_VERSION = "perp-instrument-registry/v1" as const;
export const PERP_MARGIN_VERSION = "perp-margin/v1" as const;
export const PERP_EXECUTION_VERSION = "perp-execution/v1" as const;
export const PERP_RISK_POLICY_VERSION = "perp-risk-policy/v1" as const;

export interface PerpInstrument {
  readonly instrumentId: DirectionalInstrumentId;
  readonly quoteCurrency: "USD";
  readonly quantityScale: number;
  readonly minimumQuantityIncrementAtoms: bigint;
  readonly priceScale: number;
  readonly maintenanceMarginBps: bigint;
  readonly liquidationFeeBps: bigint;
  readonly maxLeverage: bigint;
  readonly synthetic: true;
}

export const PERP_INSTRUMENTS: readonly PerpInstrument[] = Object.freeze([
  Object.freeze({
    instrumentId: "BTC-USD-PERP", quoteCurrency: "USD", quantityScale: 4, minimumQuantityIncrementAtoms: 1n,
    priceScale: 2, maintenanceMarginBps: 50n, liquidationFeeBps: 50n, maxLeverage: 3n, synthetic: true,
  } as const),
  Object.freeze({
    instrumentId: "ETH-USD-PERP", quoteCurrency: "USD", quantityScale: 3, minimumQuantityIncrementAtoms: 1n,
    priceScale: 2, maintenanceMarginBps: 50n, liquidationFeeBps: 50n, maxLeverage: 3n, synthetic: true,
  } as const),
]);

export const PERP_EXECUTION_PARAMS = Object.freeze({ takerFeeBps: 6n, halfSpreadBps: 2n, slippageBps: 5n });

export const PERP_RISK_PARAMS = Object.freeze({
  maxLeverage: 3n,
  maxPositionMarginBpsOfEquity: 1000n,
  maxTotalMarginBpsOfEquity: 3000n,
  maxStopDistanceBps: 300n,
  minLiquidationToStopMultiple: 2n,
  dailyLossHaltBps: 500n,
  drawdownPauseBps: 1500n,
});

export function getPerpInstrument(instrumentId: DirectionalInstrumentId): PerpInstrument {
  const instrument = PERP_INSTRUMENTS.find((candidate) => candidate.instrumentId === instrumentId);
  if (!instrument) throw new Error(`UNKNOWN_INSTRUMENT: ${instrumentId} is not in ${PERP_INSTRUMENT_REGISTRY_VERSION}`);
  return instrument;
}
