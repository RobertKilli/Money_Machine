export const KRAKEN_PROBE_APPROVAL_VERSION = "kraken-btc-history-probe-approval/v1" as const;
export const KRAKEN_PROBE_APPROVAL_ID = "kraken-btc-event-study-history-probe-2026-12-16" as const;
export const KRAKEN_PROBE_SCOPE = "PUBLIC_KRAKEN_FUTURES_BTC_PERP_MARK_AND_FUNDING_PROBE_ONLY" as const;
export const KRAKEN_PROBE_MAX_REQUESTS = 20;
export const KRAKEN_PROBE_PLANNED_REQUESTS = 9;
export const KRAKEN_PROBE_MIN_INTERVAL_MS = 1000;
export const KRAKEN_PROBE_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

export type KrakenMarkHistoryClassification = "AVAILABLE" | "EMPTY" | "UNEXPECTED";

export interface KrakenMarkHistorySummary {
  readonly anchor: string;
  readonly resolution: "1h" | "1m";
  readonly windowStart: string;
  readonly windowEnd: string;
  readonly classification: KrakenMarkHistoryClassification;
  readonly countReturned: number;
  readonly firstReturnedTimestamp: string | null;
  readonly lastReturnedTimestamp: string | null;
  readonly moreCandles: boolean | null;
}

export function classifyKrakenMarkHistory(
  anchor: string,
  resolution: "1h" | "1m",
  fromSeconds: number,
  toSeconds: number,
  candleTimesMs: readonly number[],
  moreCandles: boolean | null,
): KrakenMarkHistorySummary {
  if (!Number.isSafeInteger(fromSeconds) || !Number.isSafeInteger(toSeconds) || toSeconds <= fromSeconds ||
      !candleTimesMs.every(time => Number.isSafeInteger(time))) throw new Error("MARK_HISTORY_WINDOW_INVALID");
  const times = [...candleTimesMs].sort((a, b) => a - b);
  const startMs = fromSeconds * 1000;
  const endMs = toSeconds * 1000;
  const classification: KrakenMarkHistoryClassification = times.length === 0 ? "EMPTY" :
    times.every(time => time >= startMs && time < endMs) ? "AVAILABLE" : "UNEXPECTED";
  return Object.freeze({
    anchor, resolution,
    windowStart: new Date(startMs).toISOString(), windowEnd: new Date(endMs).toISOString(),
    classification, countReturned: times.length,
    firstReturnedTimestamp: times.length ? new Date(times[0]!).toISOString() : null,
    lastReturnedTimestamp: times.length ? new Date(times[times.length - 1]!).toISOString() : null,
    moreCandles,
  });
}

export interface KrakenProbeApproval {
  readonly contractVersion: typeof KRAKEN_PROBE_APPROVAL_VERSION;
  readonly approvalId: typeof KRAKEN_PROBE_APPROVAL_ID;
  readonly status: "APPROVED_ONE_TIME";
  readonly owner: "Robert";
  readonly approvedAt: "2026-12-16";
  readonly scope: typeof KRAKEN_PROBE_SCOPE;
  readonly symbol: "PF_XBTUSD";
  readonly host: "futures.kraken.com";
  readonly method: "GET";
  readonly maxRequests: 20;
  readonly minimumIntervalMs: 1000;
  readonly maxResponseBytes: 2097152;
  readonly userAgent: string;
  readonly allowedPathPrefixes: readonly string[];
  readonly probeOnly: true;
  readonly rawSeriesPersistence: "FORBIDDEN";
  readonly bulkAcquisition: "BLOCKED";
  readonly commercialUse: "NOT_APPROVED";
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

export function parseKrakenProbeApproval(value: unknown): KrakenProbeApproval | null {
  try {
    if (!isRecord(value)) return null;
    const expectedKeys = [
      "contractVersion", "approvalId", "status", "owner", "approvedAt", "scope", "symbol", "host", "method",
      "maxRequests", "minimumIntervalMs", "maxResponseBytes", "userAgent", "allowedPathPrefixes", "probeOnly",
      "rawSeriesPersistence", "bulkAcquisition", "commercialUse",
    ];
    if (Reflect.ownKeys(value).length !== expectedKeys.length || expectedKeys.some(key => !Object.hasOwn(value, key))) return null;
    if (value.contractVersion !== KRAKEN_PROBE_APPROVAL_VERSION || value.approvalId !== KRAKEN_PROBE_APPROVAL_ID ||
        value.status !== "APPROVED_ONE_TIME" || value.owner !== "Robert" || value.approvedAt !== "2026-12-16" ||
        value.scope !== KRAKEN_PROBE_SCOPE || value.symbol !== "PF_XBTUSD" || value.host !== "futures.kraken.com" ||
        value.method !== "GET" || value.maxRequests !== KRAKEN_PROBE_MAX_REQUESTS ||
        value.minimumIntervalMs !== KRAKEN_PROBE_MIN_INTERVAL_MS || value.maxResponseBytes !== KRAKEN_PROBE_MAX_RESPONSE_BYTES ||
        typeof value.userAgent !== "string" || value.userAgent.length < 10 || value.userAgent.length > 200 ||
        value.probeOnly !== true || value.rawSeriesPersistence !== "FORBIDDEN" || value.bulkAcquisition !== "BLOCKED" ||
        value.commercialUse !== "NOT_APPROVED" || !Array.isArray(value.allowedPathPrefixes) ||
        value.allowedPathPrefixes.length !== 3 || !value.allowedPathPrefixes.every(item => typeof item === "string")) return null;
    const paths = value.allowedPathPrefixes as string[];
    if (new Set(paths).size !== 3 ||
        !paths.includes("/api/charts/v1/mark/PF_XBTUSD/1h") ||
        !paths.includes("/api/charts/v1/mark/PF_XBTUSD/1m") ||
        !paths.includes("/derivatives/api/v3/historical-funding-rates")) return null;
    return Object.freeze({
      contractVersion: KRAKEN_PROBE_APPROVAL_VERSION,
      approvalId: KRAKEN_PROBE_APPROVAL_ID,
      status: "APPROVED_ONE_TIME",
      owner: "Robert",
      approvedAt: "2026-12-16",
      scope: KRAKEN_PROBE_SCOPE,
      symbol: "PF_XBTUSD",
      host: "futures.kraken.com",
      method: "GET",
      maxRequests: 20,
      minimumIntervalMs: 1000,
      maxResponseBytes: 2097152,
      userAgent: value.userAgent,
      allowedPathPrefixes: Object.freeze([...paths]),
      probeOnly: true,
      rawSeriesPersistence: "FORBIDDEN",
      bulkAcquisition: "BLOCKED",
      commercialUse: "NOT_APPROVED",
    });
  } catch {
    return null;
  }
}
