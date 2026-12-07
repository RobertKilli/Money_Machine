import type { BacktestResult, PaperCycleDecision } from "@/application/backtest/run-deterministic-backtest";
import type { StandingPaperStatusDecision, StandingPaperStatusFill } from "./standing-paper-status";
import type { DisposalEvidence } from "@/domain/portfolio/portfolio-projection";
import type { ProposedOrder } from "@/domain/strategy/fixture-assets";
import type { StandingPaperReplayVerification } from "./verify-standing-paper-replay";

export interface StandingPaperLedgerSettlement {
  readonly id: string;
  readonly type: string;
  readonly occurredAt: string;
  readonly entries: readonly {
    readonly id: string; readonly code: string; readonly direction: string;
    readonly amountAtoms: string; readonly commodity: string; readonly recordedAt: string;
  }[];
}

export type StandingPaperReconciliationFinding =
  | "FILL_MISSING" | "FILL_UNEXPECTED" | "FILL_ORDER_MISMATCH" | "FILL_INSTRUMENT_MISMATCH"
  | "SETTLEMENT_MISSING" | "SETTLEMENT_UNEXPECTED" | "SETTLEMENT_TYPE_MISMATCH"
  | "LEDGER_ENTRIES_MISSING" | "LEDGER_AMOUNT_INVALID" | "LEDGER_UNBALANCED" | "CASH_MOVEMENT_MISMATCH";

function reconcile(input: {
  decision: StandingPaperStatusDecision; instrumentId: string | null;
  fill: StandingPaperStatusFill | null; settlement: StandingPaperLedgerSettlement | null;
  cashChangeMinor: string | null;
}) {
  const findings: StandingPaperReconciliationFinding[] = [];
  const filled = input.decision.outcome === "SIMULATED_FILLED";
  if (filled && !input.fill) findings.push("FILL_MISSING");
  if (!filled && input.fill) findings.push("FILL_UNEXPECTED");
  if (input.fill && input.fill.fillId !== input.decision.orderId) findings.push("FILL_ORDER_MISMATCH");
  if (input.fill && input.instrumentId && input.fill.instrumentId !== input.instrumentId) findings.push("FILL_INSTRUMENT_MISMATCH");
  if (filled && !input.settlement) findings.push("SETTLEMENT_MISSING");
  if (!filled && input.settlement) findings.push("SETTLEMENT_UNEXPECTED");

  if (input.settlement) {
    const expectedType = input.fill?.side === "SELL" ? "SIMULATED_SELL_SETTLEMENT" : "SIMULATED_BUY_SETTLEMENT";
    if (input.settlement.type !== expectedType) findings.push("SETTLEMENT_TYPE_MISMATCH");
    if (!input.settlement.entries.length) findings.push("LEDGER_ENTRIES_MISSING");
    const balances = new Map<string, bigint>();
    let validAmounts = true;
    let cashMovement = 0n;
    let hasCash = false;
    for (const entry of input.settlement.entries) {
      if ((entry.direction !== "DEBIT" && entry.direction !== "CREDIT") || !/^[1-9]\d*$/.test(entry.amountAtoms)) {
        validAmounts = false;
        continue;
      }
      const atoms = BigInt(entry.amountAtoms);
      balances.set(entry.commodity, (balances.get(entry.commodity) ?? 0n) + (entry.direction === "DEBIT" ? atoms : -atoms));
      if (entry.code === "CASH" && entry.commodity === "NOK") {
        hasCash = true;
        cashMovement += entry.direction === "DEBIT" ? atoms : -atoms;
      }
    }
    if (!validAmounts) findings.push("LEDGER_AMOUNT_INVALID");
    else if ([...balances.values()].some(balance => balance !== 0n)) findings.push("LEDGER_UNBALANCED");
    if (input.cashChangeMinor !== null && (!hasCash || !/^-?\d+$/.test(input.cashChangeMinor) || cashMovement.toString() !== input.cashChangeMinor)) {
      findings.push("CASH_MOVEMENT_MISMATCH");
    }
  }
  return {
    status: findings.length === 0 ? "CONSISTENT" as const :
      findings.some(finding => finding.endsWith("MISMATCH") || finding === "LEDGER_UNBALANCED" || finding === "LEDGER_AMOUNT_INVALID")
        ? "MISMATCH" as const : "INCOMPLETE" as const,
    findings,
  };
}

type SavedPolicyDecision = BacktestResult["paperPolicyDecisions"][number];
type SavedRun = Partial<Pick<BacktestResult, "config" | "decisions">>;

