import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { REVOKED_BTC_TREND_V3_WARMUP_PLANS, assertBtcTrendV3WarmupPlanApproved, buildBtcTrendV3WarmupPlan, validateBtcTrendV3WarmupCoverage } from "@/domain/futures/btc-trend-v3-warmup-plan";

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
    const plan = buildBtcTrendV3WarmupPlan("2026-12-22T10:00:00.000Z");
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

  describe("revoked plans", () => {
    const revokedHash = "83749fc5b42272d6aa9161db5b4442e6a9a08116209497063e643b464f2e3af9";

    it("records the missed 2026-12-18T10:00Z plan as revoked and still reproduces its hash", () => {
      expect(REVOKED_BTC_TREND_V3_WARMUP_PLANS[revokedHash]?.revokedOn).toBe("2026-12-19");
      expect(buildBtcTrendV3WarmupPlan("2026-12-18T10:00:00.000Z").requestPlanSha256).toBe(revokedHash);
    });

    it("records the 2026-12-17T16:00Z plan as revoked and still reproduces its hash", () => {
      const hash = "0c66a2962738b79abb1d0800f378d2b1cbfe36611828cc17fb588a560f526dca";
      expect(REVOKED_BTC_TREND_V3_WARMUP_PLANS[hash]?.revokedOn).toBe("2026-12-19");
      const plan = buildBtcTrendV3WarmupPlan("2026-12-17T16:00:00.000Z");
      expect(plan.requestPlanSha256).toBe(hash);
      expect(() => assertBtcTrendV3WarmupPlanApproved(plan, hash)).toThrow("WARMUP_PLAN_REVOKED");
    });

    it("refuses the revoked plan even with its exact hash, while a new activation hour is approvable", () => {
      const revoked = buildBtcTrendV3WarmupPlan("2026-12-18T10:00:00.000Z");
      expect(() => assertBtcTrendV3WarmupPlanApproved(revoked, revokedHash)).toThrow("WARMUP_PLAN_REVOKED");
      const next = buildBtcTrendV3WarmupPlan("2026-12-22T10:00:00.000Z");
      expect(next.requestPlanSha256).not.toBe(revokedHash);
      expect(() => assertBtcTrendV3WarmupPlanApproved(next, next.requestPlanSha256)).not.toThrow();
    });

    it.each(["acquire", "activate"] as const)("the %s command exits with WARMUP_PLAN_REVOKED before any network or database access", (command) => {
      const root = process.cwd();
      const temp = mkdtempSync(join(tmpdir(), "v3-revoked-"));
      try {
        const plan = buildBtcTrendV3WarmupPlan("2026-12-18T10:00:00.000Z");
        const dir = join(temp, ".cache", "btc-trend-v3-warmup", revokedHash);
        mkdirSync(dir, { recursive: true });
        writeFileSync(join(dir, "plan.json"), JSON.stringify(plan), "utf8");
        const script = command === "acquire" ? "acquire-directional-signal-v3-warmup.ts" : "activate-directional-signal-v3.ts";
        const result = spawnSync(process.execPath, [resolve(root, "node_modules/tsx/dist/cli.mjs"), "--tsconfig", resolve(root, "scripts/tsconfig.json"), resolve(root, "scripts", script), "--approved-plan-sha256", revokedHash], {
          cwd: temp, encoding: "utf8", env: { ...process.env, DATABASE_URL: "" }, timeout: 60_000,
        });
        expect(result.status).not.toBe(0);
        expect(result.stderr).toContain("WARMUP_PLAN_REVOKED");
        expect(result.stderr).not.toContain("DATABASE_UNCONFIGURED");
      } finally {
        rmSync(temp, { recursive: true, force: true });
      }
    }, 90_000);
  });
});
