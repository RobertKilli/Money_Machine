import { renderToStaticMarkup } from "react-dom/server";
import { projectStandingPaperDecisionDetail } from "@/application/paper-trading/standing-paper-decision-detail";
import { StandingPaperDecisionDetailView } from "@/components/standing-paper-decision-detail";
import { describe, expect, it, vi } from "vitest";
import { runDeterministicBacktest } from "@/application/backtest/run-deterministic-backtest";
import { projectStandingPaperStatusCard, projectStandingPaperStatusReadModel } from "@/application/paper-trading/standing-paper-status";
import type { StandingPaperPolicy } from "@/domain/risk/standing-paper-policy";
import { PAPER_CYCLE_CONTRACT_VERSION, PAPER_CYCLE_FIFO_COST_BASIS_VERSION, STANDING_PAPER_EXIT_POLICY_VERSION } from "@/domain/risk/standing-paper-exit-policy";
import { price } from "@/domain/financial/price";
import { projectPaperProfitAllocation } from "@/domain/financial/paper-profit-allocation";
import { paperProfitAllocationConfirmationHash, paperProfitAllocationPolicy } from "@/domain/risk/standing-paper-policy";
import { FIXTURE_ASSETS, FIXTURE_DATASET_VERSION } from "@/domain/strategy/fixture-assets";
import { CycleConfigurationView, ProfitAllocationTermsView, isStandingPaperActivationConfirmed, loadStandingPaperStatus, parseStandingPaperStatus, standingPaperActivationRequestBody, StandingPaperStatusPanelView, type PaperStatusPanelState } from "@/components/standing-paper-status-panel";
import { CycleField, PaperAccountEmptyState, STANDING_PAPER_STOP_LOSS_PATTERN, STANDING_PAPER_TAKE_PROFIT_PATTERN, StandingPaperPolicySetupPanel } from "@/components/standing-paper-policy-setup-panel";

const testPolicy: StandingPaperPolicy = {
  policyId: "paper-policy-test", identity: "synthetic-test-account", version: "standing-paper-policy/v1", mode: "PAPER_ONLY", status: "ACTIVE",
  financialAccountId: "paper-account-test", allowedInstrumentIds: FIXTURE_ASSETS.map(asset => asset.assetId), capitalBudgetMinor: 500_000n,
  maxOrderMinor: 100_000n, maxPositionMinor: 300_000n, maxGrossExposureMinor: 500_000n, maxLossMinor: 25_000n, maxPriceAgeMs: 86_400_000,
};
const testAt = "2026-10-08T10:00:00.000Z";
const testResult = runDeterministicBacktest({
  startAt: testAt, endAt: testAt, baseCurrency: "NOK", financialAccountId: testPolicy.financialAccountId,
  contributionEvents: [{ eventId: "ui-fixture-deposit", availableAt: testAt, amountMinor: "200000", currency: "NOK" }], valuationTimestamps: [],
  strategyVersion: "contribution-rebalancing/v1", riskPolicyVersion: "m1-risk-policy/v1", executionPolicyVersion: "m1-market-execution/v1",
  portfolioValuationVersion: "portfolio-valuation/v1", fifoCostBasisVersion: "fifo-cost-basis/v1", assetRegistryVersion: "fixture-asset-registry/v1",
  marketDatasetVersion: FIXTURE_DATASET_VERSION, standingPaperPolicy: testPolicy,
}, FIXTURE_ASSETS.map((asset, index) => ({ recordId: `ui-price-${index}`, assetId: asset.assetId, price: price("NOK", BigInt((index + 1) * 1000), 2), observedAt: new Date("2026-10-08T09:00:00.000Z"), availableAt: new Date("2026-10-08T09:00:00.000Z"), ingestedAt: new Date("2026-10-08T09:00:00.000Z"), datasetVersion: FIXTURE_DATASET_VERSION })));
const projectedCard = projectStandingPaperStatusCard({
  policy: testPolicy, state: testResult.persistentState,
  run: { id: "run-1", createdAt: "2026-10-08T10:00:01.000Z", result: testResult, valuation: { navMinor: testResult.endingState.nav, asOf: testResult.endingState.asOf, complete: testResult.endingState.valuationStatus === "COMPLETE" } },
  decisions: [
    ...testResult.paperPolicyDecisions.map(item => ({ orderId: item.orderId, decisionId: item.decisionId, outcome: item.outcome, reasonCode: item.evidence.reasonCode, disposition: item.evidence.disposition, recordedAt: testAt })),
    { orderId: "order-rejected", decisionId: "decision-rejected", outcome: "REJECTED" as const, reasonCode: "PRICE_STALE", disposition: "REJECT" as const, recordedAt: testAt },
  ],
});
const model = projectStandingPaperStatusReadModel([projectedCard]);
const incompleteCard = projectStandingPaperStatusCard({
  policy: testPolicy, state: testResult.persistentState,
  run: { id: "incomplete-run", createdAt: "2026-10-08T10:00:02.000Z", result: testResult, valuation: { navMinor: null, asOf: testResult.endingState.asOf, complete: false } },
  decisions: [], fills: [],
});
const secondPolicyCard = projectStandingPaperStatusCard({
  policy: { ...testPolicy, policyId: "paper-policy-available", identity: "synthetic-available-account", financialAccountId: "paper-account-available" },
  state: testResult.persistentState,
  run: { id: "available-run", createdAt: "2026-10-08T10:00:03.000Z", result: testResult, valuation: { navMinor: testResult.endingState.nav, asOf: testResult.endingState.asOf, complete: true } },
  decisions: [], fills: [],
});
const cyclePolicy: StandingPaperPolicy = { ...testPolicy, policyId: "paper-cycle-ui-v2", identity: "synthetic-cycle-ui", capitalBudgetMinor: 20_000n, maxOrderMinor: 20_000n, maxPositionMinor: 20_000n, maxGrossExposureMinor: 20_000n,
  cycleConfiguration: { contractVersion: PAPER_CYCLE_CONTRACT_VERSION, fifoCostBasisVersion: PAPER_CYCLE_FIFO_COST_BASIS_VERSION, exitPolicy: { version: STANDING_PAPER_EXIT_POLICY_VERSION, stopLossBps: 2_000n, takeProfitBps: 1_000n, maxHoldingMs: 5 * 24 * 60 * 60 * 1_000 } } };