export function projectStandingPaperDecisionDetail(input: {
  policyId: string; accountId: string; decision: StandingPaperStatusDecision;
  policyDecision?: SavedPolicyDecision; cycleDecision?: PaperCycleDecision;
  run?: SavedRun; runInputHash?: string | null; replayVerification?: StandingPaperReplayVerification | { readonly status: "UNAVAILABLE" };
  roundRecordedAt: string;
  fill: StandingPaperStatusFill | null; cashChangeMinor: string | null;
  execution?: Pick<BacktestResult["executions"][number], "executionPrice" | "feePolicyVersion" | "spreadSlippagePolicyVersion" | "roundingPolicyVersion">;
  disposal?: DisposalEvidence; settlement: StandingPaperLedgerSettlement | null;
}) {
  const { policyId, accountId, decision, policyDecision, cycleDecision, run, fill, execution, disposal } = input;
  const policyEvidence = policyDecision?.evidence;
  const cycleEvidence = cycleDecision?.evidence;
  const config = run?.config?.financialAccountId === accountId ? run.config : undefined;
  const savedPolicy = config?.standingPaperPolicy;
  const limits = savedPolicy?.policyId === policyId && savedPolicy.financialAccountId === accountId ? savedPolicy : undefined;
  const savedDecisions: BacktestResult["decisions"] = Array.isArray(run?.decisions) ? run.decisions : [];
  const strategy = policyDecision ? savedDecisions.find(item =>
    item?.decisionId === policyDecision.decisionId && item.financialAccountId === accountId &&
    Array.isArray(item.proposedOrders) && item.proposedOrders.some((order: ProposedOrder) => order?.proposalId === decision.orderId && order.financialAccountId === accountId),
  ) : undefined;
  const order = strategy?.proposedOrders.find(item => item.proposalId === decision.orderId);
  const decisionTimestamp = strategy?.decisionTimestamp;
  const lots = disposal?.lotConsumptions;
  const instrumentId = cycleEvidence?.assetId ?? order?.assetId ?? fill?.instrumentId ?? null;
  return {
    policyId, decision, roundRecordedAt: input.roundRecordedAt,
    runInputHash: typeof input.runInputHash === "string" && /^[0-9a-f]{64}$/.test(input.runInputHash) ? input.runInputHash : null,
    replayVerification: input.replayVerification ?? { status: "UNAVAILABLE" as const },
    instrumentId,
    decisionAt: cycleEvidence?.decisionAt ?? (decisionTimestamp instanceof Date && Number.isFinite(decisionTimestamp.getTime()) ? decisionTimestamp.toISOString() : null),
    price: {
      recordId: cycleEvidence?.priceRecordId ?? policyEvidence?.priceRecordId ?? null,
      availableAt: cycleEvidence?.priceAvailableAt ?? policyEvidence?.priceAvailableAt ?? null,
      atoms: cycleEvidence?.priceAtoms ?? policyEvidence?.referencePriceAtoms ?? null,
      scale: cycleEvidence?.priceScale ?? policyEvidence?.referencePriceScale ?? null,
      datasetVersion: policyEvidence?.datasetVersion ?? config?.marketDatasetVersion ?? null,
    },
    versions: {
      strategy: cycleEvidence?.strategyVersion ?? policyEvidence?.strategyVersion ?? null,
      standingPolicy: cycleEvidence?.policyVersion ?? policyEvidence?.policyVersion ?? null,
      risk: config?.riskPolicyVersion ?? null,
      execution: fill?.executionPolicyVersion ?? policyEvidence?.executionPolicyVersions?.execution ?? null,
      fee: execution?.feePolicyVersion ?? policyEvidence?.executionPolicyVersions?.fee ?? null,
      spread: execution?.spreadSlippagePolicyVersion ?? policyEvidence?.executionPolicyVersions?.spreadSlippage ?? null,
      rounding: execution?.roundingPolicyVersion ?? policyEvidence?.executionPolicyVersions?.rounding ?? null,
      cycle: config?.paperCycleContractVersion ?? null,
      exit: cycleEvidence?.exitPolicyVersion ?? null,
      fifo: config?.fifoCostBasisVersion ?? null,
    },
    risk: {
      inputHash: policyEvidence?.inputHash ?? cycleEvidence?.inputHash ?? null,
      riskCodes: Array.isArray(policyDecision?.riskCodes) ? policyDecision.riskCodes.filter(code => typeof code === "string") : null,
      reservedMinor: policyEvidence?.reservedOpenOrdersMinor ?? null,
      resultingExposureMinor: policyEvidence?.resultingExposureMinor ?? null,
      currentLossMinor: policyEvidence?.currentLossMinor ?? null,
      projectedLossMinor: policyEvidence?.projectedLossMinor ?? null,
      maxLossMinor: policyEvidence?.maxLossMinor ?? limits?.maxLossMinor?.toString() ?? null,
      maxOrderMinor: limits?.maxOrderMinor?.toString() ?? null,
      maxPositionMinor: limits?.maxPositionMinor?.toString() ?? null,
      maxExposureMinor: limits?.maxGrossExposureMinor?.toString() ?? null,
      capitalBudgetMinor: limits?.capitalBudgetMinor?.toString() ?? null,
      maxPriceAgeMs: limits?.maxPriceAgeMs ?? null,
      stopLossBps: limits?.cycleConfiguration?.exitPolicy.stopLossBps?.toString() ?? null,
      takeProfitBps: limits?.cycleConfiguration?.exitPolicy.takeProfitBps?.toString() ?? null,
      maxHoldingMs: limits?.cycleConfiguration?.exitPolicy.maxHoldingMs ?? null,
      triggerReason: cycleEvidence?.triggerReason ?? null,
    },
    fill: fill ? { ...fill, cashChangeMinor: input.cashChangeMinor,
      executionPriceAtoms: execution?.executionPrice?.priceAtoms?.toString() ?? null,
      executionPriceScale: execution?.executionPrice?.priceScale ?? null,
    } : null,
    settlement: input.settlement,
    reconciliation: reconcile({ decision, instrumentId, fill, settlement: input.settlement, cashChangeMinor: input.cashChangeMinor }),
    fifo: Array.isArray(lots) && lots.every(lot => lot && typeof lot.fillId === "string" &&
      typeof lot.quantityAtoms === "bigint" && typeof lot.costBasisMinor === "bigint")
      ? lots.map(lot => ({ fillId: lot.fillId, quantityAtoms: lot.quantityAtoms.toString(), costBasisMinor: lot.costBasisMinor.toString() })) : null,
  };
}

export type StandingPaperDecisionDetail = ReturnType<typeof projectStandingPaperDecisionDetail>;
