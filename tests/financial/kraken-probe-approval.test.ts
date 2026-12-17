import { describe, expect, it } from "vitest";
import approval from "../../config/intelligence/kraken-sec-8k-probe-approval.json";
import { classifyKrakenMarkHistory, KRAKEN_PROBE_PLANNED_REQUESTS, parseKrakenProbeApproval } from "@/domain/research/kraken-probe-approval";

describe("one-time Kraken probe approval", () => {
  it("pins the owner-approved public BTC-only scope and bounded request policy", () => {
    const parsed = parseKrakenProbeApproval(approval);
    expect(parsed).toMatchObject({
      approvalId: "kraken-btc-event-study-history-probe-2026-12-16",
      approvedAt: "2026-12-16",
      scope: "PUBLIC_KRAKEN_FUTURES_BTC_PERP_MARK_AND_FUNDING_PROBE_ONLY",
      symbol: "PF_XBTUSD",
      maxRequests: 20,
      minimumIntervalMs: 1000,
      rawSeriesPersistence: "FORBIDDEN",
      bulkAcquisition: "BLOCKED",
      commercialUse: "NOT_APPROVED",
    });
    expect(KRAKEN_PROBE_PLANNED_REQUESTS).toBe(9);
    expect(KRAKEN_PROBE_PLANNED_REQUESTS).toBeLessThanOrEqual(parsed!.maxRequests);
    expect(parsed?.allowedPathPrefixes).toHaveLength(3);
  });

  it.each([
    ["request cap", { maxRequests: 21 }],
    ["rate limit", { minimumIntervalMs: 999 }],
    ["symbol", { symbol: "PF_ETHUSD" }],
    ["scope", { scope: "BULK_ACQUISITION" }],
    ["series persistence", { rawSeriesPersistence: "ALLOWED" }],
    ["commercial use", { commercialUse: "APPROVED" }],
    ["extra endpoint", { allowedPathPrefixes: [...approval.allowedPathPrefixes, "/api/v3/orders"] }],
  ])("rejects altered %s approval material", (_name, change) => {
    expect(parseKrakenProbeApproval({ ...approval, ...change })).toBeNull();
  });
});

describe("Kraken mark history window classification", () => {
  const from = Date.UTC(2024, 0, 1) / 1000;
  const to = from + 24 * 60 * 60;

  it("classifies fixture candles within the bounded window as available", () => {
    const fixtureResponse = { candles: [{ time: (from + 3_600) * 1000 }, { time: (to - 3_600) * 1000 }], more_candles: false };
    const result = classifyKrakenMarkHistory("2024-01-01", "1h", from, to, fixtureResponse.candles.map(candle => candle.time), fixtureResponse.more_candles);
    expect(result).toMatchObject({ classification: "AVAILABLE", countReturned: 2, firstReturnedTimestamp: new Date((from + 3_600) * 1000).toISOString(), lastReturnedTimestamp: new Date((to - 3_600) * 1000).toISOString() });
  });

  it("classifies an empty fixture response as empty", () => {
    const fixtureResponse: { candles: Array<{ time: number }>; more_candles: boolean } = { candles: [], more_candles: false };
    const result = classifyKrakenMarkHistory("2024-01-01", "1h", from, to, fixtureResponse.candles.map(candle => candle.time), fixtureResponse.more_candles);
    expect(result).toMatchObject({ classification: "EMPTY", countReturned: 0, firstReturnedTimestamp: null, lastReturnedTimestamp: null });
  });

  it("classifies fixture candles outside the requested window as unexpected", () => {
    const fixtureResponse = { candles: [{ time: (from - 3_600) * 1000 }, { time: (from + 3_600) * 1000 }], more_candles: true };
    const result = classifyKrakenMarkHistory("2024-01-01", "1h", from, to, fixtureResponse.candles.map(candle => candle.time), fixtureResponse.more_candles);
    expect(result).toMatchObject({ classification: "UNEXPECTED", countReturned: 2, firstReturnedTimestamp: new Date((from - 3_600) * 1000).toISOString(), lastReturnedTimestamp: new Date((from + 3_600) * 1000).toISOString() });
  });
});
