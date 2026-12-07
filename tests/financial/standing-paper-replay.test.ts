import { describe, expect, it } from "vitest";
import { runDeterministicBacktest, type BacktestRunConfig, type StandingPaperReplayEvidence } from "@/application/backtest/run-deterministic-backtest";
import { initialStandingPaperReplayState, standingPaperReplayHash, verifyStandingPaperRunReplay } from "@/application/paper-trading/verify-standing-paper-replay";
import type { StandingPaperPolicy } from "@/domain/risk/standing-paper-policy";
import { FIXTURE_ASSETS, FIXTURE_DATASET_VERSION, type FixturePriceObservation } from "@/domain/strategy/fixture-assets";
import { price } from "@/domain/financial/price";

const policy: StandingPaperPolicy = {
  policyId: "replay-policy", identity: "replay-test", version: "standing-paper-policy/v1", mode: "PAPER_ONLY", status: "ACTIVE",
  financialAccountId: "replay-account", allowedInstrumentIds: FIXTURE_ASSETS.map(asset => asset.assetId), capitalBudgetMinor: 500_000n,
  maxOrderMinor: 100_000n, maxPositionMinor: 300_000n, maxGrossExposureMinor: 500_000n, maxLossMinor: 25_000n, maxPriceAgeMs: 86_400_000,
};
const inputConfig: Omit<BacktestRunConfig, "standingPaperPolicy"> = {
  startAt: "2026-10-08T10:00:00.000Z", endAt: "2026-10-08T10:00:00.000Z", baseCurrency: "NOK" as const,
  financialAccountId: policy.financialAccountId,
  contributionEvents: [{ eventId: "replay-deposit", availableAt: "2026-10-08T10:00:00.000Z", amountMinor: "200000", currency: "NOK" as const }],
  valuationTimestamps: [] as readonly string[], strategyVersion: "contribution-rebalancing/v1" as const,
  riskPolicyVersion: "m1-risk-policy/v1" as const, executionPolicyVersion: "m1-market-execution/v1" as const,
  portfolioValuationVersion: "portfolio-valuation/v1" as const, fifoCostBasisVersion: "fifo-cost-basis/v1" as const,
  assetRegistryVersion: "fixture-asset-registry/v1" as const, marketDatasetVersion: FIXTURE_DATASET_VERSION,
};
const prices: readonly FixturePriceObservation[] = FIXTURE_ASSETS.map((asset, index) => ({
  recordId: `replay-price-${index}`, assetId: asset.assetId, price: price("NOK", BigInt((index + 1) * 1_000), 2),
  observedAt: new Date("2026-10-08T09:00:00.000Z"), availableAt: new Date("2026-10-08T09:00:00.000Z"),
  ingestedAt: new Date("2026-10-08T09:00:00.000Z"), datasetVersion: FIXTURE_DATASET_VERSION,
}));
const startingState = initialStandingPaperReplayState();
const result = runDeterministicBacktest({ ...inputConfig, standingPaperPolicy: policy }, prices, startingState);
const evidence: StandingPaperReplayEvidence = {
  version: "standing-paper-replay/v1", inputHash: standingPaperReplayHash({ policy, config: inputConfig, prices }),
  outputHash: standingPaperReplayHash(result), startingStateHash: standingPaperReplayHash(startingState),
  previousRunId: null, inputConfig, prices,
};

describe("standing PAPER replay evidence", () => {
  it("recomputes the identical result from saved inputs and initial checkpoint", () => {
    expect(verifyStandingPaperRunReplay({ savedRun: { ...result, replayEvidence: evidence }, evidence,
      persistedInputHash: evidence.inputHash, startingState, ownerId: "owner-test" }))
      .toEqual({ status: "MATCH", outputHash: evidence.outputHash });
  });

  it("rejects changed inputs, checkpoints, and saved outputs", () => {
    const changedEvidence = { ...evidence, prices: prices.slice(1) };
    expect(verifyStandingPaperRunReplay({ savedRun: result, evidence: changedEvidence,
      persistedInputHash: evidence.inputHash, startingState, ownerId: "owner-test" }))
      .toMatchObject({ status: "MISMATCH", reason: "INPUT_HASH_MISMATCH" });

    expect(verifyStandingPaperRunReplay({ savedRun: result, evidence,
      persistedInputHash: evidence.inputHash, startingState: { ...startingState, netContributionsMinor: 1n }, ownerId: "owner-test" }))
      .toMatchObject({ status: "MISMATCH", reason: "CHECKPOINT_HASH_MISMATCH" });

    expect(verifyStandingPaperRunReplay({ savedRun: { ...result, integrityStatus: "INVALID" as "CONSISTENT" }, evidence,
      persistedInputHash: evidence.inputHash, startingState, ownerId: "owner-test" }))
      .toMatchObject({ status: "MISMATCH", reason: "OUTPUT_HASH_MISMATCH" });
  });

  it("rejects unsupported replay envelopes", () => {
    expect(verifyStandingPaperRunReplay({ savedRun: result, evidence: { ...evidence, version: "future" },
      persistedInputHash: evidence.inputHash, startingState, ownerId: "owner-test" }))
      .toMatchObject({ status: "MISMATCH", reason: "INVALID_REPLAY_MATERIAL" });
  });
});
