import { describe, expect, it } from "vitest";
import { assertBtcTrendV3WarmupPlanApproved, buildBtcTrendV3WarmupPlan, validateBtcTrendV3WarmupCoverage } from "@/domain/futures/btc-trend-v3-warmup-plan";

describe("BTC trend v3 warm-up request plan", () => {
  it("covers 121 complete UTC days before the activation date in 121 capped hourly requests", () => {
    const plan = buildBtcTrendV3WarmupPlan("2026-12-18T10:00:00.000Z");
    const activationDate = Date.UTC(2026, 11, 18);
    expect(plan.activationHourUtc).toBe(Date.UTC(2026, 11, 18, 10));
    expect(plan.fromUtc).toBe(activationDate - 121 * 86_400_000);
    expect(plan.toUtc).toBe(activationDate);
    expect(plan.requests).toHaveLength(121);
    expect(plan.requests.every((item) => item.count === 24)).toBe(true);
    expect(plan.plannedHourlyRows).toBe(121 * 24);
    expect(plan.retryAllowance).toBe(100);
    expect(plan.totalAttemptCap).toBe(221);
    expect(plan.requestPlanSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it("produces the same hash for identical activation input and rejects a non-hour boundary", () => {
    const activation = "2026-12-18T10:00:00.000Z";
    expect(buildBtcTrendV3WarmupPlan(activation).requestPlanSha256).toBe(buildBtcTrendV3WarmupPlan(activation).requestPlanSha256);
    expect(() => buildBtcTrendV3WarmupPlan("2026-12-18T10:01:00.000Z")).toThrow("ACTIVATION_HOUR_INVALID");
  });

  it("requires the exact plan hash before acquisition can be authorized", () => {
    const plan = buildBtcTrendV3WarmupPlan("2026-12-18T10:00:00.000Z");
    expect(() => assertBtcTrendV3WarmupPlanApproved(plan, "0".repeat(64))).toThrow("WARMUP_PLAN_APPROVAL_MISMATCH");
    expect(() => assertBtcTrendV3WarmupPlanApproved(plan, plan.requestPlanSha256)).not.toThrow();
  });

  it("requires every hourly row in all 121 days before activation for first-signal anchors", () => {
    const plan = buildBtcTrendV3WarmupPlan("2026-12-18T10:00:00.000Z");
    const rows = Array.from({ length: plan.plannedHourlyRows }, (_, index) => {
      const openTime = plan.fromUtc + index * 3_600_000;
      return { openTime, closeTime: openTime + 3_600_000, closePriceAtoms: 100n };
    });
    expect(validateBtcTrendV3WarmupCoverage(plan, rows)).toBe(2_904);
    expect(() => validateBtcTrendV3WarmupCoverage(plan, rows.slice(1))).toThrow("WARMUP_ROW_COUNT_INVALID");
    expect(() => validateBtcTrendV3WarmupCoverage(plan, rows.map((row, index) => index === 7 ? { ...row, openTime: row.openTime + 3_600_000 } : row))).toThrow("WARMUP_HOURLY_COVERAGE_INVALID");
  });
});
