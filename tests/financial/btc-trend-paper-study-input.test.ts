import { describe, expect, it } from "vitest";
import { prepareBtcTrendStudyInput } from "@/application/research/btc-trend-paper-study-input";

const HOUR = 3_600_000;
const T0 = Date.UTC(2024, 0, 1);

describe("BTC trend cached input adapter", () => {
  it("reuses the Kraken mark and funding parsers with close-time availability", () => {
    const input = prepareBtcTrendStudyInput({
      markResponses: [
        { candles: [
          { time: T0, close: "123.45" },
          { time: T0 + HOUR, close: "124.00" },
        ] },
      ],
      fundingResponse: { result: "success", rates: [
        { timestamp: "2024-01-01T00:00:00Z", relativeFundingRate: "0.000013" },
        { timestamp: "2024-01-01T01:00:00Z", relativeFundingRate: "-0.000025" },
      ] },
      fetchedAt: T0 + 3 * HOUR,
    });
    expect(input.hours).toEqual([
      { openTime: T0, closeTime: T0 + HOUR, closePriceAtoms: 12_345n },
      { openTime: T0 + HOUR, closeTime: T0 + 2 * HOUR, closePriceAtoms: 12_400n },
    ]);
    expect(input.funding).toEqual([
      { instrumentId: "BTC-USD-PERP", fundingTime: T0 + HOUR, ratePpm: 13n },
      { instrumentId: "BTC-USD-PERP", fundingTime: T0 + 2 * HOUR, ratePpm: -25n },
    ]);
  });
});