const cycleAt = "2026-10-08T11:00:00.000Z";
const cycleResult = runDeterministicBacktest({
  startAt: testAt, endAt: cycleAt, baseCurrency: "NOK", financialAccountId: cyclePolicy.financialAccountId,
  contributionEvents: [{ eventId: "cycle-ui-one-deposit", availableAt: testAt, amountMinor: "20000", currency: "NOK" }],
  strategyEvaluationTimestamps: [cycleAt], valuationTimestamps: [testAt, cycleAt], strategyVersion: "contribution-rebalancing/v1", riskPolicyVersion: "m1-risk-policy/v1",
  executionPolicyVersion: "m1-market-execution/v1", portfolioValuationVersion: "portfolio-valuation/v1", fifoCostBasisVersion: "fifo-cost-basis/v2",
  paperCycleContractVersion: PAPER_CYCLE_CONTRACT_VERSION, standingPaperExitPolicy: { version: STANDING_PAPER_EXIT_POLICY_VERSION, stopLossBps: 2_000n, takeProfitBps: 1_000n, maxHoldingMs: 5 * 24 * 60 * 60 * 1_000 },
  assetRegistryVersion: "fixture-asset-registry/v1", marketDatasetVersion: FIXTURE_DATASET_VERSION, standingPaperPolicy: cyclePolicy,
}, FIXTURE_ASSETS.flatMap((asset, index) => [
  { recordId: `cycle-ui-before-${index}`, assetId: asset.assetId, price: price("NOK", BigInt((index + 1) * 1_000_000), 4), observedAt: new Date(testAt), availableAt: new Date(testAt), ingestedAt: new Date(testAt), datasetVersion: FIXTURE_DATASET_VERSION },
  { recordId: `cycle-ui-rise-${index}`, assetId: asset.assetId, price: price("NOK", BigInt((index + 1) * 500_000), 4), observedAt: new Date(cycleAt), availableAt: new Date(cycleAt), ingestedAt: new Date(cycleAt), datasetVersion: FIXTURE_DATASET_VERSION },
]));
const cycleCard = projectStandingPaperStatusCard({
  policy: cyclePolicy, state: cycleResult.persistentState,
  run: { id: "cycle-ui-run", createdAt: cycleAt, result: cycleResult, valuation: { navMinor: cycleResult.endingState.nav, asOf: cycleResult.endingState.asOf, complete: cycleResult.endingState.valuationStatus === "COMPLETE" } },
});
const cycleModel = projectStandingPaperStatusReadModel([cycleCard]);
const incompleteModel = projectStandingPaperStatusReadModel([incompleteCard]);
const response = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("standing paper status view", () => {
  it.each([
    ["v1", model], ["v2", cycleModel],
  ] as const)("rejects contradictory analytics in an otherwise valid %s response", async (_version, projected) => {
    const card = projected.policies[0]!;
    const analytics = card.analytics!;
    expect(await loadStandingPaperStatus(async () => response(200, projected))).toEqual({ kind: "DATA", model: projected });
    for (const field of ["cashMinor", "exposureMinor", "openCostBasisMinor", "unrealizedPnlMinor", "realizedPnlMinor"] as const) {
      for (const invalid of [(BigInt(analytics[field]!) + 1n).toString(), null, undefined]) {
        const payload = { ...projected, policies: [{ ...card, analytics: { ...analytics, [field]: invalid } }] };
        expect(await loadStandingPaperStatus(async () => response(200, payload)), field).toEqual({ kind: "READ_ERROR" });
      }
    }
  });

  it("rejects a v2 response whose top-level realized result differs from analytics", async () => {
    const card = cycleModel.policies[0]!;
    const payload = { ...cycleModel, policies: [{ ...card, realizedPnlMinor: (BigInt(card.realizedPnlMinor!) + 1n).toString() }] };
    expect(await loadStandingPaperStatus(async () => response(200, payload))).toEqual({ kind: "READ_ERROR" });
  });

  it("projects v1 cash and fees and withholds incomplete market values", () => {
    expect(projectedCard.analytics).toEqual({
      cashMinor: testResult.endingState.cash,
      feesMinor: testResult.executions.reduce((sum, fill) => sum + fill.fee.minorUnits, 0n).toString(),
      realizedPnlMinor: "0",
      exposureMinor: testResult.endingState.investedMarketValue,
      openCostBasisMinor: testResult.endingState.totalOpenCostBasis,
      unrealizedPnlMinor: testResult.endingState.unrealizedPnl,
    });
    expect(incompleteCard.analytics).toMatchObject({ cashMinor: testResult.endingState.cash, exposureMinor: null, unrealizedPnlMinor: null });
    expect(incompleteCard.currentLossMinor).toBeNull();
    expect(projectStandingPaperStatusCard({ policy: testPolicy, state: testResult.persistentState, run: null }).analytics).toBeNull();
  });

  it("reports partial-sale FIFO results and counts every fee once", () => {
    const result = runDeterministicBacktest(cycleResult.config, FIXTURE_ASSETS.flatMap((asset, index) => [
      { recordId: `partial-before-${index}`, assetId: asset.assetId, price: price("NOK", BigInt((index + 1) * 1_000_000), 4), observedAt: new Date(testAt), availableAt: new Date(testAt), ingestedAt: new Date(testAt), datasetVersion: FIXTURE_DATASET_VERSION },
      { recordId: `partial-after-${index}`, assetId: asset.assetId, price: price("NOK", BigInt((index + 1) * 3_000_000), 4), observedAt: new Date(cycleAt), availableAt: new Date(cycleAt), ingestedAt: new Date(cycleAt), datasetVersion: FIXTURE_DATASET_VERSION },
    ]));
    const state = result.persistentState;
    const sale = state.disposals![0]!;
    const soldLot = state.acquisitions.find(fill => fill.fillId === sale.lotConsumptions[0]!.fillId)!;
    expect(sale.quantityAtoms).toBeLessThan(soldLot.quantityAtoms);
    const card = projectStandingPaperStatusCard({ policy: cyclePolicy, state,
      run: { id: "partial", createdAt: cycleAt, result, valuation: { navMinor: result.endingState.nav, asOf: cycleAt, complete: true } } });
    expect(card.analytics).toMatchObject({
      realizedPnlMinor: state.realizedPnlMinor!.toString(),
      feesMinor: result.executions.reduce((sum, fill) => sum + fill.fee.minorUnits, 0n).toString(),
      unrealizedPnlMinor: (BigInt(result.endingState.investedMarketValue!) - BigInt(result.endingState.totalOpenCostBasis!)).toString(),
    });
    expect(BigInt(card.analytics!.realizedPnlMinor) + BigInt(card.analytics!.unrealizedPnlMinor!))
      .toBe(BigInt(result.endingState.nav!) - state.netContributionsMinor);
    const cycleDecision = result.paperCycleDecisions!.find(item => item.orderId === sale.fillId)!;
    const fill = card.fills.find(item => item.fillId === sale.fillId)!;
    const detail = projectStandingPaperDecisionDetail({
      policyId: cyclePolicy.policyId, accountId: cyclePolicy.financialAccountId,
      decision: card.decisions.find(item => item.orderId === sale.fillId)!,
      cycleDecision, run: result, roundRecordedAt: cycleAt, fill, disposal: sale,
      cashChangeMinor: (sale.grossMinor - sale.feeMinor).toString(), settlement: null,
    });
    expect(detail.fifo).toEqual(sale.lotConsumptions.map(lot => ({
      fillId: lot.fillId, quantityAtoms: lot.quantityAtoms.toString(), costBasisMinor: lot.costBasisMinor.toString(),
    })));
    expect(detail.fill?.realizedPnlMinor).toBe(sale.realizedPnlMinor.toString());
    expect(detail.risk.stopLossBps).toBe("2000");
    const html = renderToStaticMarkup(<StandingPaperDecisionDetailView detail={detail} />);
    expect(html).toContain("Take-profit utløst");
    expect(html).toContain("Forbrukte FIFO-lotter");
    expect(html).toContain("Realisert resultat");
  });

  it("reconciles a simulated fill against balanced ledger entries and exposes mismatches", () => {
    const sale = cycleResult.persistentState.disposals![0]!;
    const decision = cycleModel.policies[0]!.decisions.find(item => item.orderId === sale.fillId)!;
    const fill = cycleModel.policies[0]!.fills.find(item => item.fillId === sale.fillId)!;
    const cycleDecision = cycleResult.paperCycleDecisions!.find(item => item.orderId === sale.fillId)!;
    const cashChangeMinor = (sale.grossMinor - sale.feeMinor).toString();
    const settlement = {
      id: "settlement-reconcile", type: "SIMULATED_SELL_SETTLEMENT", occurredAt: cycleAt,
      entries: [
        { id: "cash-debit", code: "CASH", direction: "DEBIT", amountAtoms: cashChangeMinor, commodity: "NOK", recordedAt: cycleAt },
        { id: "cash-credit", code: "CLEARING", direction: "CREDIT", amountAtoms: cashChangeMinor, commodity: "NOK", recordedAt: cycleAt },
      ],
    };
    const complete = projectStandingPaperDecisionDetail({ policyId: cyclePolicy.policyId, accountId: cyclePolicy.financialAccountId,
      decision, cycleDecision, run: cycleResult, roundRecordedAt: cycleAt, fill, cashChangeMinor, settlement });
    expect(complete.reconciliation).toEqual({ status: "CONSISTENT", findings: [] });
    expect(renderToStaticMarkup(<StandingPaperDecisionDetailView detail={complete} />)).toContain("Ingen avvik funnet i de lagrede postene.");

    const mismatched = projectStandingPaperDecisionDetail({ policyId: cyclePolicy.policyId, accountId: cyclePolicy.financialAccountId,
      decision, cycleDecision, run: cycleResult, roundRecordedAt: cycleAt, fill,
      cashChangeMinor: (BigInt(cashChangeMinor) + 1n).toString(), settlement });
    expect(mismatched.reconciliation.status).toBe("MISMATCH");
    expect(mismatched.reconciliation.findings).toContain("CASH_MOVEMENT_MISMATCH");
  });

  it("shows only saved evidence for a legacy rejection with no linked strategy or fill", () => {
    const decision = projectedCard.decisions.find(item => item.reasonCode === "PRICE_STALE")!;
    const detail = projectStandingPaperDecisionDetail({ policyId: testPolicy.policyId, accountId: testPolicy.financialAccountId, runInputHash: "a".repeat(64),
      decision, roundRecordedAt: testAt, fill: null, cashChangeMinor: null, settlement: null });
    expect(detail.instrumentId).toBeNull();
    expect(detail.price).toMatchObject({ atoms: null, availableAt: null });
    expect(detail.risk).toMatchObject({ maxLossMinor: null, maxOrderMinor: null, projectedLossMinor: null });
    const html = renderToStaticMarkup(<StandingPaperDecisionDetailView detail={detail} />);
    expect(html).toContain("Ingen fill for denne beslutningen");
    expect(html).toContain("Lagret input-hash (SHA-256)");
    expect(html).toContain("a".repeat(64));
    expect(html).toContain("Hashen alene beviser ikke eksakt replay.");
  });

  it("withholds a malformed saved run input hash", () => {
    const decision = projectedCard.decisions[0]!;
    const detail = projectStandingPaperDecisionDetail({ policyId: testPolicy.policyId, accountId: testPolicy.financialAccountId,
      runInputHash: "not-a-sha256", decision, roundRecordedAt: testAt, fill: null, cashChangeMinor: null, settlement: null });
    expect(detail.runInputHash).toBeNull();
  });
  it("validates and renders backend-projected v2 BUY, SELL, turnover, and realized result", () => {
    expect(parseStandingPaperStatus(cycleModel)).toEqual(cycleModel);
    const html = renderToStaticMarkup(<StandingPaperStatusPanelView state={{ kind: "DATA", model: cycleModel }} />);
    expect(html).toContain("Stop-loss utløst");
    expect(html).toContain("Kumulativ handelsomsetning");
    expect(html).toContain("Samlet PAPER-resultat");
    expect(html).toContain("Sist lagret NAV minus netto virtuelle innskudd");
    expect(html).toContain("realisert resultat");
    expect(html).toContain("SELL");
    expect(html).toContain("Godkjent cycle v2-konfigurasjon");
  });

  it("requests the private endpoint with no-store and validates the returned model", async () => {
    const fetcher = vi.fn(async () => response(200, model));
    expect(await loadStandingPaperStatus(fetcher)).toEqual({ kind: "DATA", model });
    expect(fetcher).toHaveBeenCalledWith("/api/dashboard/paper-status", { cache: "no-store", credentials: "same-origin" });
    expect(parseStandingPaperStatus({ ...model, workerStatus: "RUNNING" })).toBeNull();
  });

  it("shows setup and a separate reviewed activation path for DRAFT policies", () => {
    const setupHtml = renderToStaticMarkup(<StandingPaperPolicySetupPanel onCreated={async () => undefined} />);
    expect(setupHtml).toContain("Opprett policyutkast");
    expect(setupHtml).toContain("syntetiske fixture-priser");
    const draftCard = projectStandingPaperStatusCard({ policy: { ...testPolicy, status: "DRAFT" }, state: testResult.persistentState, run: null });
    const draftModel = projectStandingPaperStatusReadModel([draftCard]);
    const draftHtml = renderToStaticMarkup(<StandingPaperStatusPanelView state={{ kind: "DATA", model: draftModel }} />);
    expect(draftHtml).toContain("Gjennomgå og aktiver");
    expect(draftHtml).toContain("Policy: Draft");
    expect(draftHtml).toContain("Syntetiske priser");
  });

  it("reviews stored profit terms with owner-bound hashes and projects protected cash under-coverage", () => {
    const configuredPolicy: StandingPaperPolicy = {
      ...cyclePolicy, status: "DRAFT",
      profitAllocationConfiguration: { version: "paper-profit-allocation/v1", recordingMode: "RECORD_ONLY", enabled: true, reinvestmentBps: 5_000n },
      reserveProtectionConfiguration: { version: "paper-reserve-protection/v1", mode: "PAPER_ONLY", enabled: true },
    };
    const projection = projectPaperProfitAllocation({
      policy: paperProfitAllocationPolicy(configuredPolicy, "owner-1"),
      settlements: [
        { type: "SIMULATED_SELL_SETTLEMENT", settlementId: "settlement-1", fillId: "sell-1", financialAccountId: configuredPolicy.financialAccountId, ownerId: "owner-1", currency: "NOK", sequence: 1n, settledAt: cycleAt, grossProceedsMinor: 1_000n, sellFeeMinor: 0n, fifoCostBasisMinor: 11_000n },
        { type: "SIMULATED_SELL_SETTLEMENT", settlementId: "settlement-2", fillId: "sell-2", financialAccountId: configuredPolicy.financialAccountId, ownerId: "owner-1", currency: "NOK", sequence: 2n, settledAt: cycleAt, grossProceedsMinor: 5_000n, sellFeeMinor: 0n, fifoCostBasisMinor: 1_000n },
        { type: "SIMULATED_SELL_SETTLEMENT", settlementId: "settlement-3", fillId: "sell-3", financialAccountId: configuredPolicy.financialAccountId, ownerId: "owner-1", currency: "NOK", sequence: 3n, settledAt: cycleAt, grossProceedsMinor: 10_000n, sellFeeMinor: 0n, fifoCostBasisMinor: 2_000n },
        { type: "SIMULATED_SELL_SETTLEMENT", settlementId: "settlement-4", fillId: "sell-4", financialAccountId: configuredPolicy.financialAccountId, ownerId: "owner-1", currency: "NOK", sequence: 4n, settledAt: cycleAt, grossProceedsMinor: 1_000n, sellFeeMinor: 0n, fifoCostBasisMinor: 4_000n },
      ],
    });
    const reviewed = projectStandingPaperStatusCard({ policy: configuredPolicy, state: cycleResult.persistentState, run: null, ownerId: "owner-1" });
    expect(reviewed.profitTermsConfirmationHash).toBe(paperProfitAllocationConfirmationHash(configuredPolicy, "owner-1"));
    expect(reviewed.profitTermsConfirmationHash).not.toBe(paperProfitAllocationConfirmationHash(configuredPolicy, "owner-2"));
    expect(standingPaperActivationRequestBody(reviewed)).toEqual({ action: "ACTIVATE", expectedStatus: "DRAFT", confirmActivation: true,
      activationConfirmationHash: reviewed.activationConfirmationHash, profitTermsConfirmationHash: reviewed.profitTermsConfirmationHash });
    const reviewHtml = renderToStaticMarkup(<ProfitAllocationTermsView configuration={reviewed.profitAllocationConfiguration!} />);
    expect(reviewHtml).toContain("Gevinstvilkår som godkjennes");
    expect(reviewHtml).toContain("50,00%");
    expect(reviewHtml).toContain("Reservevern paper-reserve-protection/v1 begrenser simulerte kjøp.");

    const lowCashResult = { ...cycleResult, endingState: { ...cycleResult.endingState, cash: "100", nav: (100n + BigInt(cycleResult.endingState.investedMarketValue!)).toString() } };
    const protectedCard = projectStandingPaperStatusCard({ policy: { ...configuredPolicy, status: "ACTIVE" }, state: cycleResult.persistentState,
      run: { id: "status-run", createdAt: cycleAt, result: lowCashResult, valuation: { navMinor: lowCashResult.endingState.nav, asOf: cycleAt, complete: true } },
      ownerId: "owner-1", profitProjection: projection });
    expect(protectedCard.profitSummary).toMatchObject({ status: "AVAILABLE", mode: "RESERVE_PROTECTED", netRealizedPnlMinor: "-1000",
      reinvestmentMinor: "1000", reserveMinor: "1000", recoveredLossMinor: "10000", lossRecoveryMinor: "3000",
      ledgerCashMinor: "100", cashCoverageMinor: "100", reserveShortfallMinor: "900" });
    const rejectedBuy = projectedCard.decisions.find(item => item.reasonCode === "PRICE_STALE")!;
    const protectedModel = projectStandingPaperStatusReadModel([{ ...protectedCard, decisions: [
      { ...rejectedBuy, reasonCode: "RESERVE_PROTECTION_BLOCKED" },
    ] }]);
    expect(parseStandingPaperStatus(protectedModel)).toEqual(protectedModel);
    const protectedHtml = renderToStaticMarkup(<StandingPaperStatusPanelView state={{ kind: "DATA", model: protectedModel }} />);
    expect(protectedHtml).toContain("Kjøpet overskred kjøpekraften etter reservefratrekk");
    expect(protectedHtml).toContain("Reservekrav");
    expect(protectedHtml).toContain("Kontantdekning");
    expect(protectedHtml).toContain("Reserveunderdekning");
    expect(protectedHtml).toContain("Gjenvunnet tap");
    expect(protectedHtml).toContain("Gjenstående tap til gjenvinning");

    const recordOnly = projectStandingPaperStatusCard({ policy: { ...configuredPolicy, status: "ACTIVE", reserveProtectionConfiguration: undefined },
      state: cycleResult.persistentState, run: { id: "status-run", createdAt: cycleAt, result: lowCashResult,
        valuation: { navMinor: lowCashResult.endingState.nav, asOf: cycleAt, complete: true } }, ownerId: "owner-1", profitProjection: projection });
    expect(recordOnly.profitSummary).toMatchObject({ mode: "RECORD_ONLY", reserveMinor: "1000", recoveredLossMinor: "10000", lossRecoveryMinor: "3000", ledgerCashMinor: null });
    const legacyDraft = projectStandingPaperStatusCard({ policy: { ...testPolicy, status: "DRAFT" }, state: testResult.persistentState, run: null });
    expect(standingPaperActivationRequestBody(legacyDraft)).toEqual({ action: "ACTIVATE", expectedStatus: "DRAFT", confirmActivation: true,
      activationConfirmationHash: legacyDraft.activationConfirmationHash });
    const recordHtml = renderToStaticMarkup(<StandingPaperStatusPanelView state={{ kind: "DATA", model: projectStandingPaperStatusReadModel([recordOnly]) }} />);
    expect(recordHtml).toContain("Beregnet reserve");
    expect(recordHtml).not.toContain("Reserveunderdekning");

    const unavailable = projectStandingPaperStatusCard({ policy: { ...configuredPolicy, status: "ACTIVE" }, state: cycleResult.persistentState,
      run: { id: "status-run", createdAt: cycleAt, result: lowCashResult, valuation: { navMinor: lowCashResult.endingState.nav, asOf: cycleAt, complete: true } },
      ownerId: "owner-1", profitProjection: null });
    expect(unavailable.profitSummary).toMatchObject({ status: "UNAVAILABLE", reserveMinor: null, ledgerCashMinor: null });
    const unavailableHtml = renderToStaticMarkup(<StandingPaperStatusPanelView state={{ kind: "DATA", model: projectStandingPaperStatusReadModel([unavailable]) }} />);
    expect(unavailableHtml).toContain("Avstemte gevinst- og reservetall er utilgjengelige.");
  });

  it("renders HTML-valid stop-loss and take-profit patterns for integer and decimal percentages", () => {
    const html = [
      renderToStaticMarkup(<CycleField label="Stop-loss (%)" value="" setValue={() => undefined} placeholder="20" pattern={STANDING_PAPER_STOP_LOSS_PATTERN} />),
      renderToStaticMarkup(<CycleField label="Take-profit (%)" value="" setValue={() => undefined} placeholder="10" pattern={STANDING_PAPER_TAKE_PROFIT_PATTERN} />),
    ];
    const patterns = html.map(markup => markup.match(/pattern="([^"]+)"/)?.[1]);
    const [stopLossPattern, takeProfitPattern] = patterns;
    expect(stopLossPattern).toBe(STANDING_PAPER_STOP_LOSS_PATTERN);
    expect(takeProfitPattern).toBe(STANDING_PAPER_TAKE_PROFIT_PATTERN);
    const stopLoss = new RegExp(`^(?:${stopLossPattern})$`, "v");
    const takeProfit = new RegExp(`^(?:${takeProfitPattern})$`, "v");
    for (const value of ["1", "20", "12.5", "0.25"]) expect(stopLoss.test(value)).toBe(true);
    for (const value of ["1", "30", "12.5", "9999.99"]) expect(takeProfit.test(value)).toBe(true);
    for (const value of ["", "100", "01", "12.", "1.234", "-1", "1,5"]) expect(stopLoss.test(value)).toBe(false);
    for (const value of ["", "10000", "01", "12.", "1.234", "-1", "1,5"]) expect(takeProfit.test(value)).toBe(false);
  });

  it("labels cycle configuration as proposed, not approved, while a policy is DRAFT", () => {
    const draft = projectStandingPaperStatusCard({ policy: { ...cyclePolicy, status: "DRAFT" }, state: cycleResult.persistentState, run: null });
    const html = renderToStaticMarkup(<StandingPaperStatusPanelView state={{ kind: "DATA", model: projectStandingPaperStatusReadModel([draft]) }} />);
    expect(html).toContain("Foreslått cycle v2-konfigurasjon (ikke godkjent)");
    expect(html).not.toContain("Godkjent cycle v2-konfigurasjon");
    const active = projectStandingPaperStatusCard({ policy: cyclePolicy, state: cycleResult.persistentState, run: null });
    const activeHtml = renderToStaticMarkup(<StandingPaperStatusPanelView state={{ kind: "DATA", model: projectStandingPaperStatusReadModel([active]) }} />);
    expect(activeHtml).toContain("Godkjent cycle v2-konfigurasjon");
  });

  it("shows every proposed cycle limit and version before activation", () => {
    const card = projectStandingPaperStatusCard({ policy: { ...cyclePolicy, status: "DRAFT" }, state: cycleResult.persistentState, run: null });
    expect(card.cycleConfiguration).not.toBeNull();
    const html = renderToStaticMarkup(<StandingPaperStatusPanelView state={{ kind: "DATA", model: projectStandingPaperStatusReadModel([card]) }} />);
    expect(html).toContain("Foreslått cycle v2-konfigurasjon (ikke godkjent)");
    expect(html).toContain("standing-paper-cycle/v2");
    expect(html).toContain("fifo-cost-basis/v2");
    expect(html).toContain("Stop-loss");
    expect(html).toContain("Take-profit");
    expect(html).toContain("Maksimal holdetid");
    const reviewedTerms = renderToStaticMarkup(<CycleConfigurationView configuration={cycleModel.policies[0]!.cycleConfiguration!} title="Activation review" />);
    expect(reviewedTerms).toContain("20,00%");
    expect(reviewedTerms).toContain("10,00%");
    expect(reviewedTerms).toContain("120 timer");
  });

  it("renders a keyboard-operable PAPER account creation action for the empty state", () => {
    const html = renderToStaticMarkup(<PaperAccountEmptyState pending={false} message={null} onCreate={() => undefined} />);
    expect(html).toContain("Ingen tom, ledig PAPER-konto i NOK");
    expect(html).toContain('type="button"');
    expect(html).toContain("Opprett PAPER-konto");
    expect(html).not.toContain("LIVE");
    const pendingHtml = renderToStaticMarkup(<PaperAccountEmptyState pending message="Oppretter" onCreate={() => undefined} />);
    expect(pendingHtml).toContain("disabled");
    expect(pendingHtml).toContain("Oppretter konto");
  });

  it("drops the interactive activation confirmation when the reviewed policy hash changes", () => {
    const first = "a".repeat(64);
    const changed = "b".repeat(64);
    expect(isStandingPaperActivationConfirmed(first, first)).toBe(true);
    expect(isStandingPaperActivationConfirmed(first, changed)).toBe(false);
    expect(isStandingPaperActivationConfirmed(first, null)).toBe(false);
  });

  it("loads and renders backend-projected incomplete valuations alone and alongside available policies", async () => {
    expect(incompleteCard.portfolioValueAsOf).toBe(incompleteCard.lastRound?.asOf);
    expect(incompleteCard.portfolioValueMinor).toBeNull();
    expect(incompleteCard.currentLossMinor).toBeNull();
    expect(incompleteCard.remainingLossMarginMinor).toBeNull();
    const mixedModel = projectStandingPaperStatusReadModel([incompleteCard, secondPolicyCard]);
    for (const projected of [incompleteModel, mixedModel]) {
      expect(parseStandingPaperStatus(projected)).toEqual(projected);
      const state = await loadStandingPaperStatus(async () => response(200, projected));
      expect(state).toEqual({ kind: "DATA", model: projected });
      const html = renderToStaticMarkup(<StandingPaperStatusPanelView state={state} />);
      expect(html).toContain("Ufullstendig verdsettelse");
      expect(html).toContain("Gjelder");
    }
  });

  it("rejects incomplete valuations with conflicting timestamps or financial values", async () => {
    const card = incompleteModel.policies[0]!;
    const conflictingTime = { ...incompleteModel, policies: [{ ...card, portfolioValueAsOf: "2026-10-08T09:59:59.000Z" }] };
    const invalidAmount = { ...incompleteModel, policies: [{ ...card, currentLossMinor: "1" }] };
    for (const invalid of [conflictingTime, invalidAmount]) {
      expect(parseStandingPaperStatus(invalid)).toBeNull();
      expect(await loadStandingPaperStatus(async () => response(200, invalid))).toEqual({ kind: "READ_ERROR" });
    }
  });

  it("rejects contradictory or malformed identity, version, amount and status material", () => {
    const card = model.policies[0]!;
    expect(parseStandingPaperStatus({ ...model, status: "NO_ROUNDS" })).toBeNull();
    expect(parseStandingPaperStatus({ ...model, policies: [{ ...card, identity: { value: "spoof" } }] })).toBeNull();
    expect(parseStandingPaperStatus({ ...model, policies: [{ ...card, version: "other/v9" }] })).toBeNull();
    expect(parseStandingPaperStatus({ ...model, policies: [{ ...card, riskLimits: { ...card.riskLimits, maxOrderMinor: { amount: "100" } } }] })).toBeNull();
    expect(parseStandingPaperStatus({ ...model, policies: [{ ...card, remainingCapitalBudgetMinor: "500000" }] })).toBeNull();
    expect(parseStandingPaperStatus({ ...model, policies: [{ ...card, fills: [{ ...card.fills[0]!, orderId: card.decisions[0]!.orderId }] }] })).toBeNull();
    expect(parseStandingPaperStatus({ ...model, policies: [{ ...card, status: "NO_ROUNDS" }] })).toBeNull();
    expect(parseStandingPaperStatus({ ...model, policies: [card, { ...card, policyId: "duplicate", identity: card.identity }] })).toBeNull();
    expect(parseStandingPaperStatus({ ...model, policies: [card, { ...card, policyId: card.policyId }] })).toBeNull();
  });

  it("turns object-valued text fields into READ_ERROR without attempting to render them", async () => {
    const malformed = { ...model, policies: [{ ...model.policies[0]!, identity: { toString: "not-a-string" } }] };
    const state = await loadStandingPaperStatus(async () => response(200, malformed));
    expect(state).toEqual({ kind: "READ_ERROR" });
    expect(renderToStaticMarkup(<StandingPaperStatusPanelView state={state} />)).toContain("Paper-status utilgjengelig");
  });

  it("separates no policy, invalid payload, forbidden and read failure", async () => {
    const noPolicy = { status: "NO_POLICY", classification: model.classification, workerStatus: "UNKNOWN", policies: [] };
    expect(await loadStandingPaperStatus(async () => response(200, noPolicy))).toMatchObject({ kind: "DATA", model: { status: "NO_POLICY" } });
    expect(await loadStandingPaperStatus(async () => response(200, { ...model, policies: [{}] }))).toEqual({ kind: "READ_ERROR" });
    expect(await loadStandingPaperStatus(async () => response(401, {}))).toEqual({ kind: "FORBIDDEN" });
    expect(await loadStandingPaperStatus(async () => response(503, {}))).toEqual({ kind: "READ_ERROR" });
    expect(await loadStandingPaperStatus(async () => { throw new Error("offline"); })).toEqual({ kind: "READ_ERROR" });
  });

  it("renders saved metrics and simulation labels without activation or trading controls", () => {
    const html = renderToStaticMarkup(<StandingPaperStatusPanelView state={{ kind: "DATA", model }} />);
    expect(html).toContain("PAPER_ONLY");
    expect(html).toContain("Syntetiske priser");
    expect(html).toContain("simulerte fills");
    expect(html).toContain("Worker-status");
    expect(html).toContain("ingen heartbeat-evidens");
    expect(html).toContain("2000.00 NOK");
    expect(html).toContain("Prisen var for gammel");
    expect(html).toContain("Simulert");
    expect(html).toContain(">Pause</button>");
    expect(html).toContain(">Stopp</button>");
    expect(html).not.toContain("Aktiver");
    expect(html).not.toContain("Pause policy");
    expect(html).not.toContain("Kjøp");
  });

  it("validates and renders per-process heartbeat evidence without inferring liveness from old rounds", () => {
    const workers = [
      { workerId: "local-worker", processInstanceId: "123e4567-e89b-42d3-a456-426614174000", status: "RUNNING" as const, lastHeartbeatAt: "2026-10-08T10:00:00.000Z" },
      { workerId: "local-worker", processInstanceId: "123e4567-e89b-42d3-a456-426614174001", status: "STALE" as const, lastHeartbeatAt: "2026-10-08T09:58:00.000Z" },
    ];
    const card = projectStandingPaperStatusCard({ policy: testPolicy, state: testResult.persistentState, run: null, workers });
    const heartbeatModel = projectStandingPaperStatusReadModel([card]);
    expect(card.workerStatus).toBe("RUNNING");
    expect(card.workerInstances).toHaveLength(2);
    expect(parseStandingPaperStatus(heartbeatModel)).toEqual(heartbeatModel);
    const html = renderToStaticMarkup(<StandingPaperStatusPanelView state={{ kind: "DATA", model: heartbeatModel }} />);
    expect(html).toContain("Kjører");
    expect(html).toContain("Foreldet heartbeat");
    expect(html).toContain("2026");

    const oldRoundWithoutHeartbeat = projectStandingPaperStatusCard({ policy: testPolicy, state: testResult.persistentState, run: { id: "old", createdAt: "2026-10-08T10:00:00.000Z", result: testResult, valuation: { navMinor: testResult.endingState.nav, asOf: testResult.endingState.asOf, complete: true } } });
    expect(oldRoundWithoutHeartbeat.workerStatus).toBe("UNKNOWN");
    expect(oldRoundWithoutHeartbeat.workerInstances).toEqual([]);
    expect(parseStandingPaperStatus({ ...heartbeatModel, policies: [{ ...card, workerStatus: "STALE" }] })).toBeNull();
  });

  it("accepts an aggregate worker status beyond the capped detail list and labels truncation", () => {
    const workers = Array.from({ length: 20 }, (_, index) => ({
      workerId: `ended-${index}`,
      processInstanceId: `123e4567-e89b-42d3-a456-${String(index).padStart(12, "0")}`,
      status: "ENDED" as const,
      lastHeartbeatAt: "2026-10-08T10:01:00.000Z",
    }));
    const card = projectStandingPaperStatusCard({
      policy: testPolicy, state: testResult.persistentState, run: null, workers,
      workerSummary: { status: "RUNNING", count: 21, truncated: true },
    });
    const heartbeatModel = projectStandingPaperStatusReadModel([card]);
    expect(card.workerStatus).toBe("RUNNING");
    expect(card.workerInstances).toHaveLength(20);
    expect(parseStandingPaperStatus(heartbeatModel)).toEqual(heartbeatModel);
    const html = renderToStaticMarkup(<StandingPaperStatusPanelView state={{ kind: "DATA", model: heartbeatModel }} />);
    expect(html).toContain("Viser de 20 siste av 21 worker-instanser");
    expect(parseStandingPaperStatus({ ...heartbeatModel, policies: [{ ...card, workerInstanceCount: 20 }] })).toBeNull();
    expect(parseStandingPaperStatus({ ...heartbeatModel, policies: [{ ...card, workerInstancesTruncated: false }] })).toBeNull();
  });

  it("shows only the policy transitions allowed by the current status", () => {
    const render = (policyStatus: "ACTIVE" | "PAUSED" | "STOPPED" | "DRAFT") => renderToStaticMarkup(
      <StandingPaperStatusPanelView state={{ kind: "DATA", model: { ...model, policies: [{ ...model.policies[0]!, policyStatus }] } }} />,
    );
    const active = render("ACTIVE");
    expect(active).toContain(">Pause</button>");
    expect(active).toContain(">Stopp</button>");
    expect(active).not.toContain("Gjenoppta");
    const paused = render("PAUSED");
    expect(paused).toContain("Gjenoppta");
    expect(paused).toContain(">Stopp</button>");
    expect(paused).not.toContain(">Pause</button>");
    const stopped = render("STOPPED");
    expect(stopped).not.toContain(">Pause</button>");
    expect(stopped).not.toContain("Gjenoppta");
    expect(stopped).not.toContain(">Stopp</button>");
    expect(render("DRAFT")).not.toContain("Aktiver");
  });

  it("renders loading, no-rounds, incomplete, invalid and read-error states distinctly", () => {
    const render = (state: PaperStatusPanelState) => renderToStaticMarkup(<StandingPaperStatusPanelView state={state} />);
    expect(render({ kind: "LOADING" })).toContain("Laster paper-status");
    const noRounds = { ...model, status: "NO_ROUNDS" as const, policies: [{ ...model.policies[0]!, status: "NO_ROUNDS" as const, lastRound: null }] };
    expect(render({ kind: "DATA", model: noRounds })).toContain("Ingen fullførte runder");
    expect(render({ kind: "DATA", model: incompleteModel })).toContain("Ufullstendig verdsettelse");
    const invalid = { ...model, status: "INVALID" as const, policies: [{ ...model.policies[0]!, status: "INVALID" as const, identity: null, version: null, policyStatus: "UNKNOWN" as const, mode: "UNKNOWN" as const, allowedInstrumentIds: [], riskLimits: { capitalBudgetMinor: null, maxOrderMinor: null, maxPositionMinor: null, maxGrossExposureMinor: null, maxLossMinor: null, maxPriceAgeMs: null }, lastRound: null, netContributionsMinor: null, committedCapitalMinor: null, remainingCapitalBudgetMinor: null, portfolioValueMinor: null, portfolioValueAsOf: null, currentLossMinor: null, remainingLossMarginMinor: null, decisions: [], fills: [], issueCode: "PAPER_MATERIAL_INVALID" as const }] };
    expect(render({ kind: "DATA", model: invalid })).toContain("Ugyldig eller ufullstendig lagret materiale");
    expect(render({ kind: "READ_ERROR" })).toContain("Paper-status utilgjengelig");
  });
});
