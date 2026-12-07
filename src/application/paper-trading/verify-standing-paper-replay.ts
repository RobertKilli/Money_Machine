import { createHash } from "node:crypto";
import { paperProfitSettlementsFromDisposals, runDeterministicBacktest, type BacktestResult, type BacktestRunConfig, type DeterministicBacktestState, type StandingPaperReplayEvidence } from "@/application/backtest/run-deterministic-backtest";
import { paperProfitAllocationPolicy } from "@/domain/risk/standing-paper-policy";
import { projectPaperProfitAllocation } from "@/domain/financial/paper-profit-allocation";
import type { FixturePriceObservation } from "@/domain/strategy/fixture-assets";

export type StandingPaperReplayVerification =
  | { readonly status: "MATCH"; readonly outputHash: string }
  | { readonly status: "MISMATCH"; readonly reason: "INPUT_HASH_MISMATCH" | "CHECKPOINT_HASH_MISMATCH" | "OUTPUT_HASH_MISMATCH" | "INVALID_REPLAY_MATERIAL" | "REPLAY_FAILED" };

function normalize(value: unknown): unknown {
  if (typeof value === "bigint") return { $type: "bigint", value: value.toString() };
  if (value instanceof Date) return { $type: "date", value: value.toISOString() };
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value)
    .sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => [key, normalize(item)]));
  return value;
}

export function standingPaperReplayHash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(normalize(value))).digest("hex");
}

function validPrices(value: unknown): value is readonly FixturePriceObservation[] {
  return Array.isArray(value) && value.length <= 5_000 && value.every(item => {
    const row = item as Partial<FixturePriceObservation> | null;
    return !!row && typeof row.recordId === "string" && row.recordId.length > 0 &&
      typeof row.assetId === "string" && row.assetId.length > 0 &&
      row.datasetVersion === "mm-fixture-market-data/v1" &&
      row.observedAt instanceof Date && Number.isFinite(row.observedAt.getTime()) &&
      row.availableAt instanceof Date && Number.isFinite(row.availableAt.getTime()) &&
      row.ingestedAt instanceof Date && Number.isFinite(row.ingestedAt.getTime()) &&
      !!row.price && row.price.currencyCode === "NOK" && typeof row.price.priceAtoms === "bigint" &&
      Number.isInteger(row.price.priceScale) && row.price.priceScale >= 0;
  });
}

function validEvidence(value: unknown): value is StandingPaperReplayEvidence {
  if (!value || typeof value !== "object") return false;
  const evidence = value as Partial<StandingPaperReplayEvidence>;
  return evidence.version === "standing-paper-replay/v1" &&
    typeof evidence.inputHash === "string" && /^[0-9a-f]{64}$/.test(evidence.inputHash) &&
    typeof evidence.outputHash === "string" && /^[0-9a-f]{64}$/.test(evidence.outputHash) &&
    typeof evidence.startingStateHash === "string" && /^[0-9a-f]{64}$/.test(evidence.startingStateHash) &&
    (evidence.previousRunId === null || typeof evidence.previousRunId === "string") &&
    !!evidence.inputConfig && typeof evidence.inputConfig === "object" && validPrices(evidence.prices);
}

export function verifyStandingPaperRunReplay(input: {
  readonly savedRun: BacktestResult & { readonly replayEvidence?: unknown };
  readonly evidence: unknown;
  readonly persistedInputHash: string;
  readonly startingState: DeterministicBacktestState;
  readonly ownerId: string;
}): StandingPaperReplayVerification {
  if (!validEvidence(input.evidence)) return { status: "MISMATCH", reason: "INVALID_REPLAY_MATERIAL" };
  const evidence = input.evidence;
  const policy = input.savedRun.config.standingPaperPolicy;
  if (!policy || evidence.inputHash !== input.persistedInputHash ||
    standingPaperReplayHash({ policy, config: evidence.inputConfig, prices: evidence.prices }) !== evidence.inputHash) {
    return { status: "MISMATCH", reason: "INPUT_HASH_MISMATCH" };
  }
  if (standingPaperReplayHash(input.startingState) !== evidence.startingStateHash) {
    return { status: "MISMATCH", reason: "CHECKPOINT_HASH_MISMATCH" };
  }
  try {
    const replayedProfit = policy.reserveProtectionConfiguration
      ? projectPaperProfitAllocation({
        policy: paperProfitAllocationPolicy(policy, input.ownerId),
        settlements: paperProfitSettlementsFromDisposals(input.startingState.disposals ?? [], paperProfitAllocationPolicy(policy, input.ownerId)),
      })
      : undefined;
    const replayed = runDeterministicBacktest({
      ...evidence.inputConfig,
      financialAccountId: policy.financialAccountId,
      standingPaperPolicy: policy,
    }, evidence.prices, input.startingState, replayedProfit);
    const savedOutput = { ...input.savedRun };
    delete savedOutput.replayEvidence;
    const outputHash = standingPaperReplayHash(replayed);
    if (outputHash !== evidence.outputHash || standingPaperReplayHash(savedOutput) !== evidence.outputHash) {
      return { status: "MISMATCH", reason: "OUTPUT_HASH_MISMATCH" };
    }
    return { status: "MATCH", outputHash };
  } catch {
    return { status: "MISMATCH", reason: "REPLAY_FAILED" };
  }
}

export function initialStandingPaperReplayState(): DeterministicBacktestState {
  return {
    ledger: [], acquisitions: [], netContributionsMinor: 0n,
    adjustedEquityHighWaterMinor: 0n, committedCapitalMinor: 0n, lastProcessedAt: null,
  };
}

export type StandingPaperReplayInputConfig = Omit<BacktestRunConfig, "standingPaperPolicy">;
