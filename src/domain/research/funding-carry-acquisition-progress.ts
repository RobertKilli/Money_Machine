export const FUNDING_CARRY_ACQUISITION_PROGRESS_VERSION = "kraken-funding-carry-acquisition-progress/v1" as const;

export interface FundingCarryAcquisitionProgress {
  readonly contractVersion: typeof FUNDING_CARRY_ACQUISITION_PROGRESS_VERSION;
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

export function createFundingCarryAcquisitionProgress(
  plannedUniqueRequestCount: number,
  retryAllowance: number,
  planFileSha256: string,
  requestPlanSha256: string,
): FundingCarryAcquisitionProgress {
  if (!Number.isSafeInteger(plannedUniqueRequestCount) || plannedUniqueRequestCount < 1 || !Number.isSafeInteger(retryAllowance) || retryAllowance < 0 ||
      !/^[0-9a-f]{64}$/.test(planFileSha256) || !/^[0-9a-f]{64}$/.test(requestPlanSha256)) throw new Error("FUNDING_CARRY_PROGRESS_PARAMS_INVALID");
  return Object.freeze({
    contractVersion: FUNDING_CARRY_ACQUISITION_PROGRESS_VERSION,
    plannedUniqueRequestCount,
    initialUniqueRequestsStarted: 0,
    successfulUniqueResponses: 0,
    failedAttemptCount: 0,
    retryAllowance,
    retryAttemptsUsed: 0,
    totalNetworkAttempts: 0,
    lastRequestStartedAt: null,
    pendingRetryUrl: null,
    retryAfter: null,
    lastStopReason: null,
    planFileSha256,
    requestPlanSha256,
  });
}

export function recordFundingCarryInitialAttempt(progress: FundingCarryAcquisitionProgress): FundingCarryAcquisitionProgress {
  if (progress.initialUniqueRequestsStarted >= progress.plannedUniqueRequestCount || progress.totalNetworkAttempts >= progress.plannedUniqueRequestCount + progress.retryAllowance) {
    throw new Error("FUNDING_CARRY_REQUEST_CAP_REACHED");
  }
  return Object.freeze({ ...progress, initialUniqueRequestsStarted: progress.initialUniqueRequestsStarted + 1, totalNetworkAttempts: progress.totalNetworkAttempts + 1 });
}

export function recordFundingCarryRetryAttempt(progress: FundingCarryAcquisitionProgress): FundingCarryAcquisitionProgress {
  if (progress.retryAttemptsUsed >= progress.retryAllowance || progress.totalNetworkAttempts >= progress.plannedUniqueRequestCount + progress.retryAllowance) {
    throw new Error("FUNDING_CARRY_RETRY_ALLOWANCE_EXHAUSTED");
  }
  return Object.freeze({ ...progress, retryAttemptsUsed: progress.retryAttemptsUsed + 1, totalNetworkAttempts: progress.totalNetworkAttempts + 1 });
}

export class FundingCarryHttpStatusError extends Error {
  readonly statusCode: number;
  constructor(statusCode: number) {
    super(`HTTP_STATUS_${statusCode}`);
    this.name = "FundingCarryHttpStatusError";
    this.statusCode = statusCode;
  }
}

export interface FundingCarryAcquisitionFailure {
  readonly kind: "HTTP_STATUS" | "NETWORK_ERROR" | "UNEXPECTED_ERROR";
  readonly retryable: boolean;
  readonly statusCode?: number;
  readonly message: string;
}

export type FundingCarryRetryResult<T> =
  | Readonly<{ status: "SUCCEEDED"; value: T; attempts: number }>
  | Readonly<{ status: "STOPPED_RETRY_PENDING"; failure: FundingCarryAcquisitionFailure; attempts: number }>;

function classifyFailure(error: unknown, retryableStatusCodes: readonly number[]): FundingCarryAcquisitionFailure {
  if (error instanceof FundingCarryHttpStatusError) return Object.freeze({
    kind: "HTTP_STATUS",
    retryable: retryableStatusCodes.includes(error.statusCode),
    statusCode: error.statusCode,
    message: error.message,
  });
  const message = error instanceof Error ? error.message.slice(0, 240) : "unknown thrown value";
  const name = error instanceof Error ? error.name : "";
  const networkFailure = name === "TypeError" || name === "TimeoutError" || /ECONNRESET|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|ECONNREFUSED|EHOSTUNREACH|socket hang up|fetch failed|network request failed|aborted/i.test(message);
  return Object.freeze({ kind: networkFailure ? "NETWORK_ERROR" : "UNEXPECTED_ERROR", retryable: networkFailure, message });
}

export async function runFundingCarryWithSingleRetry<T>(
  operation: (attempt: 1 | 2) => Promise<T>,
  options: {
    readonly backoffMs: number;
    readonly retryableStatusCodes: readonly number[];
    readonly canRetry: (failure: FundingCarryAcquisitionFailure) => boolean;
    readonly sleep: (milliseconds: number) => Promise<void>;
    readonly onFailure: (failure: FundingCarryAcquisitionFailure, attempt: 1 | 2) => void | Promise<void>;
  },
): Promise<FundingCarryRetryResult<T>> {
  if (!Number.isSafeInteger(options.backoffMs) || options.backoffMs < 0) throw new Error("FUNDING_CARRY_RETRY_BACKOFF_INVALID");
  for (const attempt of [1, 2] as const) {
    try {
      return Object.freeze({ status: "SUCCEEDED", value: await operation(attempt), attempts: attempt });
    } catch (error) {
      const failure = classifyFailure(error, options.retryableStatusCodes);
      await options.onFailure(failure, attempt);
      if (attempt === 1 && failure.retryable && options.canRetry(failure)) {
        await options.sleep(options.backoffMs);
        continue;
      }
      return Object.freeze({ status: "STOPPED_RETRY_PENDING", failure, attempts: attempt });
    }
  }
  throw new Error("FUNDING_CARRY_RETRY_LOOP_UNREACHABLE");
}
