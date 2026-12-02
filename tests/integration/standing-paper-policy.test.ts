import { randomUUID } from "node:crypto";
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import postgres, { type Sql, type TransactionSql } from "postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { BacktestResult, BacktestRunConfig } from "@/application/backtest/run-deterministic-backtest";
import { price } from "@/domain/financial/price";
import { standingPaperActivationConfirmationHash, paperProfitAllocationConfirmationHash, type StandingPaperPolicy } from "@/domain/risk/standing-paper-policy";
import { FIXTURE_ASSETS, FIXTURE_DATASET_VERSION, type FixturePriceObservation } from "@/domain/strategy/fixture-assets";
import { StandingPaperPolicyRepository } from "@/infrastructure/postgres/standing-paper-policy-repository";
import { PostgresFinancialRepository } from "@/infrastructure/postgres/postgres-financial-repository";
import { StandingPaperWorker } from "@/application/paper-trading/run-standing-paper-worker";
import { PAPER_CYCLE_CONTRACT_VERSION, PAPER_CYCLE_FIFO_COST_BASIS_VERSION, STANDING_PAPER_EXIT_POLICY_VERSION } from "@/domain/risk/standing-paper-exit-policy";

const paperAccountRouteSession = vi.hoisted(() => ({ getCurrentUser: vi.fn() }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: paperAccountRouteSession.getCurrentUser }));
import { POST as createPaperAccountRoute } from "@/app/api/dashboard/paper-policies/accounts/route";
import { getPostgresFinancialRepository } from "@/infrastructure/postgres/postgres-financial-repository";

const enabled = process.env.MONEY_MACHINE_INTEGRATION_TEST === "1";
const preCycleMode = process.env.MONEY_MACHINE_PRE_CYCLE_TEST === "1";
const preProfitMode = process.env.MONEY_MACHINE_PRE_PROFIT_TEST === "1";
const testUrl = process.env.MM_STANDING_PAPER_TEST_DATABASE_URL;
function assertTaskOwnedLocalDatabase(url: string | undefined): asserts url is string {
  if (!url) throw new Error("STANDING_PAPER_TEST_DATABASE_URL_REQUIRED");
  const parsed = new URL(url);
  if (parsed.hostname !== "127.0.0.1" || !/^\/mm_paper_[0-9a-f]{32}$/.test(parsed.pathname)) throw new Error("STANDING_PAPER_TEST_REFUSES_NON_TASK_OWNED_DATABASE");
}
const stamp = (hour: number) => `2026-03-01T${String(hour).padStart(2, "0")}:10:00.000Z`;
const pricesAt = (availableAt: string, priceAtoms = 10_000n): FixturePriceObservation[] => FIXTURE_ASSETS.map((asset, index) => ({
  recordId: `synthetic-${availableAt}-${index}-${priceAtoms}`, assetId: asset.assetId, price: price("NOK", priceAtoms * BigInt(index + 1), 4),
  observedAt: new Date(availableAt), availableAt: new Date(availableAt), ingestedAt: new Date(availableAt), datasetVersion: FIXTURE_DATASET_VERSION,
}));
const config = (eventId: string, availableAt: string, amountMinor = "100000"): Omit<BacktestRunConfig, "standingPaperPolicy"> => ({
  startAt: availableAt, endAt: availableAt, baseCurrency: "NOK",
  contributionEvents: [{ eventId, availableAt, amountMinor, currency: "NOK" }], valuationTimestamps: [],
  strategyVersion: "contribution-rebalancing/v1", riskPolicyVersion: "m1-risk-policy/v1", executionPolicyVersion: "m1-market-execution/v1",
  portfolioValuationVersion: "portfolio-valuation/v1", fifoCostBasisVersion: "fifo-cost-basis/v1", assetRegistryVersion: "fixture-asset-registry/v1", marketDatasetVersion: FIXTURE_DATASET_VERSION,
});
const hostedEvaluationConfig = (financialAccountId: string, at: string): Omit<BacktestRunConfig, "standingPaperPolicy"> => ({
  ...config("unused-hosted-seed", at), financialAccountId, contributionEvents: [], strategyEvaluationTimestamps: [at],
});
const hostedCapital = (policyId: string, amountMinor: string): { eventId: string; availableAt: string; amountMinor: string; currency: "NOK" } => ({
  eventId: `standing-paper-hosted-capital/v1/${policyId}`, availableAt: stamp(10), amountMinor, currency: "NOK",
});

