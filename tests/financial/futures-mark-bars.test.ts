import { describe, expect, it } from "vitest";
import { price } from "@/domain/financial/price";
import { barsAvailableAt, validateMarkBarSeries, type MarkBar } from "@/domain/futures/mark-bars";

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 1);

function bar(index: number, overrides: Partial<MarkBar> = {}): MarkBar {
  const openTime = T0 + index * H;
  return {
    instrumentId: "BTC-USD-PERP",
    openTime,
    closeTime: openTime + H,
    availableAt: openTime + H + 60_000,
    close: price("USD", 10_000_000n + BigInt(index), 2),
    ...overrides,
  };
}

describe("validateMarkBarSeries", () => {
  it("accepts a contiguous single-instrument series and returns a frozen copy", () => {
    const input = [bar(0), bar(1), bar(2)];
    const result = validateMarkBarSeries(input);
    expect(result).toEqual(input);
    expect(result).not.toBe(input);
    expect(Object.isFrozen(result)).toBe(true);
  });

  it("rejects an empty series", () => {
    expect(() => validateMarkBarSeries([])).toThrow(/^EMPTY_SERIES/);
  });

  it("rejects mixed instruments", () => {
    expect(() => validateMarkBarSeries([bar(0), bar(1, { instrumentId: "ETH-USD-PERP" })])).toThrow(/^MIXED_INSTRUMENT/);
  });

  it("rejects mixed price scale", () => {
    expect(() => validateMarkBarSeries([bar(0), bar(1, { close: price("USD", 100_000_000n, 3) })])).toThrow(/^MIXED_PRICE_UNIT/);
  });

  it("rejects mixed currency", () => {
    expect(() => validateMarkBarSeries([bar(0), bar(1, { close: price("NOK", 10_000_000n, 2) })])).toThrow(/^MIXED_PRICE_UNIT/);
  });

  it("rejects a bar that is not exactly one hour", () => {
    expect(() => validateMarkBarSeries([bar(0, { closeTime: T0 + H - 1 })])).toThrow(/^INVALID_BAR_INTERVAL/);
  });

  it("rejects a missing hour", () => {
    expect(() => validateMarkBarSeries([bar(0), bar(2)])).toThrow(/^NON_CONTIGUOUS_BARS/);
  });

  it("rejects bars available before they close", () => {
    expect(() => validateMarkBarSeries([bar(0, { availableAt: T0 + H - 1 })])).toThrow(/^AVAILABLE_BEFORE_CLOSE/);
  });
});

describe("barsAvailableAt", () => {
  it("excludes a bar that becomes available 1 ms after the decision", () => {
    const series = [bar(0), bar(1)];
    const decision = series[1].availableAt - 1;
    expect(barsAvailableAt(series, decision)).toEqual([series[0]]);
    expect(barsAvailableAt(series, decision + 1)).toEqual(series);
  });
});
