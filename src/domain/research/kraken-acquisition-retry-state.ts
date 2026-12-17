export const KRAKEN_ACQUISITION_PROGRESS_VERSION = "kraken-sec-8k-acquisition-progress/v2" as const;

export interface AcquisitionProgressV2 {
  readonly contractVersion: typeof KRAKEN_ACQUISITION_PROGRESS_VERSION;
  readonly plannedUniqueRequestCount: number;
  readonly initialUniqueRequestsStarted: number;
  readonly successfulUniqueResponses: number;
  readonly failedAttemptCount: number;
  readonly retryAllowance: number;
  readonly retryAttemptsUsed: number;
  readonly totalNetworkAttempts: number;
  readonly lastRequestStartedAt: number | null;
  readonly pendingRetryUrl: string | null;
  readonly retryAfter: number | null;
  readonly lastStopReason: string | null;
  readonly planFileSha256: string;
  readonly requestPlanSha256: string;
}

export function createAcquisitionProgress(plannedUniqueRequestCount: number, retryAllowance: number, planFileSha256: string, requestPlanSha256: string): AcquisitionProgressV2 {
  if (!Number.isSafeInteger(plannedUniqueRequestCount) || plannedUniqueRequestCount < 1 || !Number.isSafeInteger(retryAllowance) || retryAllowance < 0 ||
      !/^[0-9a-f]{64}$/.test(planFileSha256) || !/^[0-9a-f]{64}$/.test(requestPlanSha256)) throw new Error("ACQUISITION_PROGRESS_PARAMS_INVALID");
  return Object.freeze({
    contractVersion: KRAKEN_ACQUISITION_PROGRESS_VERSION,
    plannedUniqueRequestCount, initialUniqueRequestsStarted: 0, successfulUniqueResponses: 0,
    failedAttemptCount: 0, retryAllowance, retryAttemptsUsed: 0, totalNetworkAttempts: 0,
    lastRequestStartedAt: null, pendingRetryUrl: null, retryAfter: null, lastStopReason: null,
    planFileSha256, requestPlanSha256,
  });
}

export interface LegacyAcquisitionProgress {
  readonly networkRequestCount: number;
  readonly failures: number;
  readonly lastRequestStartedAt: number | null;
  readonly retryAfter: number | null;
}

export interface AcquisitionFailure {
  readonly kind: "HTTP_STATUS" | "NETWORK_ERROR" | "UNEXPECTED_ERROR";
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly message: string;
}

export class KrakenHttpStatusError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number) {
    super(`HTTP_STATUS_${statusCode}`);
    this.name = "KrakenHttpStatusError";
    this.statusCode = statusCode;
  }
}

function summarizeFailure(error: unknown, retryableStatusCodes: readonly number[]): AcquisitionFailure {
  if (error instanceof KrakenHttpStatusError) return Object.freeze({
    kind: "HTTP_STATUS", retryable: retryableStatusCodes.includes(error.statusCode),
    statusCode: error.statusCode, message: error.message,
  });
  const message = error instanceof Error ? error.message.slice(0, 240) : "unknown thrown value";
  const name = error instanceof Error ? error.name : "";
  const transportFailure = name === "TypeError" || name === "TimeoutError" || /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|socket hang up|fetch failed|network request failed|aborted/i.test(message);
  return Object.freeze({ kind: transportFailure ? "NETWORK_ERROR" : "UNEXPECTED_ERROR", retryable: transportFailure, message });
}

export type SingleRetryResult<T> =
  | Readonly<{ status: "SUCCEEDED"; value: T; attempts: number }>
  | Readonly<{ status: "STOPPED_RETRY_PENDING"; failure: AcquisitionFailure; attempts: number }>;

