import { describe, expect, it } from "vitest";
import approval from "../../config/intelligence/kraken-sec-8k-probe-approval.json";
import { KRAKEN_PROBE_PLANNED_REQUESTS, parseKrakenProbeApproval } from "@/domain/research/kraken-probe-approval";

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