describe.skipIf(!enabled)("standing PAPER_ONLY policy PostgreSQL integration", () => {
  let sql: Sql;
  const repositories: StandingPaperPolicyRepository[] = [];
  const accountRepositories: PostgresFinancialRepository[] = [];
  let routeRepository: PostgresFinancialRepository | undefined;
  beforeAll(async () => {
    assertTaskOwnedLocalDatabase(testUrl);
    sql = postgres(testUrl, { max: 8, prepare: true });
  });
  afterAll(async () => { await Promise.all([...repositories, ...accountRepositories, ...(routeRepository ? [routeRepository] : [])].map(repository => repository.close())); await sql?.end({ timeout: 5 }); });
  async function account() {
    const owner = randomUUID(); const financialAccountId = randomUUID();
    await sql`insert into auth.users (id) values (${owner})`;
    await sql`insert into public.financial_accounts (id, owner_id, mode, status, base_currency_code) values (${financialAccountId}, ${owner}, 'PAPER', 'ACTIVE', 'NOK')`;
    return financialAccountId;
  }
  async function ownedAccount() {
    const ownerId = randomUUID(); const financialAccountId = randomUUID();
    await sql`insert into auth.users (id) values (${ownerId})`;
    await sql`insert into public.financial_accounts (id, owner_id, mode, status, base_currency_code) values (${financialAccountId}, ${ownerId}, 'PAPER', 'ACTIVE', 'NOK')`;
    return { ownerId, financialAccountId };
  }
  function ownedDraft(financialAccountId: string, label = "owner-created"): StandingPaperPolicy {
    return { policyId: `paper-${label}-${randomUUID()}`, version: "standing-paper-policy/v1", identity: `synthetic-${label}`, mode: "PAPER_ONLY", status: "DRAFT", financialAccountId, allowedInstrumentIds: FIXTURE_ASSETS.map(asset => asset.assetId), capitalBudgetMinor: 500_000n, maxOrderMinor: 50_000n, maxPositionMinor: 100_000n, maxGrossExposureMinor: 200_000n, maxLossMinor: 25_000n, maxPriceAgeMs: 3_600_000 };
  }
  async function setup(label: string, capitalBudgetMinor = 1_000_000n, maxLossMinor = 1_000_000n, limits: Partial<Pick<StandingPaperPolicy, "allowedInstrumentIds" | "maxOrderMinor" | "maxPriceAgeMs">> = {}) {
    const financialAccountId = await account();
    const policy: StandingPaperPolicy = {
      policyId: `persistent-${label}-${randomUUID()}`, version: "standing-paper-policy/v1", identity: `synthetic-${label}`,
      mode: "PAPER_ONLY", status: "DRAFT", financialAccountId, allowedInstrumentIds: FIXTURE_ASSETS.map(asset => asset.assetId),
      capitalBudgetMinor, maxOrderMinor: capitalBudgetMinor, maxPositionMinor: capitalBudgetMinor,
      maxGrossExposureMinor: capitalBudgetMinor, maxLossMinor, maxPriceAgeMs: 7 * 24 * 60 * 60 * 1000,
      ...(label === "cycle-v2" || label === "hosted-cycle-v2" || label === "cycle-worker-v2" ? { cycleConfiguration: {
        contractVersion: PAPER_CYCLE_CONTRACT_VERSION, fifoCostBasisVersion: PAPER_CYCLE_FIFO_COST_BASIS_VERSION,
        exitPolicy: { version: STANDING_PAPER_EXIT_POLICY_VERSION, stopLossBps: 2_000n, takeProfitBps: 1_000n, maxHoldingMs: 5 * 24 * 60 * 60 * 1000 },
      } } : {}),
      ...limits,
    };
    const repository = new StandingPaperPolicyRepository(testUrl!); repositories.push(repository);
    await repository.create(policy);
    await repository.transition(policy.policyId, "ACTIVATE");
    const owners = await sql<{ owner_id: string }[]>`select owner_id from public.financial_accounts where id=${financialAccountId}`;
    return { repository, policy, ownerId: owners[0]!.owner_id };
  }
  async function addExternalPosting(accountId: string) {
    // Simulate an out-of-band writer that bypasses the shared ledger triggers;
    // reconciliation must still detect the resulting transaction-set drift.
    await sql.begin(async tx => {
      await tx`set local session_replication_role = replica`;
      await tx`insert into public.ledger_transactions (financial_account_id, transaction_type, occurred_at, narrative) values (${accountId}, 'SIMULATED_BUY_SETTLEMENT', ${new Date(stamp(9))}, 'out-of-band test posting')`;
    });
  }
  async function counts(accountId: string) {
    const rows = await sql`select
      (select count(*)::text from public.standing_paper_runs where financial_account_id=${accountId}) runs,
      (select count(*)::text from public.standing_paper_contributions where financial_account_id=${accountId}) contributions,
      (select count(*)::text from public.standing_paper_decisions where financial_account_id=${accountId}) decisions,
      (select count(*)::text from public.standing_paper_fills where financial_account_id=${accountId}) fills,
      (select count(*)::text from public.ledger_transactions where financial_account_id=${accountId}) journals,
      (select count(*)::text from public.audit_events where financial_account_id=${accountId}) audits`;
    return rows[0]!;
  }

  async function profitDraft(overrides: Partial<StandingPaperPolicy> = {}) {
    const { ownerId, financialAccountId } = await ownedAccount();
    const policy: StandingPaperPolicy = {
      ...ownedDraft(financialAccountId, "profit-recording"), capitalBudgetMinor: 20_000n, maxOrderMinor: 10_000n,
      maxPositionMinor: 20_000n, maxGrossExposureMinor: 20_000n, maxLossMinor: 20_000n,
      allowedInstrumentIds: [FIXTURE_ASSETS[0]!.assetId],
      cycleConfiguration: { contractVersion: PAPER_CYCLE_CONTRACT_VERSION, fifoCostBasisVersion: PAPER_CYCLE_FIFO_COST_BASIS_VERSION,
        exitPolicy: { version: STANDING_PAPER_EXIT_POLICY_VERSION, stopLossBps: 2_000n, takeProfitBps: 1_000n, maxHoldingMs: 5 * 24 * 60 * 60 * 1000 } },
      profitAllocationConfiguration: { version: "paper-profit-allocation/v1", recordingMode: "RECORD_ONLY", enabled: true, reinvestmentBps: 5_000n },
      ...overrides,
    };
    const repository = new StandingPaperPolicyRepository(testUrl!); repositories.push(repository);
    await repository.createOwnedDraft(ownerId, policy);
    return { repository, ownerId, policy };
  }
  async function approveProfit(f: Awaited<ReturnType<typeof profitDraft>>) {
    return f.repository.activateOwnedDraft(f.ownerId, f.policy.policyId, standingPaperActivationConfirmationHash(f.policy), paperProfitAllocationConfirmationHash(f.policy, f.ownerId));
  }
  async function profitRows(accountId: string) {
    return sql`select settlement_id, fill_id, run_id, sequence::text, input_hash, allocation_hash,
      realized_pnl_minor::text, profit_high_water_minor::text, protected_reserve_minor::text
      from public.standing_paper_profit_allocations where financial_account_id=${accountId} order by sequence`;
  }
  async function profitWorker(f: Awaited<ReturnType<typeof profitDraft>>, maxRounds: number) {
    return new StandingPaperWorker(f.repository, {
      policyId: f.policy.policyId, workerId: `profit-${randomUUID().slice(0, 8)}`, expectedAccountId: f.policy.financialAccountId,
      expectedOwnerId: f.ownerId, policyScopedRoundOrdinal: true, initialCapitalMinor: 6_646n, maxRounds,
      waitForRoundInterval: async () => undefined,
    }).run();
  }

  it.skipIf(!preProfitMode)("keeps legacy rounds working without profit schema and rejects opted in drafts before writes", async () => {
    const legacy = await setup("without-profit-schema");
    await expect(legacy.repository.run(legacy.policy.policyId, config("legacy-no-profit", stamp(10)), pricesAt(stamp(9)), "legacy-no-profit")).resolves.toMatchObject({ integrityStatus: "CONSISTENT" });
    await expect(profitDraft()).rejects.toThrow("PAPER_PROFIT_SCHEMA_REQUIRED");
    const rows = await sql`select count(*)::text as count from public.standing_paper_policies where policy_json ? 'profitAllocationConfiguration'`;
    expect(rows[0]!.count).toBe("0");
  });

  it.skipIf(preCycleMode || preProfitMode)("binds profit recording terms to separate owner confirmation before first activation", async () => {
    const f = await profitDraft();
    const before = await counts(f.policy.financialAccountId);
    await expect(f.repository.transition(f.policy.policyId, "ACTIVATE")).rejects.toThrow("PAPER_PROFIT_TERMS_CONFIRMATION_REQUIRED");
    await expect(f.repository.activateOwnedDraft(f.ownerId, f.policy.policyId, standingPaperActivationConfirmationHash(f.policy))).rejects.toThrow("PAPER_PROFIT_TERMS_CONFIRMATION_REQUIRED");
    await expect(f.repository.activateOwnedDraft(f.ownerId, f.policy.policyId, standingPaperActivationConfirmationHash(f.policy), "0".repeat(64))).rejects.toThrow("PAPER_PROFIT_TERMS_CONFIRMATION_REQUIRED");
    expect(await counts(f.policy.financialAccountId)).toEqual(before);
    expect(await sql`select * from public.standing_paper_profit_terms where policy_id=${f.policy.policyId}`).toHaveLength(0);
    await approveProfit(f);
    const terms = await sql`select terms_hash, policy_confirmation_hash, recording_mode from public.standing_paper_profit_terms where policy_id=${f.policy.policyId}`;
    expect(terms).toEqual([{ terms_hash: paperProfitAllocationConfirmationHash(f.policy, f.ownerId), policy_confirmation_hash: standingPaperActivationConfirmationHash(f.policy), recording_mode: "RECORD_ONLY" }]);
    await expect(sql`update public.standing_paper_profit_terms set recording_mode='RECORD_ONLY' where policy_id=${f.policy.policyId}`).rejects.toThrow("append-only");
    await expect(sql`update public.standing_paper_policies set policy_json=policy_json-'profitAllocationConfiguration' where policy_id=${f.policy.policyId}`).rejects.toThrow("PAPER_PROFIT_TERMS_IMMUTABLE");
    expect(await f.repository.recordProfitAllocationOwned(f.ownerId, f.policy.policyId)).toMatchObject({ operationalStatus: "MODEL_ONLY", allocations: [] });
  });

  it.skipIf(preCycleMode || preProfitMode)("persists profit recording from reconciled sales across restart replay and concurrent recorders", async () => {
    const f = await profitDraft(); await approveProfit(f);
    const calls = vi.spyOn(f.repository, "run");
    await expect(profitWorker(f, 3)).resolves.toMatchObject({ status: "COMPLETED", roundsCompleted: 3 });
    const rows = await profitRows(f.policy.financialAccountId);
    expect(rows).toHaveLength(2);
    await expect(sql`insert into public.standing_paper_profit_allocations
      (policy_id, financial_account_id, terms_hash, settlement_id, fill_id, run_id, sequence, input_hash, allocation_hash,
       allocation_json, realized_pnl_minor, profit_high_water_minor, protected_reserve_minor)
      select p.policy_id, p.financial_account_id, p.terms_hash,
        (select ledger_transaction_id from public.standing_paper_fills where policy_id=${f.policy.policyId} and side='BUY' limit 1),
        p.fill_id, p.run_id, 3, p.input_hash, p.allocation_hash, p.allocation_json, p.realized_pnl_minor, p.profit_high_water_minor, p.protected_reserve_minor
      from public.standing_paper_profit_allocations p where p.policy_id=${f.policy.policyId} and p.sequence=1`)
      .rejects.toThrow("PAPER_PROFIT_SETTLEMENT_BINDING_INVALID");
    expect(rows.map(row => [row.sequence, row.realized_pnl_minor, row.profit_high_water_minor, row.protected_reserve_minor])).toEqual([
      ["1", "-2000", "0", "0"], ["2", "299", "299", "150"],
    ]);
    const before = await counts(f.policy.financialAccountId);
    const restarted = new StandingPaperPolicyRepository(testUrl!); repositories.push(restarted);
    const [left, right] = await Promise.all([
      f.repository.recordProfitAllocationOwned(f.ownerId, f.policy.policyId), restarted.recordProfitAllocationOwned(f.ownerId, f.policy.policyId),
    ]);
    expect(left).toEqual(right);
    expect(left).toMatchObject({ cumulativeRealizedPnlMinor: 299n, protectedReserveMinor: 150n, totalReinvestmentAllocatedMinor: 149n });
    for (const args of calls.mock.calls) await restarted.run(...args);
    expect(await profitRows(f.policy.financialAccountId)).toEqual(rows);
    expect(await counts(f.policy.financialAccountId)).toEqual(before);
    await expect(restarted.recordProfitAllocationOwned(randomUUID(), f.policy.policyId)).rejects.toThrow("PAPER_POLICY_NOT_FOUND");
  });

  it.skipIf(preCycleMode || preProfitMode)("protects profit from a sale before a later buy in the same round", async () => {
    const f = await profitDraft({
      maxOrderMinor: 50_000n, maxPositionMinor: 50_000n, maxGrossExposureMinor: 50_000n,
      profitAllocationConfiguration: { version: "paper-profit-allocation/v1", recordingMode: "RECORD_ONLY", enabled: true, reinvestmentBps: 0n },
      reserveProtectionConfiguration: { version: "paper-reserve-protection/v1", mode: "PAPER_ONLY", enabled: true },
    });
    const recordOnly = { ...f.policy, reserveProtectionConfiguration: undefined };
    await expect(f.repository.activateOwnedDraft(
      f.ownerId, f.policy.policyId, standingPaperActivationConfirmationHash(f.policy), paperProfitAllocationConfirmationHash(recordOnly, f.ownerId),
    )).rejects.toThrow("PAPER_PROFIT_TERMS_CONFIRMATION_REQUIRED");
    await approveProfit(f);
    const round: Omit<BacktestRunConfig, "standingPaperPolicy"> = {
      ...config("reserve-seed", stamp(10), "6646"),
      endAt: stamp(11), financialAccountId: f.policy.financialAccountId, strategyEvaluationTimestamps: [stamp(11)],
      paperCycleContractVersion: PAPER_CYCLE_CONTRACT_VERSION, fifoCostBasisVersion: PAPER_CYCLE_FIFO_COST_BASIS_VERSION,
      standingPaperExitPolicy: f.policy.cycleConfiguration!.exitPolicy,
    };
    const prices = [...pricesAt(stamp(10)), ...pricesAt(stamp(11), 30_000n)];
    const result = await f.repository.run(f.policy.policyId, round, prices, "reserve-round");
    const denied = result.paperPolicyDecisions.find(decision => decision.evidence.reasonCode === "RESERVE_PROTECTION_BLOCKED");
    expect(denied?.outcome).toBe("REJECTED");
    const evidence = denied!.evidence.reserveProtection!;
    const allocations = await profitRows(f.policy.financialAccountId);
    expect(allocations).toHaveLength(1);
    expect(evidence.protectedReserveMinor).toBe(allocations[0]!.protected_reserve_minor);
    expect(BigInt(evidence.protectedReserveMinor!)).toBeGreaterThan(0n);
    expect(BigInt(evidence.buyingPowerMinor)).toBe(BigInt(evidence.ledgerCashMinor) - BigInt(evidence.protectedReserveMinor!));
    expect(BigInt(evidence.orderDebitMinor)).toBeGreaterThan(BigInt(evidence.buyingPowerMinor));
    expect(BigInt(evidence.orderDebitMinor)).toBeLessThanOrEqual(BigInt(evidence.ledgerCashMinor));
    expect(result.journals.map(journal => journal.type)).toEqual(["VIRTUAL_DEPOSIT", "SIMULATED_BUY_SETTLEMENT", "SIMULATED_SELL_SETTLEMENT"]);
    expect(result.endingState.nav).toBe(evidence.ledgerCashMinor);
    const before = await counts(f.policy.financialAccountId);
    const restarted = new StandingPaperPolicyRepository(testUrl!); repositories.push(restarted);
    const replay = () => restarted.run(f.policy.policyId, round, prices, "reserve-round");
    expect(await Promise.all([replay(), replay()])).toEqual([result, result]);
    expect(await counts(f.policy.financialAccountId)).toEqual(before);
    expect(await profitRows(f.policy.financialAccountId)).toEqual(allocations);
    await sql.begin(async tx => {
      await tx`set local session_replication_role = replica`;
      await tx`delete from public.standing_paper_profit_allocations where policy_id=${f.policy.policyId}`;
    });
    await expect(replay()).rejects.toThrow("PAPER_PROFIT_ALLOCATION_HISTORY_MISMATCH");
    await expect(restarted.recordProfitAllocationOwned(f.ownerId, f.policy.policyId)).rejects.toThrow("PAPER_PROFIT_ALLOCATION_HISTORY_MISMATCH");
    const nextRound = { ...round, contributionEvents: [], startAt: stamp(12), endAt: stamp(12), strategyEvaluationTimestamps: [stamp(12)] };
    await expect(restarted.run(f.policy.policyId, nextRound, pricesAt(stamp(12)), "reserve-next"))
      .rejects.toThrow("PAPER_PROFIT_ALLOCATION_HISTORY_MISMATCH");
    expect(await counts(f.policy.financialAccountId)).toEqual(before);
  });

  it.skipIf(preCycleMode || preProfitMode)("rolls back profit terms and policy activation together after an injected transition failure", async () => {
    const f = await profitDraft();
    await sql.unsafe(`create function public.reject_profit_activation_test() returns trigger language plpgsql as $$ begin
      if new.policy_id = '${f.policy.policyId}' and new.action='ACTIVATE' then raise exception 'PROFIT_ACTIVATION_ROLLBACK'; end if; return new; end $$`);
    await sql`create trigger reject_profit_activation_test before insert on public.standing_paper_policy_transitions for each row execute function public.reject_profit_activation_test()`;
    try { await expect(approveProfit(f)).rejects.toThrow("PROFIT_ACTIVATION_ROLLBACK"); }
    finally { await sql`drop trigger reject_profit_activation_test on public.standing_paper_policy_transitions`; await sql`drop function public.reject_profit_activation_test()`; }
    expect((await f.repository.getPolicy(f.policy.policyId))?.status).toBe("DRAFT");
    expect(await sql`select * from public.standing_paper_profit_terms where policy_id=${f.policy.policyId}`).toHaveLength(0);
    expect(await sql`select * from public.standing_paper_policy_transitions where policy_id=${f.policy.policyId}`).toHaveLength(1);
    await approveProfit(f);
  });

  it.skipIf(preCycleMode || preProfitMode)("rolls back sale ledger checkpoint and profit recording together after an allocation failure", async () => {
    const f = await profitDraft(); await approveProfit(f);
    await expect(profitWorker(f, 1)).resolves.toMatchObject({ status: "COMPLETED" });
    const before = await counts(f.policy.financialAccountId);
    const checkpoint = await sql`select state_json, last_run_id from public.standing_paper_policies where policy_id=${f.policy.policyId}`;
    await sql.unsafe(`create function public.reject_profit_allocation_test() returns trigger language plpgsql as $$ begin
      if new.policy_id='${f.policy.policyId}' then raise exception 'PROFIT_ALLOCATION_ROLLBACK'; end if; return new; end $$`);
    await sql`create trigger reject_profit_allocation_test before insert on public.standing_paper_profit_allocations for each row execute function public.reject_profit_allocation_test()`;
    try { await expect(profitWorker(f, 1)).rejects.toThrow("PAPER_WORKER_FAILED:PROFIT_ALLOCATION_ROLLBACK"); }
    finally { await sql`drop trigger reject_profit_allocation_test on public.standing_paper_profit_allocations`; await sql`drop function public.reject_profit_allocation_test()`; }
    expect(await counts(f.policy.financialAccountId)).toEqual(before);
    expect(await profitRows(f.policy.financialAccountId)).toHaveLength(0);
    expect(await sql`select state_json, last_run_id from public.standing_paper_policies where policy_id=${f.policy.policyId}`).toEqual(checkpoint);
    await expect(profitWorker(f, 2)).resolves.toMatchObject({ status: "COMPLETED" });
    expect(await profitRows(f.policy.financialAccountId)).toHaveLength(2);
  });

  it.skipIf(preCycleMode || preProfitMode)("rejects tampered durable profit allocation on record replay and hosted preflight", async () => {
    const f = await profitDraft(); await approveProfit(f);
    await expect(profitWorker(f, 3)).resolves.toMatchObject({ status: "COMPLETED" });
    const original = await sql`select allocation_json from public.standing_paper_profit_allocations where policy_id=${f.policy.policyId} and sequence=2`;
    await sql.begin(async tx => {
      await tx`set local session_replication_role=replica`;
      await tx`update public.standing_paper_profit_allocations set allocation_json='{}'::jsonb where policy_id=${f.policy.policyId} and sequence=2`;
    });
    const before = await counts(f.policy.financialAccountId);
    await expect(f.repository.recordProfitAllocationOwned(f.ownerId, f.policy.policyId)).rejects.toThrow("PAPER_PROFIT_ALLOCATION_HISTORY_MISMATCH");
    await expect(f.repository.validateWorkerTarget(f.policy.policyId, f.policy.financialAccountId, 6_646n)).rejects.toThrow("PAPER_PROFIT_ALLOCATION_HISTORY_MISMATCH");
    expect(await counts(f.policy.financialAccountId)).toEqual(before);
    await sql.begin(async tx => { await tx`set local session_replication_role=replica`; await tx`update public.standing_paper_profit_allocations set allocation_json=${tx.json(original[0]!.allocation_json as never)} where policy_id=${f.policy.policyId} and sequence=2`; });
    expect((await f.repository.recordProfitAllocationOwned(f.ownerId, f.policy.policyId)).protectedReserveMinor).toBe(150n);
    await sql.begin(async tx => { await tx`set local session_replication_role=replica`; await tx`delete from public.standing_paper_profit_allocations where policy_id=${f.policy.policyId} and sequence=1`; });
    await expect(f.repository.recordProfitAllocationOwned(f.ownerId, f.policy.policyId)).rejects.toThrow("PAPER_PROFIT_ALLOCATION_HISTORY_MISMATCH");
    expect(await profitRows(f.policy.financialAccountId)).toHaveLength(1);
  });

  it.skipIf(preCycleMode || preProfitMode)("status reports corrupt and incomplete profit history unavailable without repairing allocations", async () => {
    const f = await profitDraft(); await approveProfit(f);
    await expect(profitWorker(f, 3)).resolves.toMatchObject({ status: "COMPLETED", roundsCompleted: 3 });
    const originalRows = await sql`select * from public.standing_paper_profit_allocations where policy_id=${f.policy.policyId} order by sequence`;
    expect(originalRows).toHaveLength(2);
    const originalFinalAllocation = originalRows.find(row => String(row.sequence) === "2")!;

    await sql.begin(async tx => {
      await tx`set local session_replication_role=replica`;
      await tx`update public.standing_paper_profit_allocations set allocation_json='{}'::jsonb where policy_id=${f.policy.policyId} and sequence=2`;
    });
    const tamperedSnapshot = await sql`select * from public.standing_paper_profit_allocations where policy_id=${f.policy.policyId} order by sequence`;
    const tamperedStatus = await f.repository.loadOwnedStatus(f.ownerId);
    const tamperedSummary = tamperedStatus.policies.find(policy => policy.policyId === f.policy.policyId)?.profitSummary;
    expect(tamperedSummary).toMatchObject({ status: "UNAVAILABLE", netRealizedPnlMinor: null, reinvestmentMinor: null, reserveMinor: null,
      recoveredLossMinor: null, lossRecoveryMinor: null, ledgerCashMinor: null, cashCoverageMinor: null, reserveShortfallMinor: null });
    expect(await sql`select * from public.standing_paper_profit_allocations where policy_id=${f.policy.policyId} order by sequence`).toEqual(tamperedSnapshot);

    await sql.begin(async tx => {
      await tx`set local session_replication_role=replica`;
      await tx`update public.standing_paper_profit_allocations set allocation_json=${tx.json(originalFinalAllocation.allocation_json as never)} where policy_id=${f.policy.policyId} and sequence=2`;
    });
    await sql.begin(async tx => {
      await tx`set local session_replication_role=replica`;
      await tx`delete from public.standing_paper_profit_allocations where policy_id=${f.policy.policyId} and sequence=2`;
    });
    const missingTailSnapshot = await sql`select * from public.standing_paper_profit_allocations where policy_id=${f.policy.policyId} order by sequence`;
    expect(missingTailSnapshot).toHaveLength(1);
    const missingTailStatus = await f.repository.loadOwnedStatus(f.ownerId);
    expect(missingTailStatus.policies.find(policy => policy.policyId === f.policy.policyId)?.profitSummary).toMatchObject({
      status: "UNAVAILABLE", netRealizedPnlMinor: null, reinvestmentMinor: null, reserveMinor: null,
      recoveredLossMinor: null, lossRecoveryMinor: null, ledgerCashMinor: null, cashCoverageMinor: null, reserveShortfallMinor: null,
    });
    expect(await sql`select * from public.standing_paper_profit_allocations where policy_id=${f.policy.policyId} order by sequence`).toEqual(missingTailSnapshot);
  });

  it.skipIf(preCycleMode || preProfitMode)("grants only owner scoped reads of immutable record only profit material", async () => {
    const f = await profitDraft(); await approveProfit(f);
    await expect(profitWorker(f, 3)).resolves.toMatchObject({ status: "COMPLETED" });
    for (const [actor, expected] of [[f.ownerId, "2"], [randomUUID(), "0"]]) {
      await sql.begin(async tx => {
        await tx`set local role authenticated`;
        await tx`select set_config('request.jwt.claim.sub', ${actor!}, true)`;
        const rows = await tx`select count(*)::text as count from public.standing_paper_profit_allocations where policy_id=${f.policy.policyId}`;
        expect(rows[0]!.count).toBe(expected);
        const terms = await tx`select count(*)::text as count from public.standing_paper_profit_terms where policy_id=${f.policy.policyId}`;
        expect(terms[0]!.count).toBe(expected === "2" ? "1" : "0");
      });
    }
    await expect(sql`delete from public.standing_paper_profit_allocations where policy_id=${f.policy.policyId}`).rejects.toThrow("append-only");
    const privileges = await sql`select has_table_privilege('authenticated','public.standing_paper_profit_allocations','INSERT') as can_insert,
      has_table_privilege('anon','public.standing_paper_profit_allocations','SELECT') as anon_select`;
    expect(privileges).toEqual([{ can_insert: false, anon_select: false }]);
  });

  it("creates one owned empty PAPER/NOK account under concurrent requests without deposits or policy writes", async () => {
    const ownerId = randomUUID();
    await sql`insert into auth.users (id) values (${ownerId})`;
    const first = new PostgresFinancialRepository(testUrl!, { ssl: false }); accountRepositories.push(first);
    const second = new PostgresFinancialRepository(testUrl!, { ssl: false }); accountRepositories.push(second);
    const [left, right] = await Promise.all([first.createOwnedPaperAccount(ownerId), second.createOwnedPaperAccount(ownerId)]);
    expect(left).toEqual(right);
    expect(left).toMatchObject({ ownerId, mode: "PAPER", baseCurrencyCode: "NOK", status: "ACTIVE" });
    const persisted = await sql<{ owner_id: string; mode: string; base_currency_code: string; status: string; ledger_accounts: string; ledger_transactions: string; policies: string }[]>`
      select a.owner_id, a.mode, a.base_currency_code, a.status,
        (select count(*)::text from public.ledger_accounts la where la.financial_account_id=a.id) ledger_accounts,
        (select count(*)::text from public.ledger_transactions lt where lt.financial_account_id=a.id) ledger_transactions,
        (select count(*)::text from public.standing_paper_policies p where p.financial_account_id=a.id) policies
      from public.financial_accounts a where a.id=${left.id}
    `;
    expect(persisted).toEqual([{ owner_id: ownerId, mode: "PAPER", base_currency_code: "NOK", status: "ACTIVE", ledger_accounts: "2", ledger_transactions: "0", policies: "0" }]);
    await expect(first.createOwnedPaperAccount("123e4567-e89b-42d3-a456-426614174099")).rejects.toThrow();
    const accountCount = await sql<{ count: string }[]>`select count(*)::text as count from public.financial_accounts where owner_id=${ownerId} and mode='PAPER'`;
    expect(accountCount[0]!.count).toBe("1");
  });

  it("creates a second owned account after policy attachment through both repository and authenticated POST route", async () => {
    const ownerId = randomUUID();
    await sql`insert into auth.users (id) values (${ownerId})`;
    const directRepository = new PostgresFinancialRepository(testUrl!, { ssl: false }); accountRepositories.push(directRepository);
    const first = await directRepository.createOwnedPaperAccount(ownerId);
    const policyRepository = new StandingPaperPolicyRepository(testUrl!); repositories.push(policyRepository);
    const policy = ownedDraft(first.id, "account-create-route-repro");
    await policyRepository.create(policy);

    const directSecond = await directRepository.createOwnedPaperAccount(ownerId);
    expect(directSecond.id).not.toBe(first.id);
    expect((await directRepository.createOwnedPaperAccount(ownerId)).id).toBe(directSecond.id);

    const previousDatabaseUrl = process.env.DATABASE_URL;
    const routeDatabaseUrl = new URL(testUrl!);
    routeDatabaseUrl.searchParams.set("sslmode", "disable");
    process.env.DATABASE_URL = routeDatabaseUrl.toString();
    paperAccountRouteSession.getCurrentUser.mockResolvedValue({ id: ownerId, email: "fixture@example.test", role: null });
    const makeRequest = () => new Request("http://localhost/api/dashboard/paper-policies/accounts", {
      method: "POST",
      headers: { Origin: "http://localhost", "Content-Type": "application/json", "Sec-Fetch-Site": "same-origin" },
      body: "{}",
    });
    let capturedDatabaseFailure: { name?: string; code?: string; schema_name?: string; table_name?: string; constraint_name?: string; routine?: string; operation: string } | undefined;
    const actualCreateOwnedPaperAccount = PostgresFinancialRepository.prototype.createOwnedPaperAccount;
    const routeRepositoryMethod = vi.spyOn(PostgresFinancialRepository.prototype, "createOwnedPaperAccount").mockImplementation(async function (this: PostgresFinancialRepository, currentOwnerId) {
      try { return await actualCreateOwnedPaperAccount.call(this, currentOwnerId); }
      catch (error) {
        const databaseError = error as { name?: string; code?: string; query?: string; schema_name?: string; table_name?: string; constraint_name?: string; routine?: string };
        const query = databaseError.query?.toLowerCase() ?? "";
        capturedDatabaseFailure = {
          name: databaseError.name,
          code: databaseError.code,
          schema_name: databaseError.schema_name,
          table_name: databaseError.table_name,
          constraint_name: databaseError.constraint_name,
          routine: databaseError.routine,
          operation: query.includes("pg_advisory_xact_lock") ? "acquire_owner_advisory_lock"
            : query.includes("insert into public.profiles") ? "insert_owner_profile"
              : query.includes("insert into public.financial_accounts") ? "insert_paper_account"
                : query.includes("from public.financial_accounts") ? "select_eligible_paper_account"
                  : query ? "createOwnedPaperAccount_statement_unclassified" : "open_database_connection_or_tls_handshake",
        };
        throw error;
      }
    });
    try {
      routeRepository = getPostgresFinancialRepository();
      expect(routeRepository).toBeDefined();
      expect(new URL(process.env.DATABASE_URL!).hostname).toBe(new URL(testUrl!).hostname);
      expect(new URL(process.env.DATABASE_URL!).port).toBe(new URL(testUrl!).port);
      expect(new URL(process.env.DATABASE_URL!).pathname).toBe(new URL(testUrl!).pathname);
      expect(new URL(process.env.DATABASE_URL!).username).toBe(new URL(testUrl!).username);

      const response = await createPaperAccountRoute(makeRequest());
      const firstRouteResult = await response.json();
      if (response.status !== 201) {
        console.error("paper_account_create_route_reproduction_failed", {
          operation: capturedDatabaseFailure?.operation ?? "route_repository_call",
          sqlState: capturedDatabaseFailure?.code ?? "not-captured",
          schema: capturedDatabaseFailure?.schema_name,
          table: capturedDatabaseFailure?.table_name,
          constraint: capturedDatabaseFailure?.constraint_name,
          routine: capturedDatabaseFailure?.routine,
          clientError: firstRouteResult,
        });
      }
      expect(response.status, JSON.stringify({ operation: capturedDatabaseFailure?.operation, databaseErrorName: capturedDatabaseFailure?.name, driverOrSqlStateCode: capturedDatabaseFailure?.code })).toBe(201);
      expect(firstRouteResult).toEqual({ financialAccountId: directSecond.id, mode: "PAPER", baseCurrencyCode: "NOK", status: "ACTIVE" });

      const repeatedResponses = await Promise.all([createPaperAccountRoute(makeRequest()), createPaperAccountRoute(makeRequest())]);
      expect(repeatedResponses.map(response => response.status)).toEqual([201, 201]);
      expect(await Promise.all(repeatedResponses.map(response => response.json()))).toEqual([firstRouteResult, firstRouteResult]);

      const otherOwnerId = randomUUID();
      await sql`insert into auth.users (id) values (${otherOwnerId})`;
      paperAccountRouteSession.getCurrentUser.mockResolvedValue({ id: otherOwnerId, email: "other-fixture@example.test", role: null });
      const otherOwnerResponse = await createPaperAccountRoute(makeRequest());
      expect(otherOwnerResponse.status).toBe(201);
      const otherOwnerResult = await otherOwnerResponse.json();
      expect(otherOwnerResult.financialAccountId).not.toBe(firstRouteResult.financialAccountId);
      const otherOwnerRows = await sql<{ count: string; owner_ids: string[] }[]>`
        select count(*)::text as count, array_agg(owner_id::text) as owner_ids from public.financial_accounts where owner_id=${otherOwnerId} and mode='PAPER'
      `;
      expect(otherOwnerRows).toEqual([{ count: "1", owner_ids: [otherOwnerId] }]);

      const persisted = await sql<{ owner_id: string; mode: string; base_currency_code: string; status: string; ledger_transactions: string; policies: string }[]>`
        select a.owner_id, a.mode, a.base_currency_code, a.status,
          (select count(*)::text from public.ledger_transactions lt where lt.financial_account_id=a.id) ledger_transactions,
          (select count(*)::text from public.standing_paper_policies p where p.financial_account_id=a.id) policies
        from public.financial_accounts a where a.owner_id=${ownerId} and a.mode='PAPER' order by a.id
      `;
      expect(persisted).toHaveLength(2);
      expect(persisted.map(row => row.owner_id)).toEqual([ownerId, ownerId]);
      expect(persisted.map(row => row.mode)).toEqual(["PAPER", "PAPER"]);
      expect(persisted.map(row => row.base_currency_code)).toEqual(["NOK", "NOK"]);
      expect(persisted.map(row => row.status)).toEqual(["ACTIVE", "ACTIVE"]);
      expect(persisted.map(row => row.ledger_transactions).sort()).toEqual(["0", "0"]);
      expect(persisted.map(row => row.policies).sort()).toEqual(["0", "1"]);
    } finally {
      routeRepositoryMethod.mockRestore();
      if (previousDatabaseUrl === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = previousDatabaseUrl;
    }
  });

  it("continues one account across runner instances; replay and concurrent budget use stay idempotent", async () => {
    const f = await setup("continue", 110_000n);
    const at1 = stamp(10); const at2 = stamp(11); const p = pricesAt(stamp(9));
    const first = await f.repository.run(f.policy.policyId, config("deposit-a", at1), p, "round-a");
    const secondRunner = new StandingPaperPolicyRepository(testUrl!); repositories.push(secondRunner);
    const second = await secondRunner.run(f.policy.policyId, config("deposit-b", at2), p, "round-b");
    expect(second.persistentState.netContributionsMinor).toBe(200_000n);
    expect(second.persistentState.ledger.length).toBeGreaterThan(first.persistentState.ledger.length);
    expect(await secondRunner.run(f.policy.policyId, config("deposit-b", at2), p, "round-b")).toEqual(second);
    await expect(secondRunner.run(f.policy.policyId, config("deposit-c", at2), p, "round-b")).rejects.toThrow("IDEMPOTENCY_KEY_REUSED_WITH_DIFFERENT_INPUT");
    const duplicateAttempts = await Promise.all([
      f.repository.run(f.policy.policyId, config("deposit-c", stamp(12)), p, "round-c"),
      secondRunner.run(f.policy.policyId, config("deposit-c", stamp(12)), p, "round-c"),
    ]);
    expect(duplicateAttempts[0]).toEqual(duplicateAttempts[1]);
    await expect(Promise.all([
      f.repository.run(f.policy.policyId, config("deposit-d", stamp(13)), p, "round-d"),
      secondRunner.run(f.policy.policyId, config("deposit-e", stamp(13)), p, "round-e"),
    ])).resolves.toHaveLength(2);
    const persisted = await sql<{ state: string }[]>`select state_json::text as state from public.standing_paper_policies where policy_id=${f.policy.policyId}`;
    const checkpoint = JSON.parse(persisted[0]!.state) as { committedCapitalMinor?: { value?: string } };
    if (!checkpoint.committedCapitalMinor) throw new Error(`PAPER_CHECKPOINT_SHAPE_INVALID: ${persisted[0]!.state}`);
    expect(BigInt(checkpoint.committedCapitalMinor?.value ?? "-1")).toBeGreaterThanOrEqual(0n);
    expect(BigInt(checkpoint.committedCapitalMinor!.value!)).toBeLessThanOrEqual(110_000n);
    const evidence = await counts(f.policy.financialAccountId);
    expect(Number(evidence.contributions)).toBe(5);
    expect(Number(evidence.fills)).toBeLessThanOrEqual(Number(evidence.decisions));
    expect(Number(evidence.journals)).toBe(Number(evidence.contributions) + Number(evidence.fills));
    expect(Number(evidence.journals)).toBe(Number(evidence.audits));
    const duplicates = await sql`select count(*)::text n from public.standing_paper_decisions where financial_account_id=${f.policy.financialAccountId} group by order_id having count(*) > 1`;
    expect(duplicates).toHaveLength(0);
  });

  it("keeps v1 status reads and worker rounds working without the cycle-v2 schema", async () => {
    const f = await setup("pre-cycle-v1-compatibility");
    const worker = new StandingPaperWorker(f.repository, { policyId: f.policy.policyId, workerId: "pre-cycle-v1-worker", maxRounds: 1 });
    await expect(worker.run()).resolves.toMatchObject({ status: "COMPLETED", roundsCompleted: 1 });
    const status = await f.repository.loadOwnedStatus(f.ownerId);
    expect(status.policies).toHaveLength(1);
    expect(status.policies[0]!.status).toBe("AVAILABLE");
    expect(status.policies[0]!.workerStatus).toBe("ENDED");
    const order = status.policies[0]!.decisions.find(item => item.outcome === "SIMULATED_FILLED")!;
    await expect(f.repository.loadOwnedDecisionDetail(f.ownerId, f.policy.policyId, order.orderId)).resolves.toMatchObject({
      fill: { side: "BUY", cashChangeMinor: expect.stringMatching(/^-/) },
      settlement: { type: "SIMULATED_BUY_SETTLEMENT", entries: expect.arrayContaining([expect.objectContaining({ code: "CASH" })]) },
      versions: { fifo: "fifo-cost-basis/v1" },
      risk: { maxOrderMinor: f.policy.maxOrderMinor.toString() },
    });
  });

  it.skipIf(!preCycleMode)("rejects cycle-v2 before heartbeat or writes when its migration is absent", async () => {
    const f = await setup("pre-cycle-v2-rejected");
    const before = await counts(f.policy.financialAccountId);
    const heartbeatBefore = await sql<{ n: string }[]>`select count(*)::text n from public.standing_paper_worker_heartbeats where policy_id=${f.policy.policyId}`;
    await sql`update public.standing_paper_policies set policy_json = jsonb_set(policy_json, '{cycleConfiguration}', '{"contractVersion":"standing-paper-cycle/v2","fifoCostBasisVersion":"fifo-cost-basis/v2","exitPolicy":{"version":"standing-paper-exit-policy/v1","stopLossBps":{"$type":"bigint","value":"2000"},"takeProfitBps":{"$type":"bigint","value":"1000"},"maxHoldingMs":432000000}}'::jsonb, true) where policy_id=${f.policy.policyId}`;
    await expect(new StandingPaperWorker(f.repository, {
      policyId: f.policy.policyId, workerId: "pre-cycle-v2-worker", expectedAccountId: f.policy.financialAccountId,
      expectedOwnerId: f.ownerId, maxRounds: 1, initialCapitalMinor: 20_000n,
    }).run()).rejects.toThrow("PAPER_CYCLE_V2_SCHEMA_REQUIRED");
    expect(await counts(f.policy.financialAccountId)).toEqual(before);
    const heartbeatAfter = await sql<{ n: string }[]>`select count(*)::text n from public.standing_paper_worker_heartbeats where policy_id=${f.policy.policyId}`;
    expect(heartbeatAfter).toEqual(heartbeatBefore);
  });

  it.skipIf(!preCycleMode)("uses the snapshotted cycle version for a run waiting on the policy lock", async () => {
    const f = await setup("pre-cycle-config-snapshot");
    const before = await counts(f.policy.financialAccountId);
    const mutableConfig: { -readonly [K in keyof Omit<BacktestRunConfig, "standingPaperPolicy">]: Omit<BacktestRunConfig, "standingPaperPolicy">[K] } = {
      ...config("snapshot-v1", stamp(10)),
    };
    let runnerOutcome!: Promise<
      | { status: "resolved"; result: BacktestResult }
      | { status: "rejected"; error: unknown }
    >;
    let reachedPolicyLock = false;
    await sql.begin(async tx => {
      const locked = await tx<{ policy_id: string }[]>`select policy_id from public.standing_paper_policies where policy_id=${f.policy.policyId} for update`;
      expect(locked).toHaveLength(1);
      runnerOutcome = f.repository.run(f.policy.policyId, mutableConfig, pricesAt(stamp(9)), "snapshot-v1-lock-race").then(
        result => ({ status: "resolved" as const, result }),
        error => ({ status: "rejected" as const, error }),
      );
      const deadline = Date.now() + 10_000;
      while (Date.now() < deadline) {
        const waiters = await tx<{ pid: number }[]>`
          select waiter.pid
          from pg_stat_activity waiter
          where waiter.datname=current_database()
            and waiter.wait_event_type='Lock'
            and waiter.query ilike '%standing_paper_policies%'
            and pg_blocking_pids(waiter.pid) @> array[pg_backend_pid()]
        `;
        if (waiters.length > 0) { reachedPolicyLock = true; break; }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(reachedPolicyLock).toBe(true);
      mutableConfig.paperCycleContractVersion = PAPER_CYCLE_CONTRACT_VERSION;
    });

    const outcome = await runnerOutcome;
    expect(outcome.status).toBe("resolved");
    if (outcome.status === "rejected") throw outcome.error;
    expect(outcome.result.config.paperCycleContractVersion).toBeUndefined();
    expect(outcome.result.paperCycleDecisions).toBeUndefined();
    expect(outcome.result.executions.length).toBeGreaterThan(0);
    const persisted = await sql<{ result_json: BacktestResult }[]>`
      select result_json from public.standing_paper_runs where policy_id=${f.policy.policyId} and idempotency_key='snapshot-v1-lock-race'
    `;
    expect(persisted).toHaveLength(1);
    expect(persisted[0]!.result_json.config.paperCycleContractVersion).toBeUndefined();
    const after = await counts(f.policy.financialAccountId);
    expect(Number(after.fills) - Number(before.fills)).toBe(outcome.result.executions.length);
    expect(Number(after.runs) - Number(before.runs)).toBe(1);
  });

  it("creates only one DRAFT under concurrent owner requests and requires fresh confirmation to activate", async () => {
    const { ownerId, financialAccountId } = await ownedAccount();
    const firstRepo = new StandingPaperPolicyRepository(testUrl!); repositories.push(firstRepo);
    const secondRepo = new StandingPaperPolicyRepository(testUrl!); repositories.push(secondRepo);
    const firstPolicy = ownedDraft(financialAccountId, "concurrent-create");
    const secondPolicy = ownedDraft(financialAccountId, "concurrent-create");
    const outcomes = await Promise.allSettled([firstRepo.createOwnedDraft(ownerId, firstPolicy), secondRepo.createOwnedDraft(ownerId, secondPolicy)]);
    expect(outcomes.filter(item => item.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find(item => item.status === "rejected") as PromiseRejectedResult;
    expect(rejected.reason).toHaveProperty("message", "PAPER_ACCOUNT_ALREADY_HAS_POLICY");
    const persisted = await sql<{ status: string; n: string }[]>`select status, (select count(*)::text from public.standing_paper_policy_transitions t where t.policy_id=p.policy_id) n from public.standing_paper_policies p where financial_account_id=${financialAccountId}`;
    expect(persisted).toHaveLength(1);
    expect(persisted[0]).toMatchObject({ status: "DRAFT", n: "1" });

    const actualPolicy = (await firstRepo.getPolicy(firstPolicy.policyId) ?? await firstRepo.getPolicy(secondPolicy.policyId));
    if (!actualPolicy) throw new Error("PAPER_TEST_CREATED_POLICY_NOT_FOUND");
    const hash = standingPaperActivationConfirmationHash(actualPolicy);
    await expect(secondRepo.activateOwnedDraft(randomUUID(), actualPolicy.policyId, hash)).rejects.toThrow("PAPER_POLICY_NOT_FOUND");
    await expect(firstRepo.activateOwnedDraft(ownerId, actualPolicy.policyId, "0".repeat(64))).rejects.toThrow("PAPER_POLICY_STALE_CONFIRMATION");
    const beforeTransitions = await sql<{ n: string }[]>`select count(*)::text n from public.standing_paper_policy_transitions where policy_id=${actualPolicy.policyId}`;
    const activationAttempts = await Promise.allSettled([
      firstRepo.activateOwnedDraft(ownerId, actualPolicy.policyId, hash),
      secondRepo.activateOwnedDraft(ownerId, actualPolicy.policyId, hash),
    ]);
    expect(activationAttempts.filter(item => item.status === "fulfilled")).toHaveLength(1);
    const activationRejected = activationAttempts.find(item => item.status === "rejected") as PromiseRejectedResult;
    expect(activationRejected.reason).toHaveProperty("message", "PAPER_POLICY_STALE_STATUS");
    expect((await firstRepo.getPolicy(actualPolicy.policyId))?.status).toBe("ACTIVE");
    await expect(firstRepo.activateOwnedDraft(ownerId, actualPolicy.policyId, hash)).rejects.toThrow("PAPER_POLICY_STALE_STATUS");
    const afterTransitions = await sql<{ n: string }[]>`select count(*)::text n from public.standing_paper_policy_transitions where policy_id=${actualPolicy.policyId}`;
    expect(Number(afterTransitions[0]!.n)).toBe(Number(beforeTransitions[0]!.n) + 1);
  });

  it("rejects activation when persisted cycle-v2 limits change after the owner reviewed them", async () => {
    const { ownerId, financialAccountId } = await ownedAccount();
    const repository = new StandingPaperPolicyRepository(testUrl!); repositories.push(repository);
    const draft = { ...ownedDraft(financialAccountId, "cycle-confirmation"), cycleConfiguration: {
      contractVersion: PAPER_CYCLE_CONTRACT_VERSION, fifoCostBasisVersion: PAPER_CYCLE_FIFO_COST_BASIS_VERSION,
      exitPolicy: { version: STANDING_PAPER_EXIT_POLICY_VERSION, stopLossBps: 2_000n, takeProfitBps: 1_000n, maxHoldingMs: 432_000_000 },
    } } as StandingPaperPolicy;
    await repository.createOwnedDraft(ownerId, draft);
    const reviewedHash = standingPaperActivationConfirmationHash(draft);
    await sql`update public.standing_paper_policies set policy_json = jsonb_set(policy_json, '{cycleConfiguration,exitPolicy,stopLossBps}', '{"$type":"bigint","value":"2500"}'::jsonb, true) where policy_id=${draft.policyId}`;
    const before = await sql<{ count: string }[]>`select count(*)::text as count from public.standing_paper_policy_transitions where policy_id=${draft.policyId}`;
    await expect(repository.activateOwnedDraft(ownerId, draft.policyId, reviewedHash)).rejects.toThrow("PAPER_POLICY_STALE_CONFIRMATION");
    const after = await sql<{ count: string; status: string }[]>`select (select count(*)::text from public.standing_paper_policy_transitions where policy_id=${draft.policyId}) as count, status from public.standing_paper_policies where policy_id=${draft.policyId}`;
    expect(after[0]).toEqual({ count: before[0]!.count, status: "DRAFT" });
  });

  it("rejects existing ledger activity and foreign ownership without inserting policy history", async () => {
    const { ownerId, financialAccountId } = await ownedAccount();
    await addExternalPosting(financialAccountId);
    const repository = new StandingPaperPolicyRepository(testUrl!); repositories.push(repository);
    const policy = ownedDraft(financialAccountId, "not-empty");
    await expect(repository.createOwnedDraft(ownerId, policy)).rejects.toThrow("PAPER_ACCOUNT_NOT_EMPTY_AT_POLICY_CREATION");
    await expect(repository.createOwnedDraft(randomUUID(), ownedDraft(financialAccountId, "wrong-owner"))).rejects.toThrow("PAPER_ACCOUNT_NOT_FOUND");
    const rows = await sql<{ policies: string; transitions: string }[]>`select (select count(*)::text from public.standing_paper_policies where financial_account_id=${financialAccountId}) policies, (select count(*)::text from public.standing_paper_policy_transitions where financial_account_id=${financialAccountId}) transitions`;
    expect(rows[0]).toEqual({ policies: "0", transitions: "0" });
  });

  it("rejects a pre-existing account ledger and an external ledger change between rounds", async () => {
    const financialAccountId = await account();
    await addExternalPosting(financialAccountId);
    const policy: StandingPaperPolicy = { policyId: `preexisting-${randomUUID()}`, version: "standing-paper-policy/v1", identity: "synthetic-preexisting", mode: "PAPER_ONLY", status: "DRAFT", financialAccountId, allowedInstrumentIds: FIXTURE_ASSETS.map(asset => asset.assetId), capitalBudgetMinor: 1_000_000n, maxOrderMinor: 1_000_000n, maxPositionMinor: 1_000_000n, maxGrossExposureMinor: 1_000_000n, maxLossMinor: 1_000_000n, maxPriceAgeMs: 604_800_000 };
    const repository = new StandingPaperPolicyRepository(testUrl!); repositories.push(repository);
    await expect(repository.create(policy)).rejects.toThrow("PAPER_ACCOUNT_NOT_EMPTY_AT_POLICY_CREATION");

    const f = await setup("external-change");
    await f.repository.run(f.policy.policyId, config("seed", stamp(10)), pricesAt(stamp(9)), "external-first");
    await addExternalPosting(f.policy.financialAccountId);
    const before = await counts(f.policy.financialAccountId);
    await expect(f.repository.run(f.policy.policyId, config("next", stamp(11)), pricesAt(stamp(9)), "external-second")).rejects.toThrow("PAPER_LEDGER_CHECKPOINT_MISMATCH");
    expect(await counts(f.policy.financialAccountId)).toEqual(before);
  });

  it("rechecks account eligibility after waiting for the locked account row", async () => {
    const f = await setup("account-status-race");
    await f.repository.run(f.policy.policyId, config("status-seed", stamp(10)), pricesAt(stamp(9)), "status-seed");
    const baselineCounts = await counts(f.policy.financialAccountId);
    const baselineCheckpoint = await sql<{ state_json: unknown; last_run_id: string | null }[]>`select state_json, last_run_id from public.standing_paper_policies where policy_id=${f.policy.policyId}`;

    let runnerOutcome: Promise<
      | { status: "resolved"; result: unknown }
      | { status: "rejected"; error: unknown }
    >;
    await sql.begin(async tx => {
      const accountRows = await tx<{ id: string }[]>`select id from public.financial_accounts where id=${f.policy.financialAccountId} for update`;
      expect(accountRows).toHaveLength(1);
      await tx`update public.financial_accounts set status='CLOSED' where id=${f.policy.financialAccountId}`;

      // This uses the repository's independent PostgreSQL connection. Do not
      // commit the account change until pg_stat_activity proves that run()
      // has reached and is waiting on the locked FinancialAccount row.
      runnerOutcome = f.repository.run(f.policy.policyId, config("status-after-close", stamp(11)), pricesAt(stamp(9)), "status-after-close").then(
        result => ({ status: "resolved" as const, result }),
        error => ({ status: "rejected" as const, error }),
      );
      const deadline = Date.now() + 10_000;
      let waitingOnAccount = false;
      while (Date.now() < deadline) {
        const waiters = await tx<{ pid: number; query: string }[]>`
          select waiter.pid, waiter.query
          from pg_stat_activity waiter
          where waiter.datname=current_database()
            and waiter.wait_event_type='Lock'
            and pg_blocking_pids(waiter.pid) @> array[pg_backend_pid()]
        `;
        if (waiters.length > 0) { waitingOnAccount = true; break; }
        await new Promise(resolve => setTimeout(resolve, 25));
      }
      expect(waitingOnAccount).toBe(true);
    });

    const outcome = await runnerOutcome!;
    expect(outcome.status).toBe("rejected");
    if (outcome.status === "rejected") expect(String(outcome.error)).toContain("STANDING_PAPER_ACCOUNT_NOT_RUNNABLE");
    expect(await counts(f.policy.financialAccountId)).toEqual(baselineCounts);
    const checkpointAfter = await sql<{ state_json: unknown; last_run_id: string | null }[]>`select state_json, last_run_id from public.standing_paper_policies where policy_id=${f.policy.policyId}`;
    expect(checkpointAfter).toEqual(baselineCheckpoint);
    await expect(f.repository.transition(f.policy.policyId, "PAUSE")).rejects.toThrow("STANDING_PAPER_ACCOUNT_NOT_RUNNABLE");
    expect(await counts(f.policy.financialAccountId)).toEqual(baselineCounts);
  }, 20_000);

  it("rejects malformed checkpoints without writing or resetting loss margin", async () => {
    const f = await setup("strict-checkpoint");
    await f.repository.run(f.policy.policyId, config("seed", stamp(10)), pricesAt(stamp(9)), "strict-seed");
    const original = await sql<{ state_json: unknown }[]>`select state_json from public.standing_paper_policies where policy_id=${f.policy.policyId}`;
    const state = original[0]!.state_json;
    const baseline = await counts(f.policy.financialAccountId);
    const cases: unknown[] = [{}, { ...(state as object), ledger: null }, { ...(state as object), acquisitions: null }, { ...(state as object), committedCapitalMinor: null }, { ...(state as object), adjustedEquityHighWaterMinor: null }, { ...(state as object), lastProcessedAt: "not-a-date" }];
    for (const corrupted of cases) {
      await sql`update public.standing_paper_policies set state_json=${JSON.stringify(corrupted)}::jsonb where policy_id=${f.policy.policyId}`;
      await expect(f.repository.run(f.policy.policyId, config(`invalid-${randomUUID()}`, stamp(11)), pricesAt(stamp(9)), `invalid-${randomUUID()}`)).rejects.toThrow("PAPER_CHECKPOINT_INVALID");
      expect(await counts(f.policy.financialAccountId)).toEqual(baseline);
      const unchanged = await sql<{ state_json: unknown }[]>`select state_json from public.standing_paper_policies where policy_id=${f.policy.policyId}`;
      const unchangedState = typeof unchanged[0]!.state_json === "string" ? JSON.parse(unchanged[0]!.state_json) as unknown : unchanged[0]!.state_json;
      expect(unchangedState).toEqual(corrupted);
    }
    await sql`update public.standing_paper_policies set state_json=${JSON.stringify(state)}::jsonb where policy_id=${f.policy.policyId}`;
    await f.repository.run(f.policy.policyId, config("after-restore", stamp(11)), pricesAt(stamp(9)), "strict-after-restore");
  });

  it("rollback after persistence writes leaves no partial settlement", async () => {
    const f = await setup("rollback");
    const repo = f.repository as unknown as { client: Sql };
    const client = repo.client;
    let injected = false;
    repo.client = new Proxy(client, { get(target, property, receiver) {
      if (property !== "begin") return Reflect.get(target, property, receiver);
      return (work: (tx: TransactionSql) => Promise<unknown>) => client.begin(async tx => { await work(tx); injected = true; throw new Error("CONTROLLED_PAPER_ROLLBACK"); });
    } });
    try { await expect(f.repository.run(f.policy.policyId, config("rollback-event", stamp(10)), pricesAt(stamp(9)), "rollback-key")).rejects.toThrow("CONTROLLED_PAPER_ROLLBACK"); }
    finally { repo.client = client; }
    expect(injected).toBe(true);
    expect(await counts(f.policy.financialAccountId)).toEqual({ runs: "0", contributions: "0", decisions: "0", fills: "0", journals: "0", audits: "0" });
    expect((await f.repository.run(f.policy.policyId, config("rollback-event", stamp(10)), pricesAt(stamp(9)), "rollback-key")).integrityStatus).toBe("CONSISTENT");
  });

  it("deposit and process restart preserve contribution-adjusted loss margin", async () => {
    const f = await setup("drawdown", 1_000_000n, 0n);
    const first = await f.repository.run(f.policy.policyId, config("seed", stamp(10)), pricesAt(stamp(9), 10_000n), "loss-first");
    const restart = new StandingPaperPolicyRepository(testUrl!); repositories.push(restart);
    const currentPrices = [...pricesAt(stamp(9), 5_000n), ...pricesAt(stamp(11), 5_000n)];
    const second = await restart.run(f.policy.policyId, config("new-deposit", stamp(12)), currentPrices, "loss-after-deposit");
    expect(second.persistentState.netContributionsMinor).toBe(200_000n);
    expect(second.persistentState.adjustedEquityHighWaterMinor).toBe(first.persistentState.adjustedEquityHighWaterMinor);
    expect(second.paperPolicyDecisions.length).toBeGreaterThan(0);
    expect(BigInt(second.paperPolicyDecisions[0]!.evidence.currentLossMinor)).toBeGreaterThan(0n);
    expect(second.paperPolicyDecisions.every(decision => decision.evidence.reasonCode === "LOSS_LIMIT_EXCEEDED")).toBe(true);
  });

  it("pause and stop block new rounds before orders are written", async () => {
    for (const status of ["PAUSED", "STOPPED"] as const) {
      const f = await setup(status.toLowerCase());
      if (status === "PAUSED") await f.repository.transition(f.policy.policyId, "PAUSE");
      else { await f.repository.transition(f.policy.policyId, "STOP"); }
      await expect(f.repository.run(f.policy.policyId, config(`${status}-event`, stamp(10)), pricesAt(stamp(9)), `${status}-key`)).rejects.toThrow("POLICY_NOT_ACTIVE");
      expect(await counts(f.policy.financialAccountId)).toEqual({ runs: "0", contributions: "0", decisions: "0", fills: "0", journals: "0", audits: "0" });
      const transitions = await sql<{ action: string; to_status: string }[]>`select action, to_status from public.standing_paper_policy_transitions where policy_id=${f.policy.policyId} order by occurred_at, id`;
      expect(transitions.map(row => [row.action, row.to_status])).toEqual([["INITIALIZE", "DRAFT"], ["ACTIVATE", "ACTIVE"], [status === "PAUSED" ? "PAUSE" : "STOP", status]]);
    }
  });

  it("enforces policy ownership, expected status, and one transition under double-click concurrency", async () => {
    const f = await setup("dashboard-transition-idempotency");
    const transitionCount = async () => (await sql<{ count: string }[]>`select count(*)::text as count from public.standing_paper_policy_transitions where policy_id=${f.policy.policyId}`)[0]!.count;
    const beforeInvalidActions = await transitionCount();
    for (const action of [["STOP"], {}, null, "UNKNOWN"]) {
      await expect(f.repository.transitionOwned(f.ownerId, f.policy.policyId, action as never, "ACTIVE")).rejects.toThrow("PAPER_POLICY_ACTION_INVALID");
      await expect(f.repository.transition(f.policy.policyId, action as never)).rejects.toThrow("PAPER_POLICY_ACTION_INVALID");
    }
    expect(await f.repository.getPolicy(f.policy.policyId)).toMatchObject({ status: "ACTIVE" });
    expect(await transitionCount()).toBe(beforeInvalidActions);

    await expect(f.repository.transitionOwned(randomUUID(), f.policy.policyId, "PAUSE", "ACTIVE")).rejects.toThrow("PAPER_POLICY_NOT_FOUND");
    await expect(f.repository.transitionOwned(f.ownerId, f.policy.policyId, "RESUME", "ACTIVE")).rejects.toThrow("PAPER_POLICY_TRANSITION_INVALID");
    const attempts = await Promise.allSettled([
      f.repository.transitionOwned(f.ownerId, f.policy.policyId, "PAUSE", "ACTIVE"),
      f.repository.transitionOwned(f.ownerId, f.policy.policyId, "PAUSE", "ACTIVE"),
    ]);
    expect(attempts.filter(item => item.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter(item => item.status === "rejected")).toHaveLength(1);
    const rejected = attempts.find(item => item.status === "rejected");
    expect(rejected?.status === "rejected" && rejected.reason).toMatchObject({ message: "PAPER_POLICY_STALE_STATUS" });
    expect((await f.repository.getPolicy(f.policy.policyId))?.status).toBe("PAUSED");

    await expect(f.repository.transitionOwned(f.ownerId, f.policy.policyId, "PAUSE", "ACTIVE")).rejects.toThrow("PAPER_POLICY_STALE_STATUS");
    await f.repository.transitionOwned(f.ownerId, f.policy.policyId, "RESUME", "PAUSED");
    await f.repository.transitionOwned(f.ownerId, f.policy.policyId, "STOP", "ACTIVE");
    await expect(f.repository.transitionOwned(f.ownerId, f.policy.policyId, "RESUME", "PAUSED")).rejects.toThrow("PAPER_POLICY_STALE_STATUS");
    const transitions = await sql<{ action: string; from_status: string | null; to_status: string }[]>`
      select action, from_status, to_status from public.standing_paper_policy_transitions where policy_id=${f.policy.policyId} order by occurred_at, id`;
    expect(transitions.map(row => [row.action, row.from_status, row.to_status])).toEqual([
      ["INITIALIZE", null, "DRAFT"], ["ACTIVATE", "DRAFT", "ACTIVE"], ["PAUSE", "ACTIVE", "PAUSED"],
      ["ACTIVATE", "PAUSED", "ACTIVE"], ["STOP", "ACTIVE", "STOPPED"],
    ]);
  });

  it("lets an in-flight worker round finish before pause or stop, then blocks the next round", async () => {
    for (const action of ["PAUSE", "STOP"] as const) {
      const f = await setup(`dashboard-transition-${action.toLowerCase()}`);
      const control = f.repository as unknown as { client: Sql };
      const original = control.client;
      let releaseRound!: () => void;
      let signalRoundReady!: () => void;
      const release = new Promise<void>(resolve => { releaseRound = resolve; });
      const roundReady = new Promise<void>(resolve => { signalRoundReady = resolve; });
      let held = false;
      control.client = new Proxy(original, { get(target, property, receiver) {
        if (property !== "begin") return Reflect.get(target, property, receiver);
        return (work: (tx: TransactionSql) => Promise<unknown>) => original.begin(async tx => {
          const result = await work(tx);
          if (!held) { held = true; signalRoundReady(); await release; }
          return result;
        });
      } });

      const worker = new StandingPaperWorker(f.repository, { policyId: f.policy.policyId, workerId: `transition-${action.toLowerCase()}`, maxRounds: 1 });
      const workerRun = worker.run();
      const applicationName = `paper-transition-${randomUUID().replaceAll("-", "").slice(0, 20)}`;
      const transitionUrl = new URL(testUrl!);
      transitionUrl.searchParams.set("application_name", applicationName);
      const transitionRepository = new StandingPaperPolicyRepository(transitionUrl.toString()); repositories.push(transitionRepository);
      let transitionSettled = false;
      try {
        await roundReady;
        expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "0", contributions: "0", decisions: "0", fills: "0", journals: "0", audits: "0" });
        const transition = transitionRepository.transitionOwned(f.ownerId, f.policy.policyId, action, "ACTIVE").finally(() => { transitionSettled = true; });
        let waitingOnLock = false;
        for (let attempt = 0; attempt < 200 && !waitingOnLock; attempt++) {
          const waiters = await sql<{ pid: number }[]>`select pid from pg_stat_activity where application_name=${applicationName} and wait_event_type='Lock' and state='active'`;
          waitingOnLock = waiters.length > 0;
          if (!waitingOnLock) await new Promise(resolve => setTimeout(resolve, 5));
        }
        expect(waitingOnLock).toBe(true);
        expect(transitionSettled).toBe(false);
        releaseRound();
        await expect(workerRun).resolves.toMatchObject({ status: "COMPLETED", roundsCompleted: 1 });
        await expect(transition).resolves.toMatchObject({ status: action === "PAUSE" ? "PAUSED" : "STOPPED" });
      } finally {
        releaseRound();
        control.client = original;
      }
      const before = await counts(f.policy.financialAccountId);
      await expect(f.repository.run(f.policy.policyId, config(`dashboard-next-${action}`, stamp(12)), pricesAt(stamp(11)), `${action}-next`)).rejects.toThrow("POLICY_NOT_ACTIVE");
      expect(await counts(f.policy.financialAccountId)).toEqual(before);
      expect(before.runs).toBe("1");
    }
  });

  it("resumes at the next durable round after process restart without replaying settlements", async () => {
    const f = await setup("worker-restart");
    const firstWorker = new StandingPaperWorker(f.repository, { policyId: f.policy.policyId, workerId: "restart-sequence", maxRounds: 2 });
    const first = await firstWorker.run();
    expect(first).toMatchObject({ status: "COMPLETED", roundsCompleted: 2 });
    expect(first.lastRoundIdentity, JSON.stringify(first)).toBe("standing-paper-worker/v1/restart-sequence/round/000000000001");
    expect(await f.repository.getNextWorkerRound(f.policy.policyId, "restart-sequence")).toBe(2);
    const restartRepository = new StandingPaperPolicyRepository(testUrl!); repositories.push(restartRepository);
    const resumed = await new StandingPaperWorker(restartRepository, { policyId: f.policy.policyId, workerId: "restart-sequence", maxRounds: 1 }).run();
    expect(resumed).toMatchObject({ status: "COMPLETED", roundsCompleted: 1 });
    expect(resumed.lastRoundIdentity).toBe("standing-paper-worker/v1/restart-sequence/round/000000000002");
    expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "3", contributions: "3" });
  });

  it("preflights the exact hosted target and rejects wrong account, policy, status, or capital without writes", async () => {
    const f = await setup("hosted-target-preflight", 20_000n);
    const before = await counts(f.policy.financialAccountId);
    await expect(f.repository.validateWorkerTarget("missing-hosted-policy", f.policy.financialAccountId, 20_000n)).rejects.toThrow("PAPER_WORKER_TARGET_NOT_FOUND");
    await expect(f.repository.validateWorkerTarget(f.policy.policyId, randomUUID(), 20_000n)).rejects.toThrow("PAPER_WORKER_ACCOUNT_MISMATCH");
    await expect(f.repository.validateWorkerTarget(f.policy.policyId, f.policy.financialAccountId, 20_001n)).rejects.toThrow("PAPER_WORKER_INITIAL_CAPITAL_EXCEEDS_BUDGET");
    const approvedTarget = await f.repository.validateWorkerTarget(f.policy.policyId, f.policy.financialAccountId, 20_000n);
    expect(approvedTarget).toMatchObject({ policy: { policyId: f.policy.policyId, status: "ACTIVE", mode: "PAPER_ONLY", capitalBudgetMinor: 20_000n }, ownerId: f.ownerId });
    await sql`update public.financial_accounts set mode='SIMULATION' where id=${f.policy.financialAccountId}`;
    await expect(f.repository.validateWorkerTarget(f.policy.policyId, f.policy.financialAccountId, 20_000n)).rejects.toThrow("PAPER_WORKER_ACCOUNT_NOT_RUNNABLE");
    await sql`update public.financial_accounts set mode='PAPER' where id=${f.policy.financialAccountId}`;
    await f.repository.transition(f.policy.policyId, "PAUSE");
    await expect(f.repository.validateWorkerTarget(f.policy.policyId, f.policy.financialAccountId, 20_000n)).rejects.toThrow("PAPER_WORKER_POLICY_NOT_ACTIVE");
    await expect(f.repository.startWorkerHeartbeat(f.policy.policyId, "stale-preflight", randomUUID(), approvedTarget.ownerId, { accountId: f.policy.financialAccountId, initialCapitalMinor: 20_000n })).rejects.toThrow("PAPER_WORKER_POLICY_NOT_ACTIVE");
    const heartbeatCount = await sql<{ count: string }[]>`select count(*)::text as count from public.standing_paper_worker_heartbeats where policy_id=${f.policy.policyId}`;
    expect(heartbeatCount[0]!.count).toBe("0");
    expect(await counts(f.policy.financialAccountId)).toEqual(before);
  });

  it("posts one policy-scoped 200 NOK initial contribution across hosted worker rounds and restart", async () => {
    const f = await setup("hosted-one-time-capital", 20_000n);
    const target = await f.repository.validateWorkerTarget(f.policy.policyId, f.policy.financialAccountId, 20_000n);
    const first = await new StandingPaperWorker(f.repository, {
      policyId: f.policy.policyId, expectedAccountId: f.policy.financialAccountId, expectedOwnerId: target.ownerId, workerId: "hosted-bounded", policyScopedRoundOrdinal: true, maxRounds: 1, initialCapitalMinor: 20_000n,
    }).run();
    expect(first.roundsCompleted).toBe(1);
    await expect(new StandingPaperWorker(f.repository, {
      policyId: f.policy.policyId, expectedAccountId: f.policy.financialAccountId, expectedOwnerId: target.ownerId, workerId: "hosted-bounded", policyScopedRoundOrdinal: true, maxRounds: 1, initialCapitalMinor: 19_000n,
    }).run()).rejects.toThrow("PAPER_WORKER_FAILED:PAPER_INITIAL_CAPITAL_CONFLICT");
    expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "1", contributions: "1" });
    const resumedRepository = new StandingPaperPolicyRepository(testUrl!); repositories.push(resumedRepository);
    const resumed = await new StandingPaperWorker(resumedRepository, {
      policyId: f.policy.policyId, expectedAccountId: f.policy.financialAccountId, expectedOwnerId: target.ownerId, workerId: "hosted-restarted", policyScopedRoundOrdinal: true, maxRounds: 2, roundIntervalMs: 1_000, initialCapitalMinor: 20_000n,
      waitForRoundInterval: async () => undefined,
    }).run();
    expect(resumed.roundsCompleted).toBe(2);
    expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "3", contributions: "1" });
    const persisted = await sql<{ capital_minor: string; evaluation_rounds: string; seeded_runs: string; filled_rounds: string }[]>`
      select
        (select coalesce(sum(case when le.direction='CREDIT' then le.amount_atoms else -le.amount_atoms end),0)::text
          from public.ledger_entries le join public.ledger_accounts la on la.id=le.ledger_account_id
          where la.financial_account_id=${f.policy.financialAccountId} and la.code='VIRTUAL_CONTRIBUTED_CAPITAL') as capital_minor,
        (select count(*)::text from public.standing_paper_runs r cross join lateral jsonb_array_elements_text(r.result_json->'config'->'strategyEvaluationTimestamps') t
          where r.policy_id=${f.policy.policyId}) as evaluation_rounds,
        (select count(*)::text from public.standing_paper_runs r cross join lateral jsonb_array_elements(r.result_json->'config'->'contributionEvents') e
          where r.policy_id=${f.policy.policyId} and e->>'eventId' like 'standing-paper-hosted-capital/v1/%') as seeded_runs,
        (select count(distinct f.run_id)::text from public.standing_paper_fills f where f.policy_id=${f.policy.policyId}) as filled_rounds
    `;
    expect(persisted[0]).toMatchObject({ capital_minor: "20000", seeded_runs: "1", evaluation_rounds: "3" });
    expect(Number(persisted[0]!.filled_rounds)).toBeLessThanOrEqual(3);
  });

  it("validates the durable initial-capital binding before replaying a later round", async () => {
    const f = await setup("hosted-capital-later-replay", 20_000n);
    const seed = hostedCapital(f.policy.policyId, "20000");
    const roundZeroAt = stamp(10);
    const roundOneAt = stamp(11);
    const prices = pricesAt(stamp(9));
    await f.repository.run(f.policy.policyId, hostedEvaluationConfig(f.policy.financialAccountId, roundZeroAt), prices, "standing-paper-worker/v1/hosted-policy/round/000000000000", { initialContribution: seed, expectedOwnerId: f.ownerId });
    const roundOneConfig = hostedEvaluationConfig(f.policy.financialAccountId, roundOneAt);
    const roundOneKey = "standing-paper-worker/v1/hosted-policy/round/000000000001";
    const completed = await f.repository.run(f.policy.policyId, roundOneConfig, prices, roundOneKey, { initialContribution: seed, expectedOwnerId: f.ownerId });
    expect(completed.config.contributionEvents).toHaveLength(0);
    const beforeReplay = await counts(f.policy.financialAccountId);

    await expect(f.repository.run(f.policy.policyId, roundOneConfig, prices, roundOneKey, {
      initialContribution: hostedCapital(f.policy.policyId, "19000"), expectedOwnerId: f.ownerId,
    })).rejects.toThrow("PAPER_INITIAL_CAPITAL_CONFLICT");
    await expect(f.repository.run(f.policy.policyId, roundOneConfig, prices, roundOneKey, { initialContribution: seed, expectedOwnerId: f.ownerId })).resolves.toEqual(completed);
    expect(await counts(f.policy.financialAccountId)).toEqual(beforeReplay);
  });

  it("serializes concurrent later-round replays with conflicting initial capital", async () => {
    const f = await setup("hosted-capital-conflicting-replay", 20_000n);
    const seed = hostedCapital(f.policy.policyId, "20000");
    const prices = pricesAt(stamp(9));
    await f.repository.run(f.policy.policyId, hostedEvaluationConfig(f.policy.financialAccountId, stamp(10)), prices, "standing-paper-worker/v1/hosted-policy/round/000000000000", { initialContribution: seed, expectedOwnerId: f.ownerId });
    const laterConfig = hostedEvaluationConfig(f.policy.financialAccountId, stamp(11));
    const laterKey = "standing-paper-worker/v1/hosted-policy/round/000000000001";
    const secondRepository = new StandingPaperPolicyRepository(testUrl!); repositories.push(secondRepository);
    const outcomes = await Promise.allSettled([
      f.repository.run(f.policy.policyId, laterConfig, prices, laterKey, { initialContribution: hostedCapital(f.policy.policyId, "19000"), expectedOwnerId: f.ownerId }),
      secondRepository.run(f.policy.policyId, laterConfig, prices, laterKey, { initialContribution: seed, expectedOwnerId: f.ownerId }),
    ]);
    expect(outcomes.filter(item => item.status === "fulfilled")).toHaveLength(1);
    const rejected = outcomes.find(item => item.status === "rejected");
    expect(rejected?.status).toBe("rejected");
    if (rejected?.status === "rejected") expect((rejected.reason as Error).message).toBe("PAPER_INITIAL_CAPITAL_CONFLICT");
    expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "2", contributions: "1" });
  });

  it("settles a one-deposit BUY-SELL-BUY cycle atomically across restart, replay, concurrency, pause, and stop", async () => {
    const f = await setup("cycle-v2", 20_000n, 20_000n);
    const second = new StandingPaperPolicyRepository(testUrl!); repositories.push(second);
    const exitPolicy = { version: STANDING_PAPER_EXIT_POLICY_VERSION, stopLossBps: 2_000n, takeProfitBps: 1_000n, maxHoldingMs: 5 * 24 * 60 * 60 * 1_000 } as const;
    const at0 = stamp(10); const at1 = stamp(11); const at2 = stamp(12);
    const cycleConfig = (at: string): Omit<BacktestRunConfig, "standingPaperPolicy"> => ({
      ...hostedEvaluationConfig(f.policy.financialAccountId, at), valuationTimestamps: [at],
      fifoCostBasisVersion: "fifo-cost-basis/v2", paperCycleContractVersion: PAPER_CYCLE_CONTRACT_VERSION, standingPaperExitPolicy: exitPolicy,
    });
    const seed = hostedCapital(f.policy.policyId, "20000");
    const initialPrices = pricesAt(at0, 1_000_000n);
    const first = await f.repository.run(f.policy.policyId, cycleConfig(at0), initialPrices, "cycle-round-000", { initialContribution: seed, expectedOwnerId: f.ownerId });
    expect(first.persistentState.netContributionsMinor).toBe(20_000n);
    expect(first.executions.some(fill => !("side" in fill))).toBe(true);
    const beforeSale = await counts(f.policy.financialAccountId);

    await sql`create function public.mm_test_fail_cycle_sell() returns trigger language plpgsql as $$ begin if exists (select 1 from public.ledger_transactions where id = new.ledger_transaction_id and transaction_type = 'SIMULATED_SELL_SETTLEMENT') then raise exception 'CONTROLLED_CYCLE_SELL_ROLLBACK'; end if; return new; end $$`;
    await sql`create trigger mm_test_fail_cycle_sell before insert on public.ledger_entries for each row execute function public.mm_test_fail_cycle_sell()`;
    try {
      await expect(f.repository.run(f.policy.policyId, cycleConfig(at1), pricesAt(at1, 500_000n), "cycle-round-001", { initialContribution: seed, expectedOwnerId: f.ownerId })).rejects.toThrow("CONTROLLED_CYCLE_SELL_ROLLBACK");
    } finally {
      await sql`drop trigger if exists mm_test_fail_cycle_sell on public.ledger_entries`;
      await sql`drop function if exists public.mm_test_fail_cycle_sell()`;
    }
    expect(await counts(f.policy.financialAccountId)).toEqual(beforeSale);

    const attempts = await Promise.allSettled([
      f.repository.run(f.policy.policyId, cycleConfig(at1), pricesAt(at1, 500_000n), "cycle-round-001", { initialContribution: seed, expectedOwnerId: f.ownerId }),
      second.run(f.policy.policyId, cycleConfig(at1), pricesAt(at1, 500_000n), "cycle-round-001", { initialContribution: { ...seed, amountMinor: "19000" }, expectedOwnerId: f.ownerId }),
    ]);
    expect(attempts.filter(item => item.status === "fulfilled")).toHaveLength(1);
    expect(attempts.filter(item => item.status === "rejected")).toHaveLength(1);
    const saleResult = attempts.find(item => item.status === "fulfilled") as PromiseFulfilledResult<Awaited<ReturnType<typeof f.repository.run>>>;
    expect(saleResult.value.paperCycleDecisions?.some(item => item.action === "SELL" && item.reasonCode === "SELL_STOP_LOSS")).toBe(true);
    expect(saleResult.value.paperCycleDecisions?.some(item => item.action === "BUY" && item.reasonCode === "BUY_FILLED")).toBe(true);
    expect(saleResult.value.persistentState.netContributionsMinor).toBe(20_000n);
    expect(saleResult.value.persistentState.cumulativeTurnoverMinor).toBeGreaterThan(0n);
    expect(saleResult.value.persistentState.realizedPnlMinor).toBeDefined();
    expect(saleResult.value.persistentState.realizedPnlMinor).toBeLessThan(0n);
    expect(saleResult.value.endingState.nav).not.toBeNull();
    expect(saleResult.value.persistentState.adjustedEquityHighWaterMinor - (BigInt(saleResult.value.endingState.nav!) - saleResult.value.persistentState.netContributionsMinor)).toBeGreaterThan(0n);
    const countsAfterSale = await counts(f.policy.financialAccountId);
    const replay = await second.run(f.policy.policyId, cycleConfig(at1), pricesAt(at1, 500_000n), "cycle-round-001", { initialContribution: seed, expectedOwnerId: f.ownerId });
    expect(replay.persistentState).toEqual(saleResult.value.persistentState);
    await expect(f.repository.run(f.policy.policyId, cycleConfig(at1), pricesAt(at1, 500_000n), "cycle-round-001", { initialContribution: { ...seed, amountMinor: "19000" }, expectedOwnerId: f.ownerId })).rejects.toThrow("PAPER_INITIAL_CAPITAL_CONFLICT");
    expect(await counts(f.policy.financialAccountId)).toEqual(countsAfterSale);
    const persisted = await sql<{ buys: string; sells: string; cycle_decisions: string; decision_audits: string; contribution: string; audits: string }[]>`
      select (select count(*)::text from public.standing_paper_fills where policy_id=${f.policy.policyId} and side='BUY') buys,
        (select count(*)::text from public.standing_paper_fills where policy_id=${f.policy.policyId} and side='SELL') sells,
        (select count(*)::text from public.standing_paper_cycle_decisions where policy_id=${f.policy.policyId}) cycle_decisions,
        (select count(*)::text from public.standing_paper_cycle_decision_audit where policy_id=${f.policy.policyId}) decision_audits,
        (select count(*)::text from public.standing_paper_contributions where policy_id=${f.policy.policyId}) contribution,
        (select count(*)::text from public.audit_events where financial_account_id=${f.policy.financialAccountId}) audits`;
    expect(BigInt(persisted[0]!.buys)).toBeGreaterThan(1n);
    expect(BigInt(persisted[0]!.sells)).toBeGreaterThan(0n);
    expect(BigInt(persisted[0]!.cycle_decisions)).toBeGreaterThan(0n);
    expect(persisted[0]!.decision_audits).toBe(persisted[0]!.cycle_decisions);
    expect(persisted[0]!.contribution).toBe("1");
    expect(BigInt(persisted[0]!.audits)).toBeGreaterThan(BigInt(persisted[0]!.buys) + BigInt(persisted[0]!.sells));

    await f.repository.transition(f.policy.policyId, "PAUSE");
    const pausedCounts = await counts(f.policy.financialAccountId);
    await expect(f.repository.run(f.policy.policyId, cycleConfig(at2), pricesAt(at2, 1_800_000n), "cycle-round-002", { initialContribution: seed })).rejects.toThrow("POLICY_NOT_ACTIVE");
    expect(await counts(f.policy.financialAccountId)).toEqual(pausedCounts);
    await f.repository.transition(f.policy.policyId, "ACTIVATE");
    await f.repository.transition(f.policy.policyId, "STOP");
    const stoppedCounts = await counts(f.policy.financialAccountId);
    await expect(f.repository.run(f.policy.policyId, cycleConfig(at2), pricesAt(at2, 1_800_000n), "cycle-round-002", { initialContribution: seed })).rejects.toThrow("POLICY_NOT_ACTIVE");
    expect(await counts(f.policy.financialAccountId)).toEqual(stoppedCounts);
  });

  it("hosted worker resumes from the saved cycle configuration and cannot accept caller overrides", async () => {
    const f = await setup("hosted-cycle-v2", 20_000n, 20_000n);
    const settled: BacktestResult[] = [];
    const options = {
      policyId: f.policy.policyId, workerId: "hosted-cycle-test", expectedAccountId: f.policy.financialAccountId,
      expectedOwnerId: f.ownerId, policyScopedRoundOrdinal: true, initialCapitalMinor: 20_000n, maxRounds: 2,
      onRound: (_identity: string, result: BacktestResult) => settled.push(result),
    };
    const firstWorker = new StandingPaperWorker(f.repository, options);
    await expect(firstWorker.run()).resolves.toMatchObject({ status: "COMPLETED", roundsCompleted: 2 });
    expect(settled).toHaveLength(2);
    expect(settled[0]!.config.paperCycleContractVersion).toBe(PAPER_CYCLE_CONTRACT_VERSION);
    expect(settled[0]!.config.standingPaperExitPolicy).toEqual(f.policy.cycleConfiguration!.exitPolicy);
    expect(settled[1]!.paperCycleDecisions?.some(decision => decision.action === "SELL" && decision.reasonCode === "SELL_STOP_LOSS")).toBe(true);
    const restartResults: BacktestResult[] = [];
    const restarted = new StandingPaperWorker(f.repository, { ...options, workerId: "hosted-cycle-restart", maxRounds: 1, onRound: (_identity, result) => restartResults.push(result) });
    await expect(restarted.run()).resolves.toMatchObject({ status: "COMPLETED", roundsCompleted: 1 });
    expect(restartResults[0]!.config.standingPaperExitPolicy).toEqual(f.policy.cycleConfiguration!.exitPolicy);
    expect((await counts(f.policy.financialAccountId)).contributions).toBe("1");
    expect((await counts(f.policy.financialAccountId)).runs).toBe("3");
    expect(() => new StandingPaperWorker(f.repository, { ...options, exitPolicy: { version: STANDING_PAPER_EXIT_POLICY_VERSION, stopLossBps: 100n, takeProfitBps: 100n, maxHoldingMs: 1_000 } })).toThrow("PAPER_WORKER_CYCLE_CONFIG_OVERRIDE_FORBIDDEN");
  });

  it("requires explicit cycle-v2 start capital before heartbeat or any write", async () => {
    const f = await setup("hosted-cycle-v2", 20_000n, 20_000n);
    const before = await counts(f.policy.financialAccountId);
    await expect(new StandingPaperWorker(f.repository, {
      policyId: f.policy.policyId, workerId: "cycle-v2-no-seed", expectedAccountId: f.policy.financialAccountId,
      expectedOwnerId: f.ownerId, policyScopedRoundOrdinal: true, maxRounds: 2,
    }).run()).rejects.toThrow("PAPER_CYCLE_INITIAL_CAPITAL_REQUIRED");
    const heartbeatCount = await sql<{ count: string }[]>`select count(*)::text as count from public.standing_paper_worker_heartbeats where policy_id=${f.policy.policyId}`;
    expect(heartbeatCount[0]!.count).toBe("0");
    expect(await counts(f.policy.financialAccountId)).toEqual(before);

    const seeded = await new StandingPaperWorker(f.repository, {
      policyId: f.policy.policyId, workerId: "cycle-v2-seeded", expectedAccountId: f.policy.financialAccountId,
      expectedOwnerId: f.ownerId, policyScopedRoundOrdinal: true, initialCapitalMinor: 20_000n, maxRounds: 2,
      waitForRoundInterval: async () => undefined,
    }).run();
    expect(seeded.roundsCompleted).toBe(2);
    const restarted = await new StandingPaperWorker(f.repository, {
      policyId: f.policy.policyId, workerId: "cycle-v2-restarted", expectedAccountId: f.policy.financialAccountId,
      expectedOwnerId: f.ownerId, policyScopedRoundOrdinal: true, initialCapitalMinor: 20_000n, maxRounds: 1,
    }).run();
    expect(restarted.roundsCompleted).toBe(1);
    expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "3", contributions: "1" });
  });

  it.skipIf(!preCycleMode)("rejects stored cycle v2 before heartbeat when its schema is absent", async () => {
    const f = await setup("pre-cycle-v2-target", 20_000n, 20_000n);
    await sql`update public.standing_paper_policies set policy_json = jsonb_set(policy_json, '{cycleConfiguration}', '{"contractVersion":"standing-paper-cycle/v2","fifoCostBasisVersion":"fifo-cost-basis/v2","exitPolicy":{"version":"standing-paper-exit-policy/v1","stopLossBps":{"$type":"bigint","value":"2000"},"takeProfitBps":{"$type":"bigint","value":"1000"},"maxHoldingMs":432000000}}'::jsonb, true) where policy_id=${f.policy.policyId}`;
    const countsBefore = await counts(f.policy.financialAccountId);
    await expect(new StandingPaperWorker(f.repository, {
      policyId: f.policy.policyId, workerId: "pre-cycle-v2-no-seed", expectedAccountId: f.policy.financialAccountId,
      expectedOwnerId: f.ownerId, policyScopedRoundOrdinal: true, maxRounds: 1,
    }).run()).rejects.toThrow("PAPER_CYCLE_INITIAL_CAPITAL_REQUIRED");
    await expect(new StandingPaperWorker(f.repository, {
      policyId: f.policy.policyId, workerId: "pre-cycle-v2-schema-gate", expectedAccountId: f.policy.financialAccountId,
      expectedOwnerId: f.ownerId, policyScopedRoundOrdinal: true, initialCapitalMinor: 20_000n, maxRounds: 1,
    }).run()).rejects.toThrow("PAPER_CYCLE_V2_SCHEMA_REQUIRED");
    const heartbeatBefore = await sql<{ count: string }[]>`select count(*)::text as count from public.standing_paper_worker_heartbeats where policy_id=${f.policy.policyId}`;
    const after = await sql<{ count: string }[]>`select count(*)::text as count from public.standing_paper_worker_heartbeats where policy_id=${f.policy.policyId}`;
    expect(after[0]!.count).toBe(heartbeatBefore[0]!.count);
    expect(await counts(f.policy.financialAccountId)).toEqual(countsBefore);
  });

  it("runs v2 workers through one seed, concurrent round replay, restart, sale and rebuy", async () => {
    const f = await setup("cycle-worker-v2", 20_000n, 20_000n);
    const second = new StandingPaperPolicyRepository(testUrl!); repositories.push(second);
    const options = { policyId: f.policy.policyId, workerId: "cycle-v2-worker", maxRounds: 1, policyScopedRoundOrdinal: true, expectedAccountId: f.policy.financialAccountId, expectedOwnerId: f.ownerId, initialCapitalMinor: 20_000n };
    const results: BacktestResult[] = [];
    let waitingAtRound = 0; let releaseBarrier!: () => void;
    const roundBarrier = new Promise<void>(resolve => { releaseBarrier = resolve; });
    const synchronizeRound = async () => { waitingAtRound += 1; if (waitingAtRound === 2) releaseBarrier(); await roundBarrier; };
    const [first, concurrent] = await Promise.all([
      new StandingPaperWorker(f.repository, { ...options, beforeRound: synchronizeRound, onRound: (_identity, result) => { results.push(result); } }).run(),
      new StandingPaperWorker(second, { ...options, beforeRound: synchronizeRound, onRound: (_identity, result) => { results.push(result); } }).run(),
    ]);
    expect(first.status).toBe("COMPLETED");
    expect(concurrent.status).toBe("COMPLETED");
    expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "1", contributions: "1" });
    expect(results[0]!.persistentState.netContributionsMinor).toBe(20_000n);

    const resumed: typeof results = [];
    const restarted = new StandingPaperWorker(second, { ...options, workerId: "cycle-v2-restarted", onRound: (_identity, result) => { resumed.push(result); } });
    await restarted.run();
    expect(resumed).toHaveLength(1);
    expect(resumed[0]!.paperCycleDecisions?.some(item => item.action === "SELL" && item.reasonCode === "SELL_STOP_LOSS")).toBe(true);
    expect(resumed[0]!.paperCycleDecisions?.some(item => item.action === "BUY" && item.reasonCode === "BUY_FILLED")).toBe(true);
    expect(resumed[0]!.persistentState.netContributionsMinor).toBe(20_000n);
    expect(resumed[0]!.persistentState.realizedPnlMinor).toBeLessThan(0n);
    expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "2", contributions: "1" });
    const ownedStatus = await f.repository.loadOwnedStatus(f.ownerId);
    expect(ownedStatus.status).toBe("AVAILABLE");
    expect(ownedStatus.policies[0]?.decisions.some(item => item.action === "SELL")).toBe(true);
    expect(ownedStatus.policies[0]?.fills.some(item => item.side === "SELL")).toBe(true);
    expect(BigInt(ownedStatus.policies[0]!.currentLossMinor!)).toBeGreaterThan(0n);
    expect(BigInt(ownedStatus.policies[0]!.remainingLossMarginMinor!)).toBeLessThan(f.policy.maxLossMinor);
  });

  it.each([
    { maxLoss: 2_000n, expectedFills: [["BUY"], ["SELL"], []], cash: "4646", realized: -2_000n },
    { maxLoss: 20_000n, expectedFills: [["BUY"], ["SELL", "BUY"], ["SELL", "BUY"]], cash: "3091", realized: 299n },
  ])("reconciles three worker rounds with loss cap $maxLoss across restart and replay", async ({ maxLoss, expectedFills, cash, realized }) => {
    const global = FIXTURE_ASSETS[0]!.assetId;
    const f = await setup("cycle-worker-v2", 20_000n, maxLoss, {
      allowedInstrumentIds: [global], maxOrderMinor: 10_000n, maxPriceAgeMs: 3_600_000,
    });
    const initialCapitalMinor = 6_646n;
    const run = vi.spyOn(f.repository, "run");
    const rounds: BacktestResult[] = [];
    const worker = new StandingPaperWorker(f.repository, {
      policyId: f.policy.policyId, workerId: "fifo-checkpoint", expectedAccountId: f.policy.financialAccountId,
      expectedOwnerId: f.ownerId, policyScopedRoundOrdinal: true, initialCapitalMinor, maxRounds: 3,
      waitForRoundInterval: async () => undefined, onRound: (_key, result) => rounds.push(result),
    });
    await expect(worker.run()).resolves.toMatchObject({ status: "COMPLETED", roundsCompleted: 3 });
    expect(rounds.map(round => round.executions.map(fill => "side" in fill ? fill.side : "BUY"))).toEqual(expectedFills);
    expect(rounds.map(round => round.config.contributionEvents.length)).toEqual([1, 0, 0]);
    expect(rounds[0]!.executions[0]).toMatchObject({ grossNotional: { minorUnits: 3_592n }, fee: { minorUnits: 100n }, totalCashDebit: { minorUnits: 3_692n } });
    expect(rounds[1]!.executions[0]).toMatchObject({ grossNotional: { minorUnits: 1_792n }, fee: { minorUnits: 100n }, netCashCredit: { minorUnits: 1_692n } });
    expect(rounds[1]!.paperCycleDecisions?.[0]?.reasonCode).toBe("SELL_STOP_LOSS");
    expect(rounds[1]!.persistentState.realizedPnlMinor).toBe(-2_000n);
    for (const round of rounds) {
      expect(round.paperPolicyDecisions.slice(-2).map(item => item.evidence.reasonCode)).toEqual(["INSTRUMENT_NOT_ALLOWED", "INSTRUMENT_NOT_ALLOWED"]);
    }
    const constrained = maxLoss === 2_000n;
    for (const round of rounds.slice(1, constrained ? 3 : 2)) {
      expect(round.paperPolicyDecisions[0]!.evidence).toMatchObject({
        currentLossMinor: "2000", projectedLossMinor: "2103", reasonCode: constrained ? "LOSS_LIMIT_EXCEEDED" : "APPROVED",
      });
    }
    const final = rounds[2]!;
    expect(final.endingState.cash).toBe(cash);
    expect(final.persistentState.realizedPnlMinor).toBe(realized);
    if (!constrained) {
      const [firstBuy, secondBuy, thirdBuy] = final.persistentState.acquisitions;
      expect(final.persistentState.disposals?.map(sale => sale.lotConsumptions)).toEqual([firstBuy, secondBuy].map(buy => [{
        fillId: buy!.fillId, quantityAtoms: buy!.quantityAtoms, costBasisMinor: buy!.grossMinor + buy!.feeMinor,
      }]));
      expect(final.endingState.holdings[0]?.lots.map(lot => lot.fillId)).toEqual([thirdBuy!.fillId]);
    }
    const beforeReplay = await counts(f.policy.financialAccountId);
    expect(beforeReplay).toMatchObject({ runs: "3", contributions: "1", fills: constrained ? "2" : "5", journals: constrained ? "3" : "6" });
    const status = await f.repository.loadOwnedStatus(f.ownerId);
    expect(status.policies[0]?.analytics).toMatchObject({ cashMinor: cash, realizedPnlMinor: realized.toString() });
    if (constrained) {
      expect(status.policies[0]?.analytics).toMatchObject({ exposureMinor: "0", openCostBasisMinor: "0", unrealizedPnlMinor: "0", feesMinor: "200" });
      expect(status.policies[0]?.decisions).toEqual(expect.arrayContaining([
        expect.objectContaining({ outcome: "SIMULATED_FILLED", reasonCode: "SELL_STOP_LOSS" }),
        expect.objectContaining({ outcome: "REJECTED", reasonCode: "LOSS_LIMIT_EXCEEDED" }),
      ]));
      const sell = status.policies[0]!.decisions.find(item => item.reasonCode === "SELL_STOP_LOSS")!;
      await expect(f.repository.loadOwnedDecisionDetail(f.ownerId, f.policy.policyId, sell.orderId)).resolves.toMatchObject({
        decision: { action: "SELL", reasonCode: "SELL_STOP_LOSS" },
        fill: { cashChangeMinor: "1692", realizedPnlMinor: "-2000" },
        settlement: { type: "SIMULATED_SELL_SETTLEMENT" },
        fifo: [expect.objectContaining({ costBasisMinor: "3692" })],
      });
      const rejected = status.policies[0]!.decisions.find(item => item.reasonCode === "LOSS_LIMIT_EXCEEDED")!;
      await expect(f.repository.loadOwnedDecisionDetail(f.ownerId, f.policy.policyId, rejected.orderId)).resolves.toMatchObject({
        instrumentId: global, fill: null, settlement: null,
        risk: { currentLossMinor: "2000", projectedLossMinor: "2103", maxLossMinor: "2000" },
      });
    }
    const restarted = new StandingPaperPolicyRepository(testUrl!);
    repositories.push(restarted);
    await expect(restarted.validateWorkerTarget(f.policy.policyId, f.policy.financialAccountId, initialCapitalMinor)).resolves.toMatchObject({ ownerId: f.ownerId });
    await expect(restarted.getNextPolicyWorkerRound(f.policy.policyId)).resolves.toBe(3);
    for (const [index, args] of run.mock.calls.entries()) {
      await expect(restarted.run(...args)).resolves.toEqual(rounds[index]);
    }
    expect(await counts(f.policy.financialAccountId)).toEqual(beforeReplay);
    if (constrained) return;

    const secondSale = final.persistentState.disposals![1]!;
    const firstBuy = final.persistentState.acquisitions[0]!;
    await sql.begin(async tx => {
      await tx`set local session_replication_role = replica`;
      await tx`update public.standing_paper_fills set disposal_json=jsonb_set(disposal_json, '{lotConsumptions,0,fillId}', to_jsonb(${firstBuy.fillId}::text)) where policy_id=${f.policy.policyId} and fill_id=${secondSale.fillId}`;
      await tx`update public.standing_paper_policies set state_json=jsonb_set(state_json, '{disposals,1,lotConsumptions,0,fillId}', to_jsonb(${firstBuy.fillId}::text)) where policy_id=${f.policy.policyId}`;
    });
    await expect(restarted.validateWorkerTarget(f.policy.policyId, f.policy.financialAccountId, initialCapitalMinor)).rejects.toThrow("PAPER_FIFO_CHECKPOINT_MISMATCH");
  });

  it("serializes concurrent hosted processes to one policy-scoped initial contribution", async () => {
    const f = await setup("hosted-concurrent-capital", 20_000n);
    const secondRepository = new StandingPaperPolicyRepository(testUrl!); repositories.push(secondRepository);
    let arrivals = 0;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const beforeRound = async () => { arrivals += 1; if (arrivals === 2) release(); await barrier; };
    const target = await f.repository.validateWorkerTarget(f.policy.policyId, f.policy.financialAccountId, 20_000n);
    const common = { policyId: f.policy.policyId, expectedAccountId: f.policy.financialAccountId, expectedOwnerId: target.ownerId, maxRounds: 1, initialCapitalMinor: 20_000n, policyScopedRoundOrdinal: true, beforeRound };
    await Promise.all([
      new StandingPaperWorker(f.repository, { ...common, workerId: "hosted-shared-a" }).run(),
      new StandingPaperWorker(secondRepository, { ...common, workerId: "hosted-shared-b" }).run(),
    ]);
    expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "1", contributions: "1" });
    const capital = await sql<{ amount: string }[]>`select coalesce(sum(amount_atoms),0)::text as amount from public.ledger_entries le join public.ledger_accounts la on la.id=le.ledger_account_id where la.financial_account_id=${f.policy.financialAccountId} and la.code='VIRTUAL_CONTRIBUTED_CAPITAL' and le.direction='CREDIT'`;
    expect(capital[0]!.amount).toBe("20000");
    const state = await sql<{ committed: string }[]>`select state_json->'committedCapitalMinor'->>'value' as committed from public.standing_paper_policies where policy_id=${f.policy.policyId}`;
    expect(BigInt(state[0]!.committed)).toBeLessThanOrEqual(20_000n);
  });

  it("rolls back hosted initial capital and all settlement writes after a forced transaction failure", async () => {
    const f = await setup("hosted-capital-rollback", 20_000n);
    const target = await f.repository.validateWorkerTarget(f.policy.policyId, f.policy.financialAccountId, 20_000n);
    const control = f.repository as unknown as { client: Sql };
    const original = control.client;
    let transactionNumber = 0;
    control.client = new Proxy(original, { get(target, property, receiver) {
      if (property !== "begin") return Reflect.get(target, property, receiver);
      return (work: (tx: TransactionSql) => Promise<unknown>) => {
        transactionNumber += 1;
        return original.begin(async tx => {
          await work(tx);
          if (transactionNumber === 2) throw new Error("CONTROLLED_HOSTED_PAPER_ROLLBACK");
        });
      };
    } });
    try {
      await expect(new StandingPaperWorker(f.repository, {
        policyId: f.policy.policyId, expectedAccountId: f.policy.financialAccountId, expectedOwnerId: target.ownerId, workerId: "hosted-rollback", maxRounds: 1, initialCapitalMinor: 20_000n,
      }).run()).rejects.toThrow("PAPER_WORKER_FAILED:CONTROLLED_HOSTED_PAPER_ROLLBACK");
    } finally { control.client = original; }
    expect(await counts(f.policy.financialAccountId)).toEqual({ runs: "0", contributions: "0", decisions: "0", fills: "0", journals: "0", audits: "0" });
    const heartbeat = await sql<{ status: string; exit_reason: string }[]>`select status, exit_reason from public.standing_paper_worker_heartbeats where policy_id=${f.policy.policyId} and worker_id='hosted-rollback'`;
    expect(heartbeat).toHaveLength(1);
    expect(heartbeat[0]).toEqual({ status: "ENDED", exit_reason: "FAILED" });
  });

  it("converges two workers starting the same round to one durable settlement", async () => {
    const f = await setup("worker-concurrent");
    const secondRepository = new StandingPaperPolicyRepository(testUrl!); repositories.push(secondRepository);
    let arrivals = 0;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const beforeRound = async () => { arrivals += 1; if (arrivals === 2) release(); await barrier; };
    const outcomes = await Promise.all([
      new StandingPaperWorker(f.repository, { policyId: f.policy.policyId, workerId: "shared-worker", maxRounds: 1, beforeRound }).run(),
      new StandingPaperWorker(secondRepository, { policyId: f.policy.policyId, workerId: "shared-worker", maxRounds: 1, beforeRound }).run(),
    ]);
    expect(outcomes.map(item => item.lastRoundIdentity)).toEqual([outcomes[0]!.lastRoundIdentity, outcomes[0]!.lastRoundIdentity]);
    expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "1", contributions: "1" });
  });

  it("waits without writes while paused and resumes after deterministic policy transition", async () => {
    const f = await setup("worker-pause-resume");
    await f.repository.transition(f.policy.policyId, "PAUSE");
    let waited = false;
    const statuses: string[] = [];
    const result = await new StandingPaperWorker(f.repository, {
      policyId: f.policy.policyId, workerId: "pause-resume", maxRounds: 1,
      onStatus: status => statuses.push(status),
      waitForPolicyChange: async () => {
        expect(waited).toBe(false);
        expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "0", contributions: "0", decisions: "0", fills: "0", journals: "0", audits: "0" });
        waited = true;
        await f.repository.transition(f.policy.policyId, "ACTIVATE");
      },
    }).run();
    expect(waited).toBe(true);
    expect(statuses).toContain("WAITING_PAUSED");
    expect(result.roundsCompleted).toBe(1);
    expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "1", contributions: "1" });
  });

  it("persists per-instance heartbeat, paused wait, normal exit, stale liveness and owner scope", async () => {
    const f = await setup("worker-heartbeat");
    await f.repository.transition(f.policy.policyId, "PAUSE");
    let releaseWait!: () => void;
    const policyWait = new Promise<void>(resolve => { releaseWait = resolve; });
    let markReady!: () => void;
    const ready = new Promise<void>(resolve => { markReady = resolve; });
    let readyCount = 0;
    const onWaiting = () => { readyCount += 1; if (readyCount === 2) markReady(); };
    const waitForPolicyChange = () => policyWait;
    const secondHeartbeatRepository = new StandingPaperPolicyRepository(testUrl!); repositories.push(secondHeartbeatRepository);
    const workers = [
      new StandingPaperWorker(f.repository, { policyId: f.policy.policyId, workerId: "multi-instance", maxRounds: 1, onStatus: status => { if (status === "WAITING_PAUSED") onWaiting(); }, waitForPolicyChange }),
      new StandingPaperWorker(secondHeartbeatRepository, { policyId: f.policy.policyId, workerId: "multi-instance", maxRounds: 1, onStatus: status => { if (status === "WAITING_PAUSED") onWaiting(); }, waitForPolicyChange }),
    ];
    const executions = workers.map(worker => worker.run());
    await ready;
    const paused = await sql<{ worker_id: string; process_instance_id: string; status: string; heartbeat_at: Date; started_at: Date }[]>`
      select worker_id, process_instance_id::text as process_instance_id, status, heartbeat_at, started_at
      from public.standing_paper_worker_heartbeats where policy_id=${f.policy.policyId} order by process_instance_id`;
    expect(paused).toHaveLength(2);
    expect(new Set(paused.map(row => row.process_instance_id)).size).toBe(2);
    expect(paused.map(row => row.status)).toEqual(["WAITING_PAUSED", "WAITING_PAUSED"]);
    expect(paused.every(row => row.heartbeat_at.getTime() >= row.started_at.getTime())).toBe(true);
    const owner = await f.repository.loadOwnedStatus(f.ownerId);
    expect(owner.policies[0]?.workerStatus).toBe("WAITING_PAUSED");
    expect(owner.policies[0]?.workerInstances).toHaveLength(2);
    expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "0", contributions: "0", decisions: "0", fills: "0", journals: "0", audits: "0" });

    await f.repository.transition(f.policy.policyId, "ACTIVATE");
    releaseWait();
    await expect(Promise.all(executions)).resolves.toHaveLength(2);
    const ended = await sql<{ status: string; exit_reason: string; ended_at: Date | null }[]>`
      select status, exit_reason, ended_at from public.standing_paper_worker_heartbeats where policy_id=${f.policy.policyId}`;
    expect(ended).toHaveLength(2);
    expect(ended.every(row => row.status === "ENDED" && row.exit_reason === "COMPLETED" && row.ended_at instanceof Date)).toBe(true);
    expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "1", contributions: "1" });
    await sql`update public.standing_paper_worker_heartbeats set heartbeat_at=clock_timestamp() - interval '2 minutes', ended_at=clock_timestamp() - interval '2 minutes' where policy_id=${f.policy.policyId} and status='ENDED'`;

    const staleInstance = randomUUID();
    await f.repository.startWorkerHeartbeat(f.policy.policyId, "crashed-worker", staleInstance);
    await sql`update public.standing_paper_worker_heartbeats set heartbeat_at=clock_timestamp() - interval '2 minutes' where policy_id=${f.policy.policyId} and worker_id='crashed-worker' and process_instance_id=${staleInstance}::uuid`;
    const withStale = await f.repository.loadOwnedStatus(f.ownerId);
    expect(withStale.policies[0]?.workerInstances.filter(worker => worker.status === "ENDED")).toHaveLength(2);
    expect(withStale.policies[0]?.workerInstances).toContainEqual(expect.objectContaining({ workerId: "crashed-worker", processInstanceId: staleInstance, status: "STALE" }));
    const other = await setup("heartbeat-other-owner");
    const otherStatus = await f.repository.loadOwnedStatus(other.ownerId);
    expect(otherStatus).toMatchObject({ status: "NO_ROUNDS", policies: [{ policyId: other.policy.policyId, workerInstances: [] }] });
  });

  it("summarizes all owned heartbeat instances while returning a capped detail list", async () => {
    const f = await setup("heartbeat-summary-unbounded");
    for (let i = 0; i < 20; i += 1) {
      const instanceId = randomUUID();
      const workerId = `ended-${String(i).padStart(2, "0")}`;
      await f.repository.startWorkerHeartbeat(f.policy.policyId, workerId, instanceId);
      await f.repository.endWorkerHeartbeat(f.policy.policyId, workerId, instanceId, "COMPLETED");
    }
    const liveInstance = randomUUID();
    await f.repository.startWorkerHeartbeat(f.policy.policyId, "still-live", liveInstance);
    // Make every completed instance newer than the active instance. The latest
    // 20 detail rows therefore omit the RUNNING row, while the aggregate must not.
    await sql`update public.standing_paper_worker_heartbeats
      set heartbeat_at=clock_timestamp() + interval '1 minute', ended_at=clock_timestamp() + interval '1 minute'
      where policy_id=${f.policy.policyId} and status='ENDED'`;

    const owned = await f.repository.loadOwnedStatus(f.ownerId);
    const card = owned.policies[0];
    expect(card).toMatchObject({ workerStatus: "RUNNING", workerInstanceCount: 21, workerInstancesTruncated: true });
    expect(card?.workerInstances).toHaveLength(20);
    expect(card?.workerInstances.every(worker => worker.status === "ENDED")).toBe(true);
    expect(card?.workerInstances.some(worker => worker.processInstanceId === liveInstance)).toBe(false);

    const other = await setup("heartbeat-summary-other-owner");
    const otherOwnerView = await f.repository.loadOwnedStatus(other.ownerId);
    expect(otherOwnerView).toMatchObject({ workerStatus: "UNKNOWN", policies: [{ workerStatus: "UNKNOWN", workerInstanceCount: 0, workerInstancesTruncated: false, workerInstances: [] }] });
  });

  it("observes STOPPED as a worker exit state without writing a round", async () => {
    const f = await setup("worker-stop");
    await f.repository.transition(f.policy.policyId, "STOP");
    const statuses: string[] = [];
    const result = await new StandingPaperWorker(f.repository, { policyId: f.policy.policyId, workerId: "stopped-worker", maxRounds: 1, onStatus: status => statuses.push(status) }).run();
    expect(result).toMatchObject({ status: "STOPPED", roundsCompleted: 0 });
    expect(statuses).toContain("STOPPED");
    expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "0", contributions: "0", decisions: "0", fills: "0", journals: "0", audits: "0" });
  });

  it("stops with a checkpoint failure code and leaves the transaction untouched", async () => {
    const f = await setup("worker-failure");
    await sql`update public.standing_paper_policies set state_json='{}'::jsonb where policy_id=${f.policy.policyId}`;
    const before = await counts(f.policy.financialAccountId);
    const statuses: Array<{ status: string; code?: string }> = [];
    await expect(new StandingPaperWorker(f.repository, { policyId: f.policy.policyId, workerId: "failure-worker", maxRounds: 1, onStatus: (status, code) => statuses.push({ status, code }) }).run()).rejects.toThrow("PAPER_WORKER_FAILED:PAPER_CHECKPOINT_INVALID");
    expect(statuses.at(-1)).toEqual({ status: "FAILED", code: "PAPER_CHECKPOINT_INVALID" });
    expect(await counts(f.policy.financialAccountId)).toEqual(before);
    const heartbeat = await sql<{ status: string; exit_reason: string }[]>`select status, exit_reason from public.standing_paper_worker_heartbeats where policy_id=${f.policy.policyId} and worker_id='failure-worker'`;
    expect(heartbeat).toEqual([{ status: "ENDED", exit_reason: "FAILED" }]);
  });

  it("stops on ledger divergence without committing a worker round", async () => {
    const f = await setup("worker-ledger-failure");
    await f.repository.run(f.policy.policyId, config("ledger-seed", stamp(10)), pricesAt(stamp(9)), "ledger-seed");
    await addExternalPosting(f.policy.financialAccountId);
    const before = await counts(f.policy.financialAccountId);
    await expect(new StandingPaperWorker(f.repository, { policyId: f.policy.policyId, workerId: "ledger-failure", maxRounds: 1 }).run()).rejects.toThrow("PAPER_WORKER_FAILED:PAPER_LEDGER_CHECKPOINT_MISMATCH");
    expect(await counts(f.policy.financialAccountId)).toEqual(before);
  });

  it("finishes an in-flight transaction after stop signal and enters no next round", async () => {
    const f = await setup("worker-signal");
    const control = f.repository as unknown as { client: Sql };
    const original = control.client;
    let signalTransactionReady!: () => void;
    let releaseTransaction!: () => void;
    const ready = new Promise<void>(resolve => { signalTransactionReady = resolve; });
    const release = new Promise<void>(resolve => { releaseTransaction = resolve; });
    control.client = new Proxy(original, { get(target, property, receiver) {
      if (property !== "begin") return Reflect.get(target, property, receiver);
      return (work: (tx: TransactionSql) => Promise<unknown>) => original.begin(async tx => {
        const result = await work(tx);
        signalTransactionReady();
        await release;
        return result;
      });
    } });
    const controller = new AbortController();
    let running: Promise<{ status: string; roundsCompleted: number }>;
    try {
      running = new StandingPaperWorker(f.repository, { policyId: f.policy.policyId, workerId: "signal-worker", maxRounds: 3, signal: controller.signal }).run();
      await ready;
      controller.abort();
      releaseTransaction();
      await expect(running!).resolves.toMatchObject({ status: "STOPPED", roundsCompleted: 1 });
    } finally { control.client = original; }
    expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "1", contributions: "1" });
  });

  it("requires a continuous interval and interrupts interval waiting immediately", async () => {
    const f = await setup("worker-interval");
    expect(() => new StandingPaperWorker(f.repository, { policyId: f.policy.policyId, workerId: "interval-missing" })).toThrow("PAPER_WORKER_ROUND_INTERVAL_REQUIRED");
    const controller = new AbortController();
    let intervalStarted!: () => void;
    const waiting = new Promise<void>(resolve => { intervalStarted = resolve; });
    const statuses: string[] = [];
    const run = new StandingPaperWorker(f.repository, {
      policyId: f.policy.policyId, workerId: "interval-test", roundIntervalMs: 60_000, signal: controller.signal,
      onStatus: status => statuses.push(status), waitForRoundInterval: async signal => {
        expect(signal).toBe(controller.signal);
        intervalStarted();
        await new Promise<void>((resolve, reject) => {
          signal?.addEventListener("abort", () => reject(Object.assign(new Error("stop"), { code: "PAPER_WORKER_STOP_REQUESTED" })), { once: true });
        });
      },
    }).run();
    await waiting;
    expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "1", contributions: "1" });
    expect(statuses).toContain("WAITING_INTERVAL");
    controller.abort();
    await expect(run).resolves.toMatchObject({ status: "STOPPED", roundsCompleted: 1 });
    expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "1", contributions: "1" });
  });

  it("stops the actual CLI process through its control channel during a locked settlement", async () => {
    const f = await setup("worker-cli-stop");
    const processUrl = new URL(testUrl!);
    processUrl.searchParams.set("application_name", "standing-paper-cli-stop-test");
    // Keep the lock in an explicit transaction until after the wrapper receives
    // wrapper receives a stop command and sends it over loopback.
    const lockClient = postgres(testUrl!, { max: 1, prepare: true });
    let unlock!: () => void;
    const locked = new Promise<void>(resolve => { unlock = resolve; });
    let lockReady!: () => void;
    const ready = new Promise<void>(resolve => { lockReady = resolve; });
    const lockTransaction = lockClient.begin(async tx => {
      await tx`select id from public.financial_accounts where id=${f.policy.financialAccountId} for update`;
      lockReady();
      await locked;
    });
    await ready;
    const cli = resolve(process.cwd(), "scripts", "run-standing-paper-worker.mjs");
    const child = spawn(process.execPath, [cli, "--database-url", processUrl.toString(), "--policy-id", f.policy.policyId, "--worker-id", "cli-stop", "--max-rounds", "3", "--round-interval-ms", "60000"], { cwd: process.cwd(), env: process.env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    let output = "";
    child.stdout.on("data", chunk => { output += chunk.toString(); });
    child.stderr.on("data", chunk => { output += chunk.toString(); });
    const exit = new Promise<number>((resolveExit, reject) => {
      const timeout = setTimeout(() => reject(new Error("PAPER_WORKER_CLI_STOP_TIMEOUT")), 20_000);
      child.once("error", reject);
      child.once("close", (code, signal) => { clearTimeout(timeout); resolveExit(code ?? (signal ? 1 : 0)); });
    });
    try {
      // Observe the worker blocked on the account row before requesting stop.
      const deadline = Date.now() + 15_000;
      let blocked = false;
      while (Date.now() < deadline) {
        const activity = await sql<{ waiting: boolean }[]>`select exists(select 1 from pg_stat_activity where application_name='standing-paper-cli-stop-test' and wait_event_type='Lock') as waiting`;
        if (activity[0]?.waiting) { blocked = true; break; }
        await new Promise(resolve => setTimeout(resolve, 20));
      }
      expect(blocked, output).toBe(true);
      const stopReceived = new Promise<void>((resolveStop, rejectStop) => {
        if (output.includes('"status":"STOP_RECEIVED"')) return resolveStop();
        const onData = () => {
          if (output.includes('"status":"STOP_RECEIVED"')) { clearTimeout(timeout); resolveStop(); }
        };
        child.stdout.on("data", onData);
        const timeout = setTimeout(() => rejectStop(new Error("PAPER_WORKER_CONTROL_STOP_NOT_ACKNOWLEDGED")), 5_000);
      });
      child.stdin.write(":stop\n"); // Exercise the real wrapper-to-worker control channel, including on Windows.
      await stopReceived;
      unlock();
      await lockTransaction;
      const exitCode = await exit;
      expect(exitCode, output).toBe(0);
      expect(output).toContain('"status":"STOPPED"');
      expect(await counts(f.policy.financialAccountId)).toMatchObject({ runs: "1", contributions: "1" });
      const remaining = await sql<{ count: string }[]>`select count(*)::text as count from pg_stat_activity where application_name='standing-paper-cli-stop-test'`;
      expect(remaining[0]?.count).toBe("0");
    } finally {
      unlock();
      await lockTransaction.catch(() => undefined);
      await lockClient.end({ timeout: 5 });
      if (child.exitCode === null && child.signalCode === null) {
        child.stdin.write(":stop\n");
        await exit.catch(() => undefined);
      }
    }
  });

  it("reads a consistent owned paper status snapshot and never exposes another owner's policy", async () => {
    const first = await setup("read-status-owner-one");
    const ownerRows = await sql<{ owner_id: string }[]>`select owner_id from public.financial_accounts where id=${first.policy.financialAccountId}`;
    const ownerOne = ownerRows[0]!.owner_id;
    await first.repository.run(first.policy.policyId, config("status-deposit", stamp(10)), pricesAt(stamp(9)), "status-round");

    const ownerTwo = randomUUID(); const accountTwo = randomUUID();
    await sql`insert into auth.users (id) values (${ownerTwo})`;
    await sql`insert into public.financial_accounts (id, owner_id, mode, status, base_currency_code) values (${accountTwo}, ${ownerTwo}, 'PAPER', 'ACTIVE', 'NOK')`;
    const policyTwo: StandingPaperPolicy = {
      policyId: `status-owner-two-${randomUUID()}`, version: "standing-paper-policy/v1", identity: "synthetic-owner-two",
      mode: "PAPER_ONLY", status: "DRAFT", financialAccountId: accountTwo, allowedInstrumentIds: FIXTURE_ASSETS.map(asset => asset.assetId),
      capitalBudgetMinor: 500_000n, maxOrderMinor: 100_000n, maxPositionMinor: 300_000n,
      maxGrossExposureMinor: 500_000n, maxLossMinor: 25_000n, maxPriceAgeMs: 86_400_000,
    };
    const secondRepository = new StandingPaperPolicyRepository(testUrl!); repositories.push(secondRepository);
    await secondRepository.create(policyTwo);
    await secondRepository.transition(policyTwo.policyId, "ACTIVATE");

    const one = await first.repository.loadOwnedStatus(ownerOne);
    expect(one.status, JSON.stringify(one)).toBe("AVAILABLE");
    expect(one.workerStatus).toBe("UNKNOWN");
    expect(one.policies).toHaveLength(1);
    expect(one.policies[0]).toMatchObject({ policyId: first.policy.policyId, status: "AVAILABLE", policyStatus: "ACTIVE", mode: "PAPER_ONLY", workerStatus: "UNKNOWN" });
    expect(one.policies[0]!.lastRound).toMatchObject({ asOf: stamp(10) });
    expect(one.policies[0]!.netContributionsMinor).toBe("100000");
    expect(one.policies[0]!.portfolioValueMinor).not.toBeNull();
    expect(one.policies[0]!.analytics).toMatchObject({ realizedPnlMinor: "0", cashMinor: expect.any(String), exposureMinor: expect.any(String) });
    expect(one.policies[0]!.decisions.length).toBeGreaterThan(0);

    const two = await secondRepository.loadOwnedStatus(ownerTwo);
    expect(two.status).toBe("NO_ROUNDS");
    expect(two.policies.map(policy => policy.policyId)).toEqual([policyTwo.policyId]);
    expect(two.policies[0]!.analytics).toBeNull();
    const firstOrder = one.policies[0]!.decisions[0]!.orderId;
    await expect(secondRepository.loadOwnedDecisionDetail(ownerTwo, first.policy.policyId, firstOrder)).resolves.toBeNull();
    await expect(secondRepository.loadOwnedDecisionDetail(ownerOne, first.policy.policyId, firstOrder)).resolves.toMatchObject({ policyId: first.policy.policyId });
    const ownerOneViaSecondConnection = await secondRepository.loadOwnedStatus(ownerOne);
    expect(ownerOneViaSecondConnection).toMatchObject({ status: "AVAILABLE", policies: [{ policyId: first.policy.policyId }] });
    expect(ownerOneViaSecondConnection.policies.some(policy => policy.policyId === policyTwo.policyId)).toBe(false);

    const emptyOwner = randomUUID();
    await sql`insert into auth.users (id) values (${emptyOwner})`;
    await expect(first.repository.loadOwnedStatus(emptyOwner)).resolves.toMatchObject({ status: "NO_POLICY", policies: [] });
  });

  it("bounds history independently for each policy and accepts distinct runner timestamps", async () => {
    const first = await setup("status-history-heavy");
    const owner = (await sql<{ owner_id: string }[]>`select owner_id from public.financial_accounts where id=${first.policy.financialAccountId}`)[0]!.owner_id;
    await first.repository.run(first.policy.policyId, configWithEndAt("history-heavy-round", stamp(10), stamp(13)), pricesAt(stamp(9)), "history-heavy-round");
    const accountId = randomUUID();
    await sql`insert into public.financial_accounts (id, owner_id, mode, status, base_currency_code) values (${accountId}, ${owner}, 'PAPER', 'ACTIVE', 'NOK')`;
    const secondPolicy: StandingPaperPolicy = { ...first.policy, policyId: `status-history-light-${randomUUID()}`, identity: "synthetic-history-light", financialAccountId: accountId, status: "DRAFT" };
    const secondRepository = new StandingPaperPolicyRepository(testUrl!); repositories.push(secondRepository);
    await secondRepository.create(secondPolicy);
    await secondRepository.transition(secondPolicy.policyId, "ACTIVATE");
    await secondRepository.run(secondPolicy.policyId, config("history-light-round", stamp(10)), pricesAt(stamp(9)), "history-light-round");
    await first.repository.run(first.policy.policyId, configWithEndAt("history-heavy-later-round", stamp(11), stamp(13)), pricesAt(stamp(9)), "history-heavy-later-round");

    const latest = await sql<{ last_run_id: string }[]>`select last_run_id from public.standing_paper_policies where policy_id=${first.policy.policyId}`;
    await sql`
      insert into public.standing_paper_decisions (policy_id, financial_account_id, order_id, input_hash, decision_json, run_id, created_at)
      select ${first.policy.policyId}, ${first.policy.financialAccountId}, 'overflow-' || n::text, repeat('a', 64),
        jsonb_build_object('decisionId', 'overflow-decision-' || n::text, 'orderId', 'overflow-' || n::text, 'outcome', 'REJECTED', 'riskCodes', jsonb_build_array(),
          'evidence', jsonb_build_object('policyId', ${first.policy.policyId}::text, 'policyVersion', 'standing-paper-policy/v1', 'inputHash', repeat('a', 64), 'reasonCode', 'PRICE_STALE', 'disposition', 'REJECT')),
        ${latest[0]!.last_run_id}::uuid, now() + n * interval '1 millisecond'
      from generate_series(1, 405) n
    `;
    const status = await first.repository.loadOwnedStatus(owner);
    const heavy = status.policies.find(policy => policy.policyId === first.policy.policyId)!;
    const light = status.policies.find(policy => policy.policyId === secondPolicy.policyId)!;
    expect(heavy.decisions).toHaveLength(20);
    expect(light.decisions.length).toBeGreaterThan(0);
    expect(heavy.lastRound).toMatchObject({ asOf: stamp(11) });

    await sql.begin(async tx => {
      await tx`set local session_replication_role = replica`;
      await tx`update public.standing_paper_runs set result_json=jsonb_set(result_json, '{endingState,asOf}', '"2026-03-01T10:11:00.000Z"'::jsonb) where id=${latest[0]!.last_run_id}::uuid`;
    });
    const invalidBinding = await first.repository.loadOwnedStatus(owner);
    expect(invalidBinding.policies.find(policy => policy.policyId === first.policy.policyId)?.status).toBe("INVALID");
  });

  it("grants authenticated status reads through migrations while preserving owner RLS", async () => {
    const privileges = await sql<{ table_name: string; can_select: boolean; rls_enabled: boolean }[]>`
      select tables.table_name, has_table_privilege('authenticated', format('public.%I', tables.table_name), 'select') as can_select,
        cls.relrowsecurity as rls_enabled
      from (values ('financial_accounts'), ('ledger_accounts'), ('ledger_transactions'), ('ledger_entries'),
        ('standing_paper_policies'), ('standing_paper_runs'), ('standing_paper_decisions'), ('standing_paper_fills'), ('standing_paper_worker_heartbeats')) as tables(table_name)
      join pg_class cls on cls.relname=tables.table_name join pg_namespace ns on ns.oid=cls.relnamespace and ns.nspname='public'
      order by tables.table_name
    `;
    expect(privileges).toHaveLength(9);
    expect(privileges.every(row => row.can_select && row.rls_enabled)).toBe(true);
  });
});
const configWithEndAt = (eventId: string, availableAt: string, endAt: string): Omit<BacktestRunConfig, "standingPaperPolicy"> => ({ ...config(eventId, availableAt), endAt });
