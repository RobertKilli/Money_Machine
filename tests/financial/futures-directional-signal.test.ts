import { describe, expect, it } from "vitest";
import { predictDirection } from "@/domain/futures/directional-signal";
import { DIRECTIONAL_SIGNAL_V2 } from "@/domain/futures/policies";
import { price } from "@/domain/financial/price";
import {
  barsFromCloses,
  choppySeries,
  fallingSeries,
  flatSeries,
  risingSeries,
} from "../fixtures/futures/mark-bar-fixtures";

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 1);

function decideAtLast(bars: ReturnType<typeof risingSeries>) {
  return predictDirection(bars, bars[bars.length - 1].availableAt);
}

describe("predictDirection (directional-signal/v1)", () => {
  it("goes LONG on a steady uptrend", () => {
    const p = decideAtLast(risingSeries("BTC-USD-PERP", T0, 60));
    expect(p.direction).toBe("LONG");
    expect(p.reasonCode).toBe("TREND_UP_CONFIRMED");
    expect(p.version).toBe("directional-signal/v1");
    expect(p.horizonBars).toBe(4);
  });

  it("goes SHORT on a steady downtrend", () => {
    const p = decideAtLast(fallingSeries("BTC-USD-PERP", T0, 60));
    expect(p.direction).toBe("SHORT");
    expect(p.reasonCode).toBe("TREND_DOWN_CONFIRMED");
  });

  it("stays FLAT on a flat market", () => {
    const p = decideAtLast(flatSeries("BTC-USD-PERP", T0, 60));
    expect(p.direction).toBe("FLAT");
    expect(p.reasonCode).toBe("WEAK_TREND");
  });

  it("stays FLAT when volatility is too high", () => {
    const p = decideAtLast(choppySeries("BTC-USD-PERP", T0, 60));
    expect(p.direction).toBe("FLAT");
    expect(p.reasonCode).toBe("VOLATILITY_TOO_HIGH");
  });

  it("stays FLAT with only 48 bars", () => {
    const p = decideAtLast(risingSeries("BTC-USD-PERP", T0, 48));
    expect(p.direction).toBe("FLAT");
    expect(p.reasonCode).toBe("INSUFFICIENT_HISTORY");
    expect(p.trendBps).toBeNull();
  });

  it("stays FLAT when the latest close is more than one interval old", () => {
    const bars = risingSeries("BTC-USD-PERP", T0, 60);
    const p = predictDirection(bars, bars[59].closeTime + 2 * H);
    expect(p.direction).toBe("FLAT");
    expect(p.reasonCode).toBe("STALE_DATA");
  });

  it("ignores bars that are not yet available at the decision time", () => {
    const bars = risingSeries("BTC-USD-PERP", T0, 60);
    const decision = bars[59].availableAt;
    const late = { ...fallingSeries("BTC-USD-PERP", bars[59].closeTime, 1)[0], close: price("USD", 1_000n, 2) };
    const without = predictDirection(bars, decision);
    const withLate = predictDirection([...bars, late], decision);
    expect(withLate).toEqual(without);
  });

  it("is deterministic", () => {
    const bars = risingSeries("ETH-USD-PERP", T0, 60);
    expect(decideAtLast(bars)).toEqual(decideAtLast(bars));
  });

  it("matches a hand-computed golden case", () => {
    // 37 bars at $100.00, then 12 bars at $101.00 (49 bars).
    const closes = [...Array<bigint>(37).fill(10_000n), ...Array<bigint>(12).fill(10_100n)];
    const bars = barsFromCloses("BTC-USD-PERP", T0, closes);
    const p = decideAtLast(bars);
    // fast = 10100, slow = (36*10000 + 12*10100)/48 = 10025; trend = 75*10000/10025 = 74
    expect(p.trendBps).toBe(74n);
    // momentum vs 24 bars earlier: (10100 - 10000)*10000/10000 = 100
    expect(p.momentumBps).toBe(100n);
    // one 100 bps return in the last 24: floor(100/24) = 4
    expect(p.meanAbsReturnBps).toBe(4n);
    expect(p.direction).toBe("LONG");
    expect(p.decisionBarCloseTime).toBe(bars[48].closeTime);
    expect(p.inputHash).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe("predictDirection config (v1 unchanged, v2 added)", () => {
  it("keeps the v1 input hash byte-identical after parameterization", () => {
    const bars = risingSeries("BTC-USD-PERP", T0, 60);
    expect(decideAtLast(bars).inputHash).toBe("7fc0a2e2005ba412fb455db58ed631b99230bdce00dbf5bd0e222279f4b518db");
  });

  it("v2 declares its own version, 24-hour horizon and parameters", () => {
    expect(DIRECTIONAL_SIGNAL_V2.version).toBe("directional-signal/v2");
    expect(DIRECTIONAL_SIGNAL_V2.params).toEqual({
      fastWindowBars: 24, slowWindowBars: 96, momentumWindowBars: 48, minTrendBps: 40n,
      volatilityWindowBars: 24, maxMeanAbsReturnBps: 150n, horizonBars: 24,
    });
  });

  it("v2 needs 97 bars and then goes LONG on a steady uptrend with horizon 24", () => {
    const short = risingSeries("BTC-USD-PERP", T0, 96);
    expect(predictDirection(short, short[95].availableAt, DIRECTIONAL_SIGNAL_V2).reasonCode).toBe("INSUFFICIENT_HISTORY");
    const bars = risingSeries("BTC-USD-PERP", T0, 140);
    const p = predictDirection(bars, bars[139].availableAt, DIRECTIONAL_SIGNAL_V2);
    expect(p.version).toBe("directional-signal/v2");
    expect(p.direction).toBe("LONG");
    expect(p.horizonBars).toBe(24);
  });

  it("v2 and v1 hash the same bars differently", () => {
    const bars = risingSeries("BTC-USD-PERP", T0, 140);
    const at = bars[139].availableAt;
    expect(predictDirection(bars, at, DIRECTIONAL_SIGNAL_V2).inputHash).not.toBe(predictDirection(bars, at).inputHash);
  });

  it("v2 stays FLAT on a falling-then-flat market below the 40 bps trend floor", () => {
    const bars = flatSeries("BTC-USD-PERP", T0, 140);
    expect(predictDirection(bars, bars[139].availableAt, DIRECTIONAL_SIGNAL_V2).reasonCode).toBe("WEAK_TREND");
  });
});
