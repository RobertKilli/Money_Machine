import { describe, expect, it } from "vitest";
import {
  createFundingCarryAcquisitionProgress,
  FundingCarryHttpStatusError,
  recordFundingCarryInitialAttempt,
  recordFundingCarryRetryAttempt,
  runFundingCarryWithSingleRetry,
} from "@/domain/research/funding-carry-acquisition-progress";

const HASH = "a".repeat(64);

describe("funding-carry acquisition progress", () => {
  it("enforces the unique-request plus retry attempt cap", () => {
    let progress = createFundingCarryAcquisitionProgress(2, 1, HASH, HASH);
    progress = recordFundingCarryInitialAttempt(progress);
    progress = recordFundingCarryInitialAttempt(progress);
    expect(() => recordFundingCarryInitialAttempt(progress)).toThrow(/REQUEST_CAP_REACHED/);
    progress = recordFundingCarryRetryAttempt(progress);
    expect(progress.totalNetworkAttempts).toBe(3);
    expect(progress.retryAttemptsUsed).toBe(1);
    expect(() => recordFundingCarryRetryAttempt(progress)).toThrow(/RETRY_ALLOWANCE_EXHAUSTED/);
  });

  it("retries only retryable errors and respects the global retry gate", async () => {
    let calls = 0;
    let backoffs = 0;
    const result = await runFundingCarryWithSingleRetry(async () => {
      calls += 1;
      if (calls === 1) throw new FundingCarryHttpStatusError(503);
      return "cached";
    }, {
      backoffMs: 1,
      retryableStatusCodes: [429, 500, 501, 502, 503, 504],
      canRetry: () => true,
      sleep: async () => { backoffs += 1; },
      onFailure: () => undefined,
    });
    expect(result).toEqual({ status: "SUCCEEDED", value: "cached", attempts: 2 });
    expect(calls).toBe(2);
    expect(backoffs).toBe(1);

    const denied = await runFundingCarryWithSingleRetry(async () => {
      throw new FundingCarryHttpStatusError(429);
    }, {
      backoffMs: 0,
      retryableStatusCodes: [429],
      canRetry: () => false,
      sleep: async () => undefined,
      onFailure: () => undefined,
    });
    expect(denied.status).toBe("STOPPED_RETRY_PENDING");
    if (denied.status === "STOPPED_RETRY_PENDING") expect(denied.attempts).toBe(1);
  });
});
