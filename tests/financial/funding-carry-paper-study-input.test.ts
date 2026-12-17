import { describe, expect, it } from "vitest";
import { prepareFundingCarryStudyInput } from "@/application/research/funding-carry-paper-study-input";

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 1);
const fetchedAt = T0 + 10 * H;

function candleRows(prices: readonly string[]) {
  return prices.map((close, index) => ({ time: T0 + index * H, close }));
}

describe("prepareFundingCarryStudyInput", () => {
  it("reuses the Kraken funding and mark candle parsers and aligns spot closes", () => {
    const input = prepareFundingCarryStudyInput({
      spotResponses: [{ candles: candleRows(["100.00", "101.00", "102.00"]) }],
      markResponses: [{ candles: candleRows(["100.00", "100.50", "101.00"]) }],
      fundingResponse: {
        result: "success",
        rates: [
          { timestamp: "2026-01-01T00:00:00Z", relativeFundingRate: "0.0001" },
          { timestamp: "2026-01-01T01:00:00Z", relativeFundingRate: "-0.0001" },
        ],
      },
      fetchedAt,
    });
    expect(input.hours).toHaveLength(3);
    expect(input.hours[0]).toEqual({
      openTime: T0,
      closeTime: T0 + H,
      spotClosePriceAtoms: 10_000n,
      perpMarkPriceAtoms: 10_000n,
    });
    expect(input.hours[2]?.spotClosePriceAtoms).toBe(10_200n);
    expect(input.funding.map((item) => item.fundingTime)).toEqual([T0 + H, T0 + 2 * H]);
    expect(input.funding.map((item) => item.ratePpm)).toEqual([100n, -100n]);
  });

  it("fails closed when a spot interval is missing instead of shortening the study silently", () => {
    expect(() => prepareFundingCarryStudyInput({
      spotResponses: [{ candles: candleRows(["100.00", "102.00"]).filter((row) => row.time !== T0 + H) }],
      markResponses: [{ candles: candleRows(["100.00", "101.00", "102.00"]) }],
      fundingResponse: { result: "success", rates: [
        { timestamp: "2026-01-01T00:00:00Z", relativeFundingRate: "0.0001" },
        { timestamp: "2026-01-01T01:00:00Z", relativeFundingRate: "0.0001" },
      ] },
      fetchedAt,
    })).toThrow(/SPOT_MARK_HOUR_COUNT_MISMATCH|SPOT_MARK_HOUR_MISMATCH/);
  });

  it("keeps historical funding beyond the live parser lookback for offline replay", () => {
    const rates = Array.from({ length: 241 }, (_, i) => ({
      timestamp: new Date(T0 + i * H).toISOString().replace(".000Z", "Z"),
      relativeFundingRate: "0.00001",
    }));
    const input = prepareFundingCarryStudyInput({
      spotResponses: [{ candles: candleRows(["100.00"]) }],
      markResponses: [{ candles: candleRows(["100.00"]) }],
      fundingResponse: { result: "success", rates },
      fetchedAt: T0 + 500 * H,
    });
    expect(input.funding).toHaveLength(241);
  });
});
