import { describe, expect, it } from "vitest";
import {
  BAR_INTERVAL_MS,
  DIRECTIONAL_COST_PARAMS,
  DIRECTIONAL_COST_VERSION,
  DIRECTIONAL_INSTRUMENTS,
  DIRECTIONAL_SIGNAL_PARAMS,
  DIRECTIONAL_SIGNAL_VERSION,
} from "@/domain/futures/policies";

describe("futures shadow predictor policies", () => {
  it("pins versions, instruments and interval", () => {
    expect(DIRECTIONAL_SIGNAL_VERSION).toBe("directional-signal/v1");
    expect(DIRECTIONAL_COST_VERSION).toBe("directional-cost/v2");
    expect(DIRECTIONAL_INSTRUMENTS).toEqual(["BTC-USD-PERP", "ETH-USD-PERP"]);
    expect(BAR_INTERVAL_MS).toBe(3_600_000);
  });

  it("pins directional-signal/v1 parameters", () => {
    expect(DIRECTIONAL_SIGNAL_PARAMS).toEqual({
      fastWindowBars: 12,
      slowWindowBars: 48,
      momentumWindowBars: 24,
      minTrendBps: 20n,
      volatilityWindowBars: 24,
      maxMeanAbsReturnBps: 150n,
      horizonBars: 4,
    });
  });

  it("pins directional-cost/v2 parameters", () => {
    expect(DIRECTIONAL_COST_PARAMS).toEqual({
      takerFeeBpsPerSide: 6n,
      halfSpreadBpsPerSide: 2n,
      slippageBpsPerSide: 5n,
      fallbackFundingPpmPerHour: 13n,
    });
  });

  it("freezes policy objects", () => {
    expect(Object.isFrozen(DIRECTIONAL_SIGNAL_PARAMS)).toBe(true);
    expect(Object.isFrozen(DIRECTIONAL_COST_PARAMS)).toBe(true);
    expect(Object.isFrozen(DIRECTIONAL_INSTRUMENTS)).toBe(true);
  });
});
