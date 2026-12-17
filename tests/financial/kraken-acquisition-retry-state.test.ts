import { describe, expect, it } from "vitest";
import { createAcquisitionProgress, KrakenHttpStatusError, migrateLegacyAcquisitionProgress, recordInitialAttempt, recordRetryAttempt, runWithSingleRetry, type AcquisitionProgressV2 } from "@/domain/research/kraken-acquisition-retry-state";

describe("Kraken acquisition retry and progress state", () => {
  it("retries a fetch-level reset once, then returns a resumable stop without throwing", async () => {
    let attempts = 0;
    const delays: number[] = [];
    const result = await runWithSingleRetry(async () => {
      attempts++;
      if (attempts === 1) throw new TypeError("fetch failed: read ECONNRESET");
      return "cached-response";
    }, { backoffMs: 30_000, sleep: async ms => { delays.push(ms); } });

    expect(result).toEqual({ status: "SUCCEEDED", value: "cached-response", attempts: 2 });
    expect(attempts).toBe(2);
    expect(delays).toEqual([30_000]);
  });

  it("uses the same one-retry path for retryable HTTP status responses", async () => {
    let attempts = 0;
    const result = await runWithSingleRetry(async () => {
      attempts++;
      if (attempts === 1) throw new KrakenHttpStatusError(503);
      return "ok";
    }, { backoffMs: 30_000, retryableStatusCodes: [429, 500, 501, 502, 503, 504], sleep: async () => undefined });
    expect(result).toEqual({ status: "SUCCEEDED", value: "ok", attempts: 2 });
  });

  it("returns a clean resumable stop after both network attempts fail", async () => {
    let attempts = 0;
    const result = await runWithSingleRetry(async () => {
      attempts++;
      throw new TypeError("fetch failed: read ECONNRESET");
    }, { backoffMs: 30_000, sleep: async () => undefined });

    expect(result).toMatchObject({ status: "STOPPED_RETRY_PENDING", attempts: 2, failure: { kind: "NETWORK_ERROR" } });
    expect(attempts).toBe(2);
  });

  it("does not start a retry when the shared retry allowance is exhausted", async () => {
    let attempts = 0;
    const result = await runWithSingleRetry(async () => {
      attempts++;
      throw new TypeError("fetch failed: read ECONNRESET");
    }, { backoffMs: 30_000, sleep: async () => undefined, canRetry: () => false });
    expect(result).toMatchObject({ status: "STOPPED_RETRY_PENDING", attempts: 1 });
    expect(attempts).toBe(1);
  });

  it("migrates the existing 88-attempt, 87-success prefix without losing its retry target", () => {
    const planned = Array.from({ length: 3890 }, (_, index) => `url-${index + 1}`);
    const legacy = { networkRequestCount: 88, failures: 0, lastRequestStartedAt: 1234, retryAfter: null };
    const migrated = migrateLegacyAcquisitionProgress(legacy, planned, new Set(planned.slice(0, 87)), 100, "NETWORK_READ_ERROR_ECONNRESET");

    expect(migrated).toMatchObject({
      contractVersion: "kraken-sec-8k-acquisition-progress/v2",
      plannedUniqueRequestCount: 3890,
      initialUniqueRequestsStarted: 88,
      successfulUniqueResponses: 87,
      failedAttemptCount: 1,
      retryAllowance: 100,
      retryAttemptsUsed: 0,
      totalNetworkAttempts: 88,
      pendingRetryUrl: "url-88",
      lastRequestStartedAt: 1234,
      lastStopReason: "NETWORK_READ_ERROR_ECONNRESET",
    } satisfies Partial<AcquisitionProgressV2>);
  });

  it("rejects cache layouts that cannot be reconciled to sequential legacy progress", () => {
    const planned = ["url-1", "url-2", "url-3"];
    expect(() => migrateLegacyAcquisitionProgress(
      { networkRequestCount: 2, failures: 0, lastRequestStartedAt: 10, retryAfter: null }, planned,
      new Set(["url-1", "url-3"]), 2, "NETWORK_READ_ERROR_ECONNRESET",
    )).toThrow("LEGACY_PROGRESS_CACHE_MISMATCH");
  });

  it("caps unique URLs at plan size and permits only the separate retry allowance", () => {
    const hash = "a".repeat(64);
    let state = createAcquisitionProgress(3890, 100, hash, hash);
    for (let index = 0; index < 3890; index++) state = recordInitialAttempt(state);
    expect(state).toMatchObject({ initialUniqueRequestsStarted: 3890, totalNetworkAttempts: 3890 });
    expect(() => recordInitialAttempt(state)).toThrow("ACQUISITION_REQUEST_CAP_REACHED");
    for (let index = 0; index < 100; index++) state = recordRetryAttempt(state);
    expect(state).toMatchObject({ retryAttemptsUsed: 100, totalNetworkAttempts: 3990 });
    expect(() => recordRetryAttempt(state)).toThrow("ACQUISITION_RETRY_ALLOWANCE_EXHAUSTED");
  });
});
