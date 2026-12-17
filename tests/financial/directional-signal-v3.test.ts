import { describe, expect, it } from "vitest";
import {
  buildDirectionalSignalV3DailyBars,
  computeDirectionalSignalV3Target,
  evaluateDirectionalSignalV3,
  runDirectionalSignalV3,
  type DirectionalSignalV3Hour,
} from "@/domain/futures/directional-signal-v3";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const START = Date.UTC(2026, 0, 1);

function completeHours(dayCount: number, close: (openTime: number) => bigint): DirectionalSignalV3Hour[] {
  return Array.from({ length: dayCount * 24 }, (_, index) => {
    const openTime = START + index * HOUR;
    return { openTime, closeTime: openTime + HOUR, closePriceAtoms: close(openTime) };
  });
}

describe("directional-signal/v3 T1 targets", () => {
  it("builds complete UTC daily closes and computes T1 in thirds from exact 20/60/120-day anchors", () => {
    const hours = completeHours(122, (openTime) => {
      const day = Math.floor((openTime - START) / DAY);
      const hour = new Date(openTime).getUTCHours();
      return day === 120 && hour === 23 ? 11_000n : 10_000n;
    });
    const daily = buildDirectionalSignalV3DailyBars(hours);
    expect(computeDirectionalSignalV3Target(daily, START + 121 * DAY)).toBe(3n);
  });

  it("starts with only pre-activation history, holds on a missing anchor, and ignores future bars", () => {
    const hours = completeHours(122, (openTime) => {
      const day = Math.floor((openTime - START) / DAY);
      const hour = new Date(openTime).getUTCHours();
      return day === 120 && hour === 23 ? 11_000n : 10_000n;
    });
    const daily = buildDirectionalSignalV3DailyBars(hours);
    const signalTime = START + 121 * DAY;
    const known = computeDirectionalSignalV3Target(daily, signalTime);
    expect(computeDirectionalSignalV3Target([...daily, { dayStart: signalTime, availableAt: signalTime + DAY, closePriceAtoms: 1n }], signalTime)).toBe(known);
    expect(computeDirectionalSignalV3Target(daily.filter((bar) => bar.dayStart !== signalTime - 121 * DAY), signalTime)).toBeNull();
  });
});

describe("directional-signal/v3 forward decision", () => {
  it("applies strict stop-only checks at day 90 and the fixed no-extension day-365 rule", () => {
    const base = {
      activationTime: START,
      firstForwardFillTime: START + HOUR,
      fixedCapitalMinor: 10_000n,
      day90: { maximumDrawdownBps: 5_000n, netReturnBps: -2_000n },
      day365: {
        annualisedReturnBps: 401n,
        returnVolatilityRatioMicro: 300_000n,
        benchmarkReturnVolatilityRatioMicro: 200_000n,
        maxDrawdownBps: 2_000n,
        benchmarkMaxDrawdownBps: 3_000n,
        positiveQuarterCount: 2,
        positiveSingleLookbackCount: 2,
      },
    } as const;
    expect(evaluateDirectionalSignalV3({ ...base, day365: undefined }).status).toBe("ACTIVE");
    expect(evaluateDirectionalSignalV3({ ...base, day90: { ...base.day90, maximumDrawdownBps: 5_001n } }).status).toBe("NOT_CONFIRMED_STOPPED");
    expect(evaluateDirectionalSignalV3({ ...base, day365: { ...base.day365, positiveQuarterCount: 1 } }).status).toBe("NOT_CONFIRMED_FINAL");
    expect(evaluateDirectionalSignalV3(base).status).toBe("CANDIDATE_FINAL");
    expect(evaluateDirectionalSignalV3({ ...base, day90: { ...base.day90, maximumDrawdownBpsMicro: 5_000_000_001n } }).status).toBe("NOT_CONFIRMED_STOPPED");
  });

  it("starts forward at the delayed fill, holds fixed BTC size, and prefers observed funding over fallback", () => {
    const activationTime = START + 121 * DAY;
    const warmupHours = completeHours(121, (openTime) => {
      const day = Math.floor((openTime - START) / DAY);
      return day === 120 && new Date(openTime).getUTCHours() === 23 ? 11_000n : 10_000n;
    });
    const forwardHours = Array.from({ length: 6 }, (_, index) => {
      const openTime = activationTime + index * HOUR;
      return { openTime, closeTime: openTime + HOUR, closePriceAtoms: 20_000n };
    });
    const result = runDirectionalSignalV3({
      activationTime, warmupHours, forwardHours,
      funding: [{ fundingTime: activationTime + 2 * HOUR, ratePpm: 100n }],
      asOf: activationTime + 6 * HOUR,
    });
    expect(result.firstForwardFillTime).toBe(activationTime + HOUR);
    expect(result.fixedCapitalMinor).toBe(20_000n);
    expect(result.T1.positionChanges).toBe(1);
    expect(result.T1.costsScaled).toBe(78_000_000n);
    expect(result.T1.observedFundingPnlScaled).toBe(-6_000_000n);
    expect(result.T1.fallbackFundingSlots).toBe(4);
    expect(result.T1.meanEffectiveExposurePercentMicro).toBe(100_000_000n);
    expect(result.T1.maximumEffectiveExposurePercentMicro).toBe(100_000_000n);
  });

  it("keeps the held target when a scheduled midnight fill candle is missing", () => {
    const activationTime = START + 121 * DAY;
    const warmupHours = completeHours(121, (openTime) => {
      const day = Math.floor((openTime - START) / DAY);
      return day === 120 && new Date(openTime).getUTCHours() === 23 ? 11_000n : 10_000n;
    });
    const forwardHours = Array.from({ length: 28 }, (_, index) => index).filter((index) => index !== 24).map((index) => {
      const openTime = activationTime + index * HOUR;
      return { openTime, closeTime: openTime + HOUR, closePriceAtoms: 20_000n + BigInt(index) };
    });
    const result = runDirectionalSignalV3({ activationTime, warmupHours, forwardHours, funding: [], asOf: activationTime + 28 * HOUR });
    expect(result.firstForwardFillTime).toBe(activationTime + HOUR);
    expect(result.T1.positionChanges).toBe(1);
  });
});
