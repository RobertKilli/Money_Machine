import { describe, expect, it } from "vitest";
import {
  buildBtcTrendDailyBars,
  computeBtcTrendTargetForLookback,
  computeBtcTrendTargets,
  runBtcTrendPaperStudy,
  type BtcTrendHour,
  type BtcTrendStudyInput,
} from "@/domain/research/btc-trend-paper-study";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const BASE = Date.UTC(2024, 0, 1);

function makeHours(days: number, closePrice: (openTime: number) => bigint, missingOpens: ReadonlySet<number> = new Set()): BtcTrendHour[] {
  const hours: BtcTrendHour[] = [];
  for (let offset = 0; offset < days * 24; offset += 1) {
    const openTime = BASE + offset * HOUR;
    if (missingOpens.has(openTime)) continue;
    hours.push({ openTime, closeTime: openTime + HOUR, closePriceAtoms: closePrice(openTime) });
  }
  return hours;
}

describe("BTC trend daily bar construction", () => {
  it("uses the 23:00 candle close and makes it available at the next UTC midnight", () => {
    const bars = buildBtcTrendDailyBars(makeHours(2, (openTime) => BigInt((openTime - BASE) / HOUR + 100)));
    expect(bars).toHaveLength(2);
    expect(bars[0]).toEqual({ dayStart: BASE, availableAt: BASE + DAY, closePriceAtoms: 123n });
  });

  it("omits a UTC daily bar when any hourly candle is missing", () => {
    const missing = new Set([BASE + DAY + 7 * HOUR]);
    const bars = buildBtcTrendDailyBars(makeHours(3, () => 100n, missing));
    expect(bars.map((bar) => bar.dayStart)).toEqual([BASE, BASE + 2 * DAY]);
  });
});

