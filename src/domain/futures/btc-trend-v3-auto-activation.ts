// directional-signal/v3 amendment 2: the hourly shadow tick performs warm-up and activation itself once the
// owner has merged an OWNER_APPROVED approval file. Pure rules only; nothing here touches a network or a database.

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

export const V3_ACTIVATION_APPROVAL_CONTRACT = "v3-activation-approval/v1" as const;
/** Wall-clock limit for one automatic warm-up attempt, measured from the start of the attempt. */
export const V3_AUTO_WARMUP_DEADLINE_MS = 200_000;

/** The rules the approval file must repeat exactly. Any difference makes the file invalid. */
export const V3_ACTIVATION_REQUIRED_RULES = Object.freeze({
  instrument: "PF_XBTUSD",
  candleInterval: "1h",
  warmupCompleteUtcDays: 121,
  requestCap: 121,
  retryAllowance: 100,
  maxRequestsPerSecond: 1,
  source: "https://futures.kraken.com/api/charts/v1/mark/PF_XBTUSD/1h",
});

export type V3ActivationApprovalState =
  | { readonly status: "OWNER_APPROVED"; readonly approvalDate: string }
  | { readonly status: "NOT_APPROVED" }
  | { readonly status: "INVALID"; readonly code: string };

const SHA256 = /^[0-9a-f]{64}$/;
const APPROVAL_KEYS = ["amendmentSha256", "approvalDate", "contractVersion", "rules", "status"];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Validates the approval file. Only a well-formed `OWNER_APPROVED` file bound to the current amendment hash
 * and carrying exactly the fixed rules yields OWNER_APPROVED; every other input fails closed.
 */
export function parseV3ActivationApproval(raw: unknown, actualAmendmentSha256: string): V3ActivationApprovalState {
  if (!isRecord(raw)) return { status: "INVALID", code: "APPROVAL_NOT_AN_OBJECT" };
  if (JSON.stringify(Object.keys(raw).sort()) !== JSON.stringify(APPROVAL_KEYS)) return { status: "INVALID", code: "APPROVAL_KEYS_UNEXPECTED" };
  if (raw.contractVersion !== V3_ACTIVATION_APPROVAL_CONTRACT) return { status: "INVALID", code: "APPROVAL_CONTRACT_UNKNOWN" };
  if (!isRecord(raw.rules) || JSON.stringify(Object.entries(raw.rules).sort(([a], [b]) => a.localeCompare(b))) !==
      JSON.stringify(Object.entries(V3_ACTIVATION_REQUIRED_RULES).sort(([a], [b]) => a.localeCompare(b)))) {
    return { status: "INVALID", code: "APPROVAL_RULES_MISMATCH" };
  }
  if (typeof raw.amendmentSha256 !== "string" || !SHA256.test(raw.amendmentSha256) || !SHA256.test(actualAmendmentSha256) ||
      raw.amendmentSha256 !== actualAmendmentSha256) return { status: "INVALID", code: "APPROVAL_AMENDMENT_HASH_MISMATCH" };
  if (raw.status === "PENDING_OWNER_APPROVAL") return raw.approvalDate === null ? { status: "NOT_APPROVED" } : { status: "INVALID", code: "APPROVAL_PENDING_HAS_DATE" };
  if (raw.status !== "OWNER_APPROVED") return { status: "INVALID", code: "APPROVAL_STATUS_UNKNOWN" };
  const date = raw.approvalDate;
  if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date) || new Date(`${date}T00:00:00.000Z`).toISOString().slice(0, 10) !== date) {
    return { status: "INVALID", code: "APPROVAL_DATE_INVALID" };
  }
  return { status: "OWNER_APPROVED", approvalDate: date };
}

/** Start of the UTC clock hour containing `nowMs`. */
export function utcHourStart(nowMs: number): number { return Math.floor(nowMs / HOUR_MS) * HOUR_MS; }

/**
 * The first UTC hour boundary strictly after `nowMs` (amendment 1: next UTC hour boundary). Returns null when that
 * boundary is 00:00Z: the final warm-up day would not be complete yet, so the tick waits for a later hour.
 */
export function chooseV3ActivationHour(nowMs: number): number | null {
  if (!Number.isSafeInteger(nowMs)) throw new Error("ACTIVATION_CLOCK_INVALID");
  const boundary = utcHourStart(nowMs) + HOUR_MS;
  return boundary % DAY_MS === 0 ? null : boundary;
}
