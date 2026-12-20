import { createHash } from "node:crypto";

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const WARMUP_DAYS = 121;
const RETRY_ALLOWANCE = 100;

export interface BtcTrendV3WarmupRequest {
  readonly url: string;
  readonly fromSeconds: number;
  readonly toSeconds: number;
  readonly count: 24;
}

export interface BtcTrendV3WarmupPlan {
  readonly contractVersion: "btc-trend-v3-warmup-plan/v1";
  readonly activationHourUtc: number;
  readonly activationDateUtc: number;
  readonly fromUtc: number;
  readonly toUtc: number;
  readonly warmupDays: 121;
  readonly plannedHourlyRows: number;
  readonly plannedRequestCount: number;
  readonly hardRequestCap: number;
  readonly retryAllowance: number;
  readonly totalAttemptCap: number;
  readonly requests: readonly BtcTrendV3WarmupRequest[];
  readonly requestPlanSha256: string;
}

export interface BtcTrendV3WarmupCandle {
  readonly openTime: number;
  readonly closeTime: number;
  readonly closePriceAtoms: bigint;
}

type PlanPayload = Omit<BtcTrendV3WarmupPlan, "requests" | "requestPlanSha256"> & {
  readonly requests: readonly BtcTrendV3WarmupRequest[];
};

function sha256(value: string): string { return createHash("sha256").update(value).digest("hex"); }

export function buildBtcTrendV3WarmupPlan(activationHourIsoUtc: string): BtcTrendV3WarmupPlan {
  const activationHourUtc = Date.parse(activationHourIsoUtc);
  if (!Number.isSafeInteger(activationHourUtc) || activationHourUtc % HOUR_MS !== 0 || new Date(activationHourUtc).toISOString() !== activationHourIsoUtc) {
    throw new Error("ACTIVATION_HOUR_INVALID");
  }
  const activationDateUtc = Math.floor(activationHourUtc / DAY_MS) * DAY_MS;
  const fromUtc = activationDateUtc - WARMUP_DAYS * DAY_MS;
  const toUtc = activationDateUtc;
  const requests: BtcTrendV3WarmupRequest[] = [];
  for (let from = fromUtc; from < toUtc; from += DAY_MS) {
    const to = from + DAY_MS;
    const fromSeconds = from / 1000;
    const toSeconds = to / 1000;
    requests.push(Object.freeze({
      fromSeconds,
      toSeconds,
      count: 24,
      url: `/api/charts/v1/mark/PF_XBTUSD/1h?from=${fromSeconds}&to=${toSeconds}&count=24`,
    }));
  }
  if (requests.length !== WARMUP_DAYS || new Set(requests.map((request) => request.url)).size !== WARMUP_DAYS) {
    throw new Error("WARMUP_REQUEST_SET_INVALID");
  }
  const payload: PlanPayload = {
    contractVersion: "btc-trend-v3-warmup-plan/v1",
    activationHourUtc, activationDateUtc, fromUtc, toUtc,
    warmupDays: WARMUP_DAYS, plannedHourlyRows: WARMUP_DAYS * 24,
    plannedRequestCount: WARMUP_DAYS, hardRequestCap: WARMUP_DAYS,
    retryAllowance: RETRY_ALLOWANCE, totalAttemptCap: WARMUP_DAYS + RETRY_ALLOWANCE,
    requests: Object.freeze(requests),
  };
  return Object.freeze({ ...payload, requestPlanSha256: sha256(JSON.stringify(payload)) });
}

/**
 * Plans that must never be acquired or activated again. History is kept: the plan files stay in the
 * gitignored cache and the revocation record lives in docs/evidence. Fail-closed in both owner-run commands.
 */
export const REVOKED_BTC_TREND_V3_WARMUP_PLANS: Readonly<Record<string, { readonly revokedOn: string; readonly reason: string }>> = Object.freeze({
  "83749fc5b42272d6aa9161db5b4442e6a9a08116209497063e643b464f2e3af9": Object.freeze({
    revokedOn: "2026-12-19",
    reason: "Activation hour 2026-12-18T10:00:00Z was missed; warm-up and activation were never run.",
  }),
  "0c66a2962738b79abb1d0800f378d2b1cbfe36611828cc17fb588a560f526dca": Object.freeze({
    revokedOn: "2026-12-19",
    reason: "Activation hour 2026-12-17T16:00:00Z is in the past; superseded, warm-up and activation were never run.",
  }),
  "b4bd20733a034c1521e1eb18b7fd61db88751499d7cb98c2773cd2f16ba5e1d0": Object.freeze({
    revokedOn: "2026-12-20",
    reason: "Manual plan for activation hour 2026-12-20T10:00:00Z; replaced by the owner-approved automatic activation (amendment 2). Never run.",
  }),
});

export function assertBtcTrendV3WarmupPlanApproved(plan: BtcTrendV3WarmupPlan, approvedPlanSha256: string): void {
  if (Object.hasOwn(REVOKED_BTC_TREND_V3_WARMUP_PLANS, approvedPlanSha256) || Object.hasOwn(REVOKED_BTC_TREND_V3_WARMUP_PLANS, plan.requestPlanSha256)) {
    throw new Error("WARMUP_PLAN_REVOKED");
  }
  if (!/^[0-9a-f]{64}$/.test(approvedPlanSha256) || approvedPlanSha256 !== plan.requestPlanSha256 ||
      plan.contractVersion !== "btc-trend-v3-warmup-plan/v1" || plan.plannedRequestCount !== 121 || plan.hardRequestCap !== 121 ||
      plan.retryAllowance !== 100 || plan.totalAttemptCap !== 221 || plan.plannedHourlyRows !== 2904 || plan.requests.length !== plan.hardRequestCap ||
      new Set(plan.requests.map((request) => request.url)).size !== plan.requests.length) {
    throw new Error("WARMUP_PLAN_APPROVAL_MISMATCH");
  }
}

/** Refuses warm-up persistence unless every planned hour is present exactly once. */
export function validateBtcTrendV3WarmupCoverage(plan: BtcTrendV3WarmupPlan, input: readonly BtcTrendV3WarmupCandle[]): number {
  if (input.length !== plan.plannedHourlyRows) throw new Error(`WARMUP_ROW_COUNT_INVALID:${input.length}`);
  const rows = [...input].sort((a, b) => a.openTime - b.openTime);
  for (let index = 0; index < rows.length; index += 1) {
    const expectedOpen = plan.fromUtc + index * HOUR_MS;
    const row = rows[index]!;
    if (row.openTime !== expectedOpen || row.closeTime !== expectedOpen + HOUR_MS || row.closePriceAtoms <= 0n) {
      throw new Error(`WARMUP_HOURLY_COVERAGE_INVALID:${expectedOpen}`);
    }
  }
  const firstSignalTime = plan.activationHourUtc === plan.activationDateUtc ? plan.activationHourUtc : plan.activationDateUtc + DAY_MS;
  const previousDay = firstSignalTime - DAY_MS;
  for (const lookbackDays of [20, 60, 120]) {
    const anchorDay = previousDay - lookbackDays * DAY_MS;
    if (anchorDay < plan.fromUtc || anchorDay + DAY_MS > plan.toUtc) throw new Error(`WARMUP_SIGNAL_ANCHOR_OUTSIDE_WINDOW:${lookbackDays}`);
  }
  return rows.length;
}