describe("BTC trend signal availability and fills", () => {
  it("does not use a future daily close to calculate the current target", () => {
    const bars = buildBtcTrendDailyBars(makeHours(122, (openTime) => {
      const day = Math.floor((openTime - BASE) / DAY);
      if (day === 120 && new Date(openTime).getUTCHours() === 23) return 20_000n;
      return 10_000n;
    }));
    const signalTime = BASE + 121 * DAY;
    const known = computeBtcTrendTargets(bars, signalTime);
    const withFuture = computeBtcTrendTargets([
      ...bars,
      { dayStart: signalTime, availableAt: signalTime + DAY, closePriceAtoms: 1_000_000_000n },
    ], signalTime);
    expect(known).toEqual(withFuture);
    expect(known?.T1).toBe(3n);
  });

  it("allows an informational single-lookback target when only that exact anchor exists", () => {
    const daily = [
      { dayStart: BASE, availableAt: BASE + DAY, closePriceAtoms: 10_000n },
      { dayStart: BASE + 20 * DAY, availableAt: BASE + 21 * DAY, closePriceAtoms: 11_000n },
    ];
    expect(computeBtcTrendTargets(daily, BASE + 21 * DAY)).toBeNull();
    expect(computeBtcTrendTargetForLookback(daily, BASE + 21 * DAY, 20)).toBe(3n);
  });

  it("fills one hour after the 120-day signal and uses the delayed candle close", () => {
    const hours = makeHours(122, (openTime) => {
      const day = Math.floor((openTime - BASE) / DAY);
      if (day === 120 && new Date(openTime).getUTCHours() === 23) return 11_000n;
      if (openTime === BASE + 121 * DAY) return 20_000n;
      if (openTime === BASE + 121 * DAY + HOUR) return 21_000n;
      return 10_000n;
    });
    const input: BtcTrendStudyInput = { hours, funding: [] };
    const result = runBtcTrendPaperStudy(input);
    expect(result.startSignalTime).toBe(BASE + 121 * DAY);
    expect(result.T1.firstFillTime).toBe(BASE + 121 * DAY + HOUR);
    expect(result.T1.firstFillPriceAtoms).toBe(20_000n);
  });

  it("skips a target when its scheduled fill candle is absent and waits for a later valid signal", () => {
    const firstSignal = BASE + 121 * DAY;
    const hours = makeHours(123, (openTime) => {
      const day = Math.floor((openTime - BASE) / DAY);
      if (day < 120) return 10_000n;
      if (day === 120 && new Date(openTime).getUTCHours() === 23) return 11_000n;
      return 20_000n;
    }).filter((hour) => hour.openTime !== firstSignal);
    hours.push(
      { openTime: firstSignal + 2 * DAY, closeTime: firstSignal + 2 * DAY + HOUR, closePriceAtoms: 20_000n },
      { openTime: firstSignal + 2 * DAY + HOUR, closeTime: firstSignal + 2 * DAY + 2 * HOUR, closePriceAtoms: 20_000n },
    );
    const result = runBtcTrendPaperStudy({ hours, funding: [] });
    expect(result.startSignalTime).toBe(firstSignal + 2 * DAY);
    expect(result.firstFillTime).toBe(firstSignal + 2 * DAY + HOUR);
  });

  it("charges v2 per-side costs, observed funding and missing-slot fallback on the fixed BTC quantity", () => {
    const signalTime = BASE + 121 * DAY;
    const hours = makeHours(121, (openTime) => {
      const day = Math.floor((openTime - BASE) / DAY);
      if (day === 120 && new Date(openTime).getUTCHours() === 23) return 11_000n;
      return 10_000n;
    });
    hours.push(
      { openTime: signalTime, closeTime: signalTime + HOUR, closePriceAtoms: 20_000n },
      { openTime: signalTime + HOUR, closeTime: signalTime + 2 * HOUR, closePriceAtoms: 21_000n },
      { openTime: signalTime + 2 * HOUR, closeTime: signalTime + 3 * HOUR, closePriceAtoms: 22_000n },
    );
    const result = runBtcTrendPaperStudy({
      hours,
      funding: [{ instrumentId: "BTC-USD-PERP", fundingTime: signalTime + 2 * HOUR, ratePpm: 100n }],
    });
    expect(result.T1.positionChanges).toBe(2); // entry and final close
    expect(result.T1.totalCostsBpsMicro).toBe(27_300_000n);
    expect(result.T1.observedFundingPaidBpsMicro).toBe(1_050_000n);
    expect(result.T1.fallbackFundingSlots).toBe(1);
    expect(result.T1.fallbackFundingPaidBpsMicro).toBe(143_000n);
    expect(result.T1.maximumEffectiveExposurePercentMicro).toBe(110_000_000n);
    expect(result.T1.meanEffectiveExposurePercentMicro).toBe(107_500_000n);
  });

  it("keeps T2 flat for a negative signal while benchmark B holds the same fixed BTC quantity", () => {
    const signalTime = BASE + 121 * DAY;
    const hours = makeHours(121, (openTime) => {
      const day = Math.floor((openTime - BASE) / DAY);
      if (day === 120 && new Date(openTime).getUTCHours() === 23) return 9_000n;
      return 10_000n;
    });
    hours.push(
      { openTime: signalTime, closeTime: signalTime + HOUR, closePriceAtoms: 20_000n },
      { openTime: signalTime + HOUR, closeTime: signalTime + 2 * HOUR, closePriceAtoms: 21_000n },
    );
    const result = runBtcTrendPaperStudy({ hours, funding: [] });
    expect(result.T1.firstFillTime).toBe(signalTime + HOUR);
    expect(result.T1.firstFillPriceAtoms).toBe(20_000n);
    expect(result.T2.firstFillTime).toBeNull();
    expect(result.T2.positionChanges).toBe(0);
    expect(result.T2.maximumEffectiveExposurePercentMicro).toBe(0n);
    expect(result.B.firstFillTime).toBe(signalTime + HOUR);
    expect(result.B.firstFillPriceAtoms).toBe(20_000n);
    expect(result.B.maximumEffectiveExposurePercentMicro).toBe(105_000_000n);
  });

  it("uses sample daily volatility and a rolling 24-hour held-position loss", () => {
    const signalTime = BASE + 121 * DAY;
    const hours = makeHours(124, (openTime) => {
      const day = Math.floor((openTime - BASE) / DAY);
      const hourOfDay = new Date(openTime).getUTCHours();
      if (day < 120) return 10_000n;
      if (day === 120 && hourOfDay === 23) return 11_000n;
      if (day <= 121) return 20_000n;
      if (day === 122) return 21_000n;
      return 20_000n;
    });
    const finalDay = BASE + 124 * DAY;
    for (let hour = 0; hour < 19; hour += 1) {
      const openTime = finalDay + hour * HOUR;
      hours.push({ openTime, closeTime: openTime + HOUR, closePriceAtoms: 20_000n });
    }
    const firstFillTime = signalTime + HOUR;
    const endTime = finalDay + 19 * HOUR;
    const dailyBars = buildBtcTrendDailyBars(hours);
    expect([0, 1, 2, 3].map((offset) => computeBtcTrendTargets(dailyBars, signalTime + offset * DAY)?.T1)).toEqual([3n, 3n, 3n, 3n]);
    const funding = [];
    for (let time = firstFillTime + HOUR; time <= endTime; time += HOUR) {
      funding.push({ instrumentId: "BTC-USD-PERP" as const, fundingTime: time, ratePpm: 0n });
    }
    const result = runBtcTrendPaperStudy({ hours, funding });
    expect(result.T1.dailyVolatilitySamples).toBe(2);
    expect(result.T1.annualisedVolatilityBpsMicro).toBeGreaterThan(13_509_000_000n);
    expect(result.T1.annualisedVolatilityBpsMicro).toBeLessThan(13_510_000_000n);
    expect(result.T1.worst24hAdverseBpsMicro).toBe(500_000_000n);
  });
});
