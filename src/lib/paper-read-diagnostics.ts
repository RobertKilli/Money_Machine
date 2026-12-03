import "server-only";

const connectionErrorCodes = new Set([
  "CONNECT_TIMEOUT",
  "CONNECTION_CLOSED",
  "CONNECTION_DESTROYED",
  "CONNECTION_ENDED",
  "ECONNREFUSED",
  "ECONNRESET",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "ERR_INVALID_URL",
  "ERR_TLS_CERT_ALTNAME_INVALID",
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  "SELF_SIGNED_CERT_IN_CHAIN",
  "CERT_HAS_EXPIRED",
]);

export function logPaperReadFailure(
  route: "paper-status" | "paper-policies",
  stage: "repository_init" | "read",
  error: unknown,
): void {
  const code = typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  const safeCode = typeof code === "string" && (/^[0-9A-Z]{5}$/.test(code) || connectionErrorCodes.has(code))
    ? code
    : "UNKNOWN";
  console.error("PAPER_READ_DIAGNOSTIC", { route, stage, code: safeCode });
}
