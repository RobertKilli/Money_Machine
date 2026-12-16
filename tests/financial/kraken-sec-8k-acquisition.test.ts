import { describe, expect, it } from "vitest";
import { buildKrakenStudyRequests, krakenCloseToPriceAtoms, parseKrakenCandleResponse } from "@/domain/research/kraken-event-study-acquisition";

describe("approved SEC 8-K Kraken request plan", () => {
  it("uses the preceding minute interval and produces the approved request count", () => {
    const measurementTime = Date.UTC(2026, 0, 1, 1, 6);
    const plan = {
      acquisitionWindow: { from: "2026-01-01T00:00:00.000Z", lastHourlyCandleOpen: "2026-01-01T01:00:00.000Z", hourlyEndExclusive: "2026-01-01T02:00:00.000Z" },
      hardCapToUseForAnySeparatelyApprovedAcquisition: 3,
      markPlan: { measurementTimes: [measurementTime], hourlyCandleCount: 2, hourlyRequests: 1, minuteRequestCount: 1 },
      fundingRequests: 1,
      plannedRequestCount: 3,
    };
    const requests = buildKrakenStudyRequests(plan);
    expect(requests).toHaveLength(3);
    const minute = requests.find(request => request.kind === "MINUTE_MARK");
    expect(minute).toMatchObject({ measurementTime, candleOpenTime: measurementTime - 60_000, url: `/api/charts/v1/mark/PF_XBTUSD/1m?from=${measurementTime / 1000 - 60}&to=${measurementTime / 1000}&count=1` });
  });

  it("accepts the exact preceding one-minute candle and rejects misaligned responses", () => {
    const measurementTime = Date.UTC(2026, 0, 1, 1, 6);
    const request = { kind: "MINUTE_MARK", measurementTime, candleOpenTime: measurementTime - 60_000, url: "/fixture" } as const;
    expect(parseKrakenCandleResponse({ candles: [{ time: request.candleOpenTime, close: "123.456" }] }, request).candles).toEqual([{ time: request.candleOpenTime, close: "123.456" }]);
    expect(krakenCloseToPriceAtoms("123.456")).toBe(12345n);
    expect(() => parseKrakenCandleResponse({ candles: [{ time: measurementTime, close: "123.45" }] }, request)).toThrow("KRAKEN_MINUTE_CANDLE_MISMATCH");
  });
});
