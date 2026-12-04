import type { BacktestResult, DeterministicBacktestState } from "@/application/backtest/run-deterministic-backtest";
import { paperProfitAllocationConfirmationHash, standingPaperActivationConfirmationHash, type StandingPaperPolicy } from "@/domain/risk/standing-paper-policy";

const maxBigInt = (left: bigint, right: bigint) => left > right ? left : right;

export type StandingPaperStatus = "NO_POLICY" | "NO_ROUNDS" | "AVAILABLE" | "INCOMPLETE" | "INVALID";
export type StandingPaperWorkerInstanceStatus = "RUNNING" | "WAITING_PAUSED" | "WAITING_INTERVAL" | "ENDED" | "STALE";

export interface StandingPaperWorkerInstanceStatusRecord {
  readonly workerId: string;
  readonly processInstanceId: string;
  readonly status: StandingPaperWorkerInstanceStatus;
  readonly lastHeartbeatAt: string;
}

export interface StandingPaperStatusDecision {
  readonly orderId: string;
  readonly decisionId: string;
  readonly action?: "BUY" | "SELL" | "HOLD";
  readonly outcome: "SIMULATED_FILLED" | "REJECTED" | "HOLD";
  readonly reasonCode: string;
  readonly disposition: "APPROVE" | "REJECT" | "HOLD";
  readonly recordedAt: string;
}

export interface StandingPaperStatusFill {
  readonly fillId: string;
  readonly orderId: string;
  readonly instrumentId: string;
  readonly quantityAtoms: string;
  readonly quantityScale: number;
  readonly grossMinor: string;
  readonly feeMinor: string;
  readonly currency: "NOK";
  readonly simulatedAt: string;
  readonly executionPolicyVersion: string;
  readonly side?: "BUY" | "SELL";
  readonly realizedPnlMinor?: string;
}

export interface StandingPaperRunHistoryPoint {
  readonly id: string;
  readonly completedAt: string;
  readonly asOf: string;
  readonly status: "COMPLETE" | "INCOMPLETE";
  readonly navMinor: string | null;
  readonly cashMinor: string;
  readonly exposureMinor: string | null;
  readonly openCostBasisMinor: string | null;
  readonly realizedPnlMinor: string | null;
  readonly unrealizedPnlMinor: string | null;
}

export interface StandingPaperPolicyStatusCard {
  readonly status: Exclude<StandingPaperStatus, "NO_POLICY">;
  readonly policyId: string;
  readonly identity: string | null;
  readonly version: string | null;
  readonly policyStatus: "DRAFT" | "ACTIVE" | "PAUSED" | "STOPPED" | "UNKNOWN";
  readonly activationConfirmationHash: string | null;
  readonly profitTermsConfirmationHash: string | null;
  readonly profitSummary: null | { readonly status: "AVAILABLE" | "UNAVAILABLE"; readonly mode: "RECORD_ONLY" | "RESERVE_PROTECTED"; readonly netRealizedPnlMinor: string | null; readonly reinvestmentMinor: string | null; readonly reserveMinor: string | null; readonly recoveredLossMinor: string | null; readonly lossRecoveryMinor: string | null; readonly ledgerCashMinor: string | null; readonly cashCoverageMinor: string | null; readonly reserveShortfallMinor: string | null };
  readonly cycleConfiguration: null | {
    readonly contractVersion: string;
    readonly fifoCostBasisVersion: string;
    readonly exitPolicy: { readonly version: string; readonly stopLossBps: string; readonly takeProfitBps: string; readonly maxHoldingMs: number };
  };
  readonly profitAllocationConfiguration: null | {
    readonly version: string;
    readonly recordingMode: "RECORD_ONLY";
    readonly enabled: boolean;
    readonly reinvestmentBps: string;
    readonly reserveProtection: null | { readonly version: string; readonly mode: "PAPER_ONLY"; readonly enabled: true };
  };
  readonly mode: "PAPER_ONLY" | "UNKNOWN";
  readonly workerStatus: StandingPaperWorkerInstanceStatus | "UNKNOWN";
  readonly workerInstances: readonly StandingPaperWorkerInstanceStatusRecord[];
  readonly workerInstanceCount: number;
  readonly workerInstancesTruncated: boolean;
  readonly allowedInstrumentIds: readonly string[];
  readonly riskLimits: {
    readonly capitalBudgetMinor: string | null;
    readonly maxOrderMinor: string | null;
    readonly maxPositionMinor: string | null;
    readonly maxGrossExposureMinor: string | null;
    readonly maxLossMinor: string | null;
    readonly maxPriceAgeMs: number | null;
  };
  readonly lastRound: null | { readonly id: string; readonly completedAt: string; readonly asOf: string };
  readonly netContributionsMinor: string | null;
  readonly committedCapitalMinor: string | null;
  readonly capitalBudgetUsedMinor: string | null;
  readonly remainingCapitalBudgetMinor: string | null;
  readonly cumulativeTurnoverMinor: string | null;
  readonly realizedPnlMinor: string | null;
  readonly portfolioValueMinor: string | null;
  readonly portfolioValueAsOf: string | null;
  readonly currentLossMinor: string | null;
  readonly remainingLossMarginMinor: string | null;
  readonly analytics: null | {
    readonly cashMinor: string;
    readonly feesMinor: string;
    readonly realizedPnlMinor: string;
    readonly exposureMinor: string | null;
    readonly openCostBasisMinor: string | null;
    readonly unrealizedPnlMinor: string | null;
  };
  readonly runHistory: readonly StandingPaperRunHistoryPoint[];
  readonly runHistoryAvailable: boolean;
  readonly decisions: readonly StandingPaperStatusDecision[];
  readonly fills: readonly StandingPaperStatusFill[];
  readonly issueCode: "PAPER_MATERIAL_INVALID" | "PAPER_VALUATION_INCOMPLETE" | null;
}