export async function runWithSingleRetry<T>(
  operation: (attempt: 1 | 2) => Promise<T>,
  options: {
    readonly backoffMs: number;
    readonly sleep: (milliseconds: number) => Promise<void>;
    readonly retryableStatusCodes?: readonly number[];
    readonly canRetry?: (failure: AcquisitionFailure) => boolean;
    readonly onFailure?: (failure: AcquisitionFailure, attempt: 1 | 2) => Promise<void> | void;
  },
): Promise<SingleRetryResult<T>> {
  if (!Number.isSafeInteger(options.backoffMs) || options.backoffMs < 0) throw new Error("RETRY_BACKOFF_INVALID");
  const statuses = options.retryableStatusCodes ?? [];
  for (const attempt of [1, 2] as const) {
    try {
      return Object.freeze({ status: "SUCCEEDED", value: await operation(attempt), attempts: attempt });
    } catch (error) {
      const failure = summarizeFailure(error, statuses);
      await options.onFailure?.(failure, attempt);
      if (attempt === 1 && failure.retryable && (options.canRetry?.(failure) ?? true)) {
        await options.sleep(options.backoffMs);
        continue;
      }
      return Object.freeze({ status: "STOPPED_RETRY_PENDING", failure, attempts: attempt });
    }
  }
  throw new Error("RETRY_LOOP_UNREACHABLE");
}

export function migrateLegacyAcquisitionProgress(
  legacy: LegacyAcquisitionProgress,
  plannedUrls: readonly string[],
  cachedUrls: ReadonlySet<string>,
  retryAllowance: number,
  migrationReason: string,
  planFileSha256 = "",
  requestPlanSha256 = "",
): AcquisitionProgressV2 {
  const started = legacy.networkRequestCount;
  if (!Number.isSafeInteger(started) || started < 0 || started > plannedUrls.length || !Number.isSafeInteger(legacy.failures) || legacy.failures < 0 ||
      !Number.isSafeInteger(retryAllowance) || retryAllowance < 0 || !migrationReason || new Set(plannedUrls).size !== plannedUrls.length) throw new Error("LEGACY_PROGRESS_INVALID");
  const cacheList = [...cachedUrls];
  if (cacheList.some(url => !plannedUrls.includes(url))) throw new Error("LEGACY_PROGRESS_CACHE_MISMATCH");
  const expectedCached = plannedUrls.slice(0, Math.min(started, cacheList.length));
  if (cacheList.length !== started && cacheList.length !== started - 1) throw new Error("LEGACY_PROGRESS_CACHE_MISMATCH");
  if (cacheList.length !== expectedCached.length || expectedCached.some((url, index) => !cachedUrls.has(url) || cacheList[index] !== url)) throw new Error("LEGACY_PROGRESS_CACHE_MISMATCH");
  const missing = cacheList.length < started ? plannedUrls[cacheList.length]! : null;
  if (missing && cacheList.length !== started - 1) throw new Error("LEGACY_PROGRESS_CACHE_MISMATCH");
  const failedAttemptCount = legacy.failures + (missing ? 1 : 0);
  const migrated: AcquisitionProgressV2 = {
    contractVersion: KRAKEN_ACQUISITION_PROGRESS_VERSION,
    plannedUniqueRequestCount: plannedUrls.length,
    initialUniqueRequestsStarted: started,
    successfulUniqueResponses: cacheList.length,
    failedAttemptCount,
    retryAllowance,
    retryAttemptsUsed: 0,
    totalNetworkAttempts: started,
    lastRequestStartedAt: legacy.lastRequestStartedAt,
    pendingRetryUrl: missing,
    retryAfter: legacy.retryAfter,
    lastStopReason: missing ? migrationReason : null,
    planFileSha256,
    requestPlanSha256,
  };
  return Object.freeze(migrated);
}

export function recordInitialAttempt(progress: AcquisitionProgressV2): AcquisitionProgressV2 {
  if (progress.initialUniqueRequestsStarted >= progress.plannedUniqueRequestCount || progress.totalNetworkAttempts >= progress.plannedUniqueRequestCount + progress.retryAllowance) throw new Error("ACQUISITION_REQUEST_CAP_REACHED");
  return Object.freeze({ ...progress, initialUniqueRequestsStarted: progress.initialUniqueRequestsStarted + 1, totalNetworkAttempts: progress.totalNetworkAttempts + 1 });
}

export function recordRetryAttempt(progress: AcquisitionProgressV2): AcquisitionProgressV2 {
  if (progress.retryAttemptsUsed >= progress.retryAllowance || progress.totalNetworkAttempts >= progress.plannedUniqueRequestCount + progress.retryAllowance) throw new Error("ACQUISITION_RETRY_ALLOWANCE_EXHAUSTED");
  return Object.freeze({ ...progress, retryAttemptsUsed: progress.retryAttemptsUsed + 1, totalNetworkAttempts: progress.totalNetworkAttempts + 1 });
}
