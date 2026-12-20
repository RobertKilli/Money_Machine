import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { V3_ACTIVATION_REQUIRED_RULES, chooseV3ActivationHour, parseV3ActivationApproval } from "@/domain/futures/btc-trend-v3-auto-activation";
import { REVOKED_BTC_TREND_V3_WARMUP_PLANS } from "@/domain/futures/btc-trend-v3-warmup-plan";
import { createKrakenPerpSource } from "@/infrastructure/futures/kraken-perp-transport";

const root = process.cwd();
const read = (path: string) => readFileSync(resolve(root, path), "utf8").replace(/\r\n/g, "\n");
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const AMENDMENT = "docs/superpowers/specs/2026-12-20-directional-signal-v3-amendment-2.md";
const amendmentHash = sha(read(AMENDMENT));
const approved = { contractVersion: "v3-activation-approval/v1", status: "OWNER_APPROVED", approvalDate: "2026-12-21", amendmentSha256: amendmentHash, rules: { ...V3_ACTIVATION_REQUIRED_RULES } };

describe("v3 activation approval file", () => {
  it("is committed as PENDING_OWNER_APPROVAL, bound to amendment 2, and means no approval", () => {
    const file = JSON.parse(read("config/futures/v3-activation-approval.json")) as Record<string, unknown>;
    expect(file.status).toBe("PENDING_OWNER_APPROVAL");
    expect(file.approvalDate).toBeNull();
    expect(parseV3ActivationApproval(file, amendmentHash)).toEqual({ status: "NOT_APPROVED" });
  });

  it("records the amendment hash in its companion file", () => {
    expect(read("docs/superpowers/specs/2026-12-20-directional-signal-v3-amendment-2.sha256")).toContain(amendmentHash);
  });

  it("accepts only a well-formed OWNER_APPROVED file bound to the current amendment hash and the exact rules", () => {
    expect(parseV3ActivationApproval(approved, amendmentHash)).toEqual({ status: "OWNER_APPROVED", approvalDate: "2026-12-21" });
    const invalid = (change: Record<string, unknown>, code: string) =>
      expect(parseV3ActivationApproval({ ...approved, ...change }, amendmentHash)).toEqual({ status: "INVALID", code });
    invalid({ amendmentSha256: "0".repeat(64) }, "APPROVAL_AMENDMENT_HASH_MISMATCH");
    invalid({ rules: { ...V3_ACTIVATION_REQUIRED_RULES, retryAllowance: 1000 } }, "APPROVAL_RULES_MISMATCH");
    invalid({ rules: { ...V3_ACTIVATION_REQUIRED_RULES, extra: true } }, "APPROVAL_RULES_MISMATCH");
    invalid({ approvalDate: null }, "APPROVAL_DATE_INVALID");
    invalid({ approvalDate: "2026-02-30" }, "APPROVAL_DATE_INVALID");
    invalid({ status: "APPROVED" }, "APPROVAL_STATUS_UNKNOWN");
    invalid({ contractVersion: "v9" }, "APPROVAL_CONTRACT_UNKNOWN");
    expect(parseV3ActivationApproval({ ...approved, surprise: 1 }, amendmentHash)).toMatchObject({ status: "INVALID" });
    expect(parseV3ActivationApproval({ ...approved, status: "PENDING_OWNER_APPROVAL" }, amendmentHash)).toEqual({ status: "INVALID", code: "APPROVAL_PENDING_HAS_DATE" });
    for (const junk of [null, "OWNER_APPROVED", [], 7]) expect(parseV3ActivationApproval(junk, amendmentHash)).toMatchObject({ status: "INVALID" });
  });

  it("is invalidated when the amendment text changes", () => {
    expect(parseV3ActivationApproval(approved, sha(`${read(AMENDMENT)} `))).toEqual({ status: "INVALID", code: "APPROVAL_AMENDMENT_HASH_MISMATCH" });
  });
});

describe("v3 activation hour", () => {
  it("is the first UTC hour boundary strictly after the tick", () => {
    expect(chooseV3ActivationHour(Date.UTC(2026, 11, 20, 9, 7))).toBe(Date.UTC(2026, 11, 20, 10));
    expect(chooseV3ActivationHour(Date.UTC(2026, 11, 20, 9, 0))).toBe(Date.UTC(2026, 11, 20, 10));
    expect(chooseV3ActivationHour(Date.UTC(2026, 11, 20, 0, 1))).toBe(Date.UTC(2026, 11, 20, 1));
  });
  it("waits when that boundary is UTC midnight", () => {
    expect(chooseV3ActivationHour(Date.UTC(2026, 11, 20, 23, 59))).toBeNull();
    expect(chooseV3ActivationHour(Date.UTC(2026, 11, 20, 23, 0))).toBeNull();
  });
});

describe("revoked v3 warm-up plans", () => {
  it("keeps all three manual plans revoked", () => {
    expect(Object.keys(REVOKED_BTC_TREND_V3_WARMUP_PLANS).sort()).toEqual([
      "0c66a2962738b79abb1d0800f378d2b1cbfe36611828cc17fb588a560f526dca",
      "83749fc5b42272d6aa9161db5b4442e6a9a08116209497063e643b464f2e3af9",
      "b4bd20733a034c1521e1eb18b7fd61db88751499d7cb98c2773cd2f16ba5e1d0",
    ]);
  });
});

describe("planned warm-up request path", () => {
  it("only fetches the exact fixed BTC mark-day path", async () => {
    const source = createKrakenPerpSource({ requester: async () => { throw new Error("must not be called"); } });
    for (const bad of ["/api/charts/v1/mark/PF_ETHUSD/1h?from=1&to=2&count=24", "/api/charts/v1/mark/PF_XBTUSD/1h?from=1&to=2&count=25",
      "/other?from=1&to=2&count=24", "/api/charts/v1/mark/PF_XBTUSD/1h?from=1&to=2&count=24&x=1"]) {
      await expect(source.fetchPlannedBtcMarkDay!(bad)).rejects.toThrow("PLANNED_PATH_INVALID");
    }
  });
});

describe("v3 activation SQL and workflow guards", () => {
  const repo = read("src/infrastructure/postgres/perp-market-repository.ts");
  it("activates only from a locked DISABLED phase and writes the warm-up rows, phase and event together", () => {
    const method = repo.slice(repo.indexOf("async activateDirectionalSignalV3"), repo.indexOf("async loadDirectionalSignalV3WarmupBars"));
    expect(method).toContain("for update");
    expect(method).toContain("V3_PHASE_NOT_DISABLED");
    expect(method).toContain("where singleton = true and status = 'DISABLED' and activation_time is null");
    expect(method).toContain("perp_shadow_v3_warmup_bars");
    expect(method).toContain("'ACTIVATED'");
    expect(method).not.toMatch(/perp_shadow_v[12]_/);
  });
  it("leaves the workflow schedule and its trigger gates untouched", () => {
    const workflow = read(".github/workflows/futures-shadow-schedule.yml");
    expect(workflow).toContain('cron: "7 * * * *"');
    expect(workflow).toContain("vars.MM_FUTURES_SHADOW_ENABLED == 'true' && vars.MM_FUTURES_SHADOW_APPROVED == 'true'");
  });
});