export interface StandingPaperStatusReadModel {
  readonly status: StandingPaperStatus;
  readonly classification: "PAPER_ONLY_SYNTHETIC_SIMULATION";
  readonly workerStatus: "UNKNOWN";
  readonly policies: readonly StandingPaperPolicyStatusCard[];
}

export function projectStandingPaperStatusCard(input: {
  readonly policy: StandingPaperPolicy;
  readonly state: DeterministicBacktestState;
  readonly run: null | { readonly id: string; readonly createdAt: string; readonly result: BacktestResult; readonly valuation: { readonly navMinor: string | null; readonly asOf: string; readonly complete: boolean } };
  readonly decisions?: readonly StandingPaperStatusDecision[];
  readonly fills?: readonly StandingPaperStatusFill[];
  readonly workers?: readonly StandingPaperWorkerInstanceStatusRecord[];
  readonly runHistory?: readonly StandingPaperRunHistoryPoint[];
  readonly runHistoryAvailable?: boolean;
  readonly workerSummary?: { readonly status: StandingPaperWorkerInstanceStatus | "UNKNOWN"; readonly count: number; readonly truncated: boolean };
  readonly ownerId?: string;
  readonly profitProjection?: import("@/domain/financial/paper-profit-allocation").PaperProfitAllocationProjection | null;
}): StandingPaperPolicyStatusCard {
  const { policy, state, run } = input;
  const decisions = input.decisions ?? (run?.result.paperCycleDecisions?.map(item => ({
    orderId: item.orderId, decisionId: item.decisionId, action: item.action,
    outcome: item.evidence.disposition === "EXECUTED" ? "SIMULATED_FILLED" as const : item.evidence.disposition === "REJECTED" ? "REJECTED" as const : "HOLD" as const,
    reasonCode: item.reasonCode, disposition: item.evidence.disposition === "EXECUTED" ? "APPROVE" as const : item.evidence.disposition === "REJECTED" ? "REJECT" as const : "HOLD" as const,
    recordedAt: item.evidence.priceAvailableAt,
  })) ?? run?.result.paperPolicyDecisions.map(item => {
    const strategyDecision = run.result.decisions.find(decision => decision.decisionId === item.decisionId);
    return { orderId: item.orderId, decisionId: item.decisionId, outcome: item.outcome, reasonCode: item.evidence.reasonCode, disposition: item.evidence.disposition, recordedAt: strategyDecision?.decisionTimestamp.toISOString() ?? run.createdAt };
  }) ?? []);
  const fills = input.fills ?? (run?.result.executions.flatMap<StandingPaperStatusFill>(fill => {
    const acquisition = run.result.persistentState.acquisitions.find(item => item.fillId === fill.fillId);
    if (acquisition) return [{ fillId: fill.fillId, orderId: fill.proposalId, instrumentId: acquisition.assetId, quantityAtoms: fill.quantity.atomicUnits.toString(), quantityScale: fill.quantity.quantityScale, grossMinor: fill.grossNotional.minorUnits.toString(), feeMinor: fill.fee.minorUnits.toString(), currency: "NOK" as const, simulatedAt: fill.executionTimestamp.toISOString(), executionPolicyVersion: fill.executionPolicyVersion, side: "BUY" as const }];
    const disposal = run.result.persistentState.disposals?.find(item => item.fillId === fill.fillId);
    if (!disposal) return [];
    return [{ fillId: fill.fillId, orderId: fill.proposalId, instrumentId: disposal.assetId, quantityAtoms: disposal.quantityAtoms.toString(), quantityScale: disposal.quantityScale, grossMinor: disposal.grossMinor.toString(), feeMinor: disposal.feeMinor.toString(), currency: "NOK" as const, simulatedAt: disposal.executedAt.toISOString(), executionPolicyVersion: disposal.executionPolicyVersion, side: "SELL" as const, realizedPnlMinor: disposal.realizedPnlMinor.toString() }];
  }) ?? []);
  const workers = input.workers ?? [];
  const workerStatus = input.workerSummary?.status ?? (workers.length === 0 ? "UNKNOWN"
    : workers.some(worker => worker.status === "RUNNING") ? "RUNNING"
      : workers.some(worker => worker.status === "WAITING_PAUSED") ? "WAITING_PAUSED"
        : workers.some(worker => worker.status === "WAITING_INTERVAL") ? "WAITING_INTERVAL"
          : workers.some(worker => worker.status === "STALE") ? "STALE" : "ENDED");
  const workerInstanceCount = input.workerSummary?.count ?? workers.length;
  const workerInstancesTruncated = input.workerSummary?.truncated ?? false;
  const ending = run?.result.endingState;
  const sameCutoff = ending && ending.asOf === run?.valuation.asOf &&
    (!state.lastProcessedAt || state.lastProcessedAt <= new Date(ending.asOf));
  const analytics = sameCutoff ? {
    cashMinor: ending.cash,
    feesMinor: [...state.acquisitions, ...(state.disposals ?? [])].reduce((sum, fill) => sum + fill.feeMinor, 0n).toString(),
    // A reconciled v1 checkpoint contains only buys.
    realizedPnlMinor: (state.realizedPnlMinor ?? 0n).toString(),
    exposureMinor: run.valuation.complete ? ending.investedMarketValue : null,
    openCostBasisMinor: ending.totalOpenCostBasis,
    unrealizedPnlMinor: run.valuation.complete ? ending.unrealizedPnl : null,
  } : null;
  const nav = sameCutoff && run.valuation.complete ? run.valuation.navMinor : null;
  const loss = nav === null ? null : maxBigInt(0n, state.adjustedEquityHighWaterMinor - (BigInt(nav) - state.netContributionsMinor));
  const capitalBudgetUsed = state.disposals === undefined ? state.committedCapitalMinor : state.netContributionsMinor;
  const remainingBudget = maxBigInt(0n, policy.capitalBudgetMinor - capitalBudgetUsed);
  const remainingLoss = loss === null ? null : maxBigInt(0n, policy.maxLossMinor - loss);
  const status = !run ? "NO_ROUNDS" : nav !== null ? "AVAILABLE" : "INCOMPLETE";
  return {
    status, policyId: policy.policyId, identity: policy.identity, version: policy.version,
    policyStatus: policy.status, mode: policy.mode, workerStatus, workerInstances: [...workers], workerInstanceCount, workerInstancesTruncated,
    activationConfirmationHash: policy.status === "DRAFT" ? standingPaperActivationConfirmationHash(policy) : null,
    profitTermsConfirmationHash: policy.status === "DRAFT" && policy.profitAllocationConfiguration && input.ownerId ? paperProfitAllocationConfirmationHash(policy, input.ownerId) : null,
    profitSummary: policy.profitAllocationConfiguration ? (() => {
      const projection = input.profitProjection;
      const cash = analytics?.cashMinor ?? null;
      const recoveredLoss = projection ? (() => {
        let remainingBeforeSale = 0n;
        let recovered = 0n;
        for (const allocation of projection.allocations) {
          const netRealized = allocation.netRealizedPnlMinor;
          if (netRealized > 0n && remainingBeforeSale > 0n) {
            recovered += netRealized < remainingBeforeSale ? netRealized : remainingBeforeSale;
            if (recovered > 10n ** 38n - 1n) return null;
          }
          remainingBeforeSale = allocation.lossCarryForwardMinor;
        }
        return recovered;
      })() : null;
      const available = projection !== null && projection !== undefined && cash !== null && recoveredLoss !== null;
      const reserve = projection?.protectedReserveMinor ?? null;
      const coverage = cash === null || reserve === null ? null : BigInt(cash) < reserve ? BigInt(cash) : reserve;
      const shortfall = cash === null || reserve === null || BigInt(cash) >= reserve ? 0n : reserve - BigInt(cash);
      return { status: available ? "AVAILABLE" as const : "UNAVAILABLE" as const,
        mode: policy.reserveProtectionConfiguration ? "RESERVE_PROTECTED" as const : "RECORD_ONLY" as const,
        netRealizedPnlMinor: available ? projection.cumulativeRealizedPnlMinor.toString() : null,
        reinvestmentMinor: available ? projection.totalReinvestmentAllocatedMinor.toString() : null,
        reserveMinor: available ? reserve?.toString() ?? null : null,
        recoveredLossMinor: available ? recoveredLoss.toString() : null,
        lossRecoveryMinor: available ? projection.lossCarryForwardMinor.toString() : null,
        ledgerCashMinor: available && policy.reserveProtectionConfiguration ? cash : null,
        cashCoverageMinor: available ? coverage?.toString() ?? null : null,
        reserveShortfallMinor: available ? shortfall.toString() : null };
    })() : null,
    profitAllocationConfiguration: policy.profitAllocationConfiguration ? {
      version: policy.profitAllocationConfiguration.version,
      recordingMode: policy.profitAllocationConfiguration.recordingMode,
      enabled: policy.profitAllocationConfiguration.enabled,
      reinvestmentBps: policy.profitAllocationConfiguration.reinvestmentBps.toString(),
      reserveProtection: policy.reserveProtectionConfiguration ?? null,
    } : null,
    cycleConfiguration: policy.cycleConfiguration ? {
      contractVersion: policy.cycleConfiguration.contractVersion,
      fifoCostBasisVersion: policy.cycleConfiguration.fifoCostBasisVersion,
      exitPolicy: {
        version: policy.cycleConfiguration.exitPolicy.version,
        stopLossBps: policy.cycleConfiguration.exitPolicy.stopLossBps.toString(),
        takeProfitBps: policy.cycleConfiguration.exitPolicy.takeProfitBps.toString(),
        maxHoldingMs: policy.cycleConfiguration.exitPolicy.maxHoldingMs,
      },
    } : null,
    allowedInstrumentIds: [...policy.allowedInstrumentIds].sort(),
    riskLimits: {
      capitalBudgetMinor: policy.capitalBudgetMinor.toString(), maxOrderMinor: policy.maxOrderMinor.toString(),
      maxPositionMinor: policy.maxPositionMinor.toString(), maxGrossExposureMinor: policy.maxGrossExposureMinor.toString(),
      maxLossMinor: policy.maxLossMinor.toString(), maxPriceAgeMs: policy.maxPriceAgeMs,
    },
    lastRound: run ? { id: run.id, completedAt: run.createdAt, asOf: run.valuation.asOf } : null,
    netContributionsMinor: state.netContributionsMinor.toString(), committedCapitalMinor: state.committedCapitalMinor.toString(),
    capitalBudgetUsedMinor: capitalBudgetUsed.toString(), remainingCapitalBudgetMinor: remainingBudget.toString(),
    cumulativeTurnoverMinor: state.cumulativeTurnoverMinor?.toString() ?? null, realizedPnlMinor: state.realizedPnlMinor?.toString() ?? null,
    portfolioValueMinor: nav,
    portfolioValueAsOf: run?.valuation.asOf ?? null, currentLossMinor: loss?.toString() ?? null,
    remainingLossMarginMinor: remainingLoss?.toString() ?? null, analytics,
    runHistory: [...(input.runHistory ?? [])], runHistoryAvailable: input.runHistoryAvailable ?? false,
    decisions, fills,
    issueCode: status === "INCOMPLETE" ? "PAPER_VALUATION_INCOMPLETE" : null,
  };
}

/** Shared server projection for repository responses and positive UI fixtures. */
export function projectStandingPaperStatusReadModel(policies: readonly StandingPaperPolicyStatusCard[]): StandingPaperStatusReadModel {
  const status: StandingPaperStatus = policies.length === 0 ? "NO_POLICY"
    : policies.some(policy => policy.status === "AVAILABLE") ? "AVAILABLE"
      : policies.some(policy => policy.status === "INCOMPLETE") ? "INCOMPLETE"
        : policies.some(policy => policy.status === "INVALID") ? "INVALID" : "NO_ROUNDS";
  return { status, classification: "PAPER_ONLY_SYNTHETIC_SIMULATION", workerStatus: "UNKNOWN", policies: [...policies] };
}
