import { describe, expect, it } from "vitest";
import {
  getPerpInstrument,
  PERP_EXECUTION_PARAMS,
  PERP_EXECUTION_VERSION,
  PERP_INSTRUMENT_REGISTRY_VERSION,
  PERP_INSTRUMENTS,
  PERP_MARGIN_VERSION,
  PERP_RISK_PARAMS,
  PERP_RISK_POLICY_VERSION,
} from "@/domain/futures/perp/perp-policies";

describe("perp simulator policies", () => {
  it("pins versions", () => {
    expect(PERP_INSTRUMENT_REGISTRY_VERSION).toBe("perp-instrument-registry/v1");
    expect(PERP_MARGIN_VERSION).toBe("perp-margin/v1");
    expect(PERP_EXECUTION_VERSION).toBe("perp-execution/v1");
    expect(PERP_RISK_POLICY_VERSION).toBe("perp-risk-policy/v1");
  });

  it("pins the synthetic instrument registry", () => {
    expect(PERP_INSTRUMENTS).toEqual([
      { instrumentId: "BTC-USD-PERP", quoteCurrency: "USD", quantityScale: 4, minimumQuantityIncrementAtoms: 1n, priceScale: 2, maintenanceMarginBps: 50n, liquidationFeeBps: 50n, maxLeverage: 3n, synthetic: true },
      { instrumentId: "ETH-USD-PERP", quoteCurrency: "USD", quantityScale: 3, minimumQuantityIncrementAtoms: 1n, priceScale: 2, maintenanceMarginBps: 50n, liquidationFeeBps: 50n, maxLeverage: 3n, synthetic: true },
    ]);
  });

  it("pins execution and risk parameters", () => {
    expect(PERP_EXECUTION_PARAMS).toEqual({ takerFeeBps: 6n, halfSpreadBps: 2n, slippageBps: 5n });
    expect(PERP_RISK_PARAMS).toEqual({
      maxLeverage: 3n,
      maxPositionMarginBpsOfEquity: 1000n,
      maxTotalMarginBpsOfEquity: 3000n,
      maxStopDistanceBps: 300n,
      minLiquidationToStopMultiple: 2n,
      dailyLossHaltBps: 500n,
      drawdownPauseBps: 1500n,
    });
  });

  it("freezes everything", () => {
    expect(Object.isFrozen(PERP_INSTRUMENTS)).toBe(true);
    expect(PERP_INSTRUMENTS.every((instrument) => Object.isFrozen(instrument))).toBe(true);
    expect(Object.isFrozen(PERP_EXECUTION_PARAMS)).toBe(true);
    expect(Object.isFrozen(PERP_RISK_PARAMS)).toBe(true);
  });

  it("looks up instruments and rejects unknown ids", () => {
    expect(getPerpInstrument("ETH-USD-PERP").quantityScale).toBe(3);
    expect(() => getPerpInstrument("XRP-USD-PERP" as never)).toThrow(/^UNKNOWN_INSTRUMENT/);
  });
});
