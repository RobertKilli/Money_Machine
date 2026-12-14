import { randomUUID } from "node:crypto";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { runPerpPaperReplay, type PerpPaperReplayInput } from "@/application/futures/run-perp-paper-replay";
import { calculateAccountBalance, type LedgerTransaction } from "@/domain/ledger/ledger";
import { PerpPaperRepository } from "@/infrastructure/postgres/perp-paper-repository";
import { runFuturesShadowTick } from "@/application/futures/run-futures-shadow-tick";
import { observedEntryMinute, scoreObservedPrediction, scorePrediction } from "@/domain/futures/directional-scoring";
import { PerpMarketRepository } from "@/infrastructure/postgres/perp-market-repository";
import { insertMarkTicks, loadMarkHealth } from "@/infrastructure/postgres/perp-mark-tick-repository";
import { predictDirection } from "@/domain/futures/directional-signal";
import { DIRECTIONAL_SIGNAL_V2 } from "@/domain/futures/policies";
import { barsFromCloses } from "../fixtures/futures/mark-bar-fixtures";

function closes(count: number, startAtoms: bigint, stepNumerator: bigint): bigint[] {
  const out: bigint[] = [];
  let atoms = startAtoms;
  for (let i = 0; i < count; i += 1) { out.push(atoms); atoms = (atoms * stepNumerator) / 10_000n; }
  return out;
}
/** 60 bars rising 5 bps, a 34% one-bar crash, 20 bars falling 5 bps; hourly funding. */
function crashReplay(): Omit<PerpPaperReplayInput, "financialAccountId"> {
  const up = closes(60, 1_000_000_000n, 10_005n);
  const bars = barsFromCloses("BTC-USD-PERP", Date.UTC(2026, 0, 1, 12), [...up, ...closes(21, (up[59] * 6_600n) / 10_000n, 9_995n)]);
  const funding = bars.map((bar, index) => ({ instrumentId: "BTC-USD-PERP" as const, fundingTime: bar.closeTime, ratePpm: index % 3 === 0 ? -40n : 60n }));
  return { startingCashMinor: 10_000_000n, bars, funding, leverage: 3n };
}
function flatReplay(): Omit<PerpPaperReplayInput, "financialAccountId"> {
  return { startingCashMinor: 10_000_000n, bars: barsFromCloses("BTC-USD-PERP", Date.UTC(2026, 0, 1), Array<bigint>(60).fill(1_000_000_000n)), funding: [], leverage: 3n };
}

const enabled = process.env.MONEY_MACHINE_INTEGRATION_TEST === "1";
const testUrl = process.env.MM_STANDING_PAPER_TEST_DATABASE_URL;
function assertTaskOwnedLocalDatabase(url: string | undefined): asserts url is string {
  if (!url) throw new Error("STANDING_PAPER_TEST_DATABASE_URL_REQUIRED");
  const parsed = new URL(url);
  if (parsed.hostname !== "127.0.0.1" || !/^\/mm_paper_[0-9a-f]{32}$/.test(parsed.pathname)) throw new Error("STANDING_PAPER_TEST_REFUSES_NON_TASK_OWNED_DATABASE");
}

describe.skipIf(!enabled)("PAPER perpetual futures PostgreSQL integration", () => {
  let sql: Sql;
  beforeAll(() => {
    assertTaskOwnedLocalDatabase(testUrl);
    sql = postgres(testUrl, { max: 8, prepare: true, onnotice: () => undefined });
  });
  afterAll(async () => { await sql?.end({ timeout: 5 }); });

  async function owner(): Promise<string> {
    const id = randomUUID();
    await sql`insert into auth.users (id) values (${id})`;
    return id;
  }
  async function perpAccount(ownerId?: string): Promise<{ ownerId: string; financialAccountId: string }> {
    const resolvedOwner = ownerId ?? await owner();
    const [row] = await sql<{ id: string }[]>`
      insert into public.financial_accounts (owner_id, mode, status, base_currency_code, product_kind)
      values (${resolvedOwner}, 'PAPER', 'ACTIVE', 'USD', 'PERP_FUTURES') returning id`;
    return { ownerId: resolvedOwner, financialAccountId: row.id };
  }

  describe("schema", () => {
    it("creates the seven USD ledger accounts for a PERP_FUTURES account", async () => {
      const { financialAccountId } = await perpAccount();
      const rows = await sql<{ code: string; account_class: string; normal_balance: string; commodity_currency_code: string }[]>`
        select code, account_class, normal_balance, commodity_currency_code from public.ledger_accounts
        where financial_account_id = ${financialAccountId} order by code`;
      expect(rows.map((row) => [row.code, row.account_class, row.normal_balance, row.commodity_currency_code])).toEqual([
        ["CASH", "ASSET", "DEBIT", "USD"],
        ["PERP_FEES", "EXPENSE", "DEBIT", "USD"],
        ["PERP_FUNDING", "EXPENSE", "DEBIT", "USD"],
        ["PERP_LIQUIDATION_FEES", "EXPENSE", "DEBIT", "USD"],
        ["PERP_MARGIN_POSTED", "ASSET", "DEBIT", "USD"],
        ["PERP_REALIZED_PNL", "INCOME", "CREDIT", "USD"],
        ["VIRTUAL_CONTRIBUTED_CAPITAL", "EQUITY", "CREDIT", "USD"],
      ]);
    });

    it("keeps SPOT accounts at two ledger accounts and SPOT as the default product", async () => {
      const ownerId = await owner();
      const [row] = await sql<{ id: string; product_kind: string }[]>`
        insert into public.financial_accounts (owner_id, mode, status, base_currency_code) values (${ownerId}, 'PAPER', 'ACTIVE', 'NOK') returning id, product_kind`;
      expect(row.product_kind).toBe("SPOT");
      const [{ count }] = await sql<{ count: string }[]>`select count(*)::text as count from public.ledger_accounts where financial_account_id = ${row.id}`;
      expect(count).toBe("2");
    });

    it("rejects PERP_FUTURES accounts that are not PAPER and USD", async () => {
      const ownerId = await owner();
      await expect(sql`insert into public.financial_accounts (owner_id, mode, base_currency_code, product_kind) values (${ownerId}, 'PAPER', 'NOK', 'PERP_FUTURES')`).rejects.toThrow();
      await expect(sql`insert into public.financial_accounts (owner_id, mode, base_currency_code, product_kind) values (${ownerId}, 'SIMULATION', 'USD', 'PERP_FUTURES')`).rejects.toThrow();
    });

    it("refuses to change product_kind after creation", async () => {
      const { financialAccountId } = await perpAccount();
      await expect(sql`update public.financial_accounts set product_kind = 'SPOT' where id = ${financialAccountId}`).rejects.toThrow(/PRODUCT_KIND_IMMUTABLE/);
    });

    it("allows one PERP_FUTURES account per owner", async () => {
      const { ownerId } = await perpAccount();
      await expect(perpAccount(ownerId)).rejects.toThrow();
    });

    it("refuses a standing paper policy on a PERP_FUTURES account", async () => {
      const { financialAccountId } = await perpAccount();
      await expect(sql`
        insert into public.standing_paper_policies (policy_id, financial_account_id, policy_version, status, policy_json)
        values (${randomUUID()}, ${financialAccountId}, 'standing-paper-policy/v1', 'DRAFT', '{}'::jsonb)`).rejects.toThrow(/STANDING_PAPER_REQUIRES_ACTIVE_PAPER_NOK_ACCOUNT/);
    });

    it("refuses perp journals on SPOT accounts and spot settlements on PERP accounts", async () => {
      const ownerId = await owner();
      const [spot] = await sql<{ id: string }[]>`insert into public.financial_accounts (owner_id, mode, base_currency_code) values (${ownerId}, 'PAPER', 'NOK') returning id`;
      await expect(sql`insert into public.ledger_transactions (financial_account_id, transaction_type, occurred_at, narrative) values (${spot.id}, 'SIMULATED_PERP_OPEN', now(), 'x')`)
        .rejects.toThrow(/PERP_JOURNAL_REQUIRES_PERP_ACCOUNT/);
      const { financialAccountId } = await perpAccount();
      await expect(sql`insert into public.ledger_transactions (financial_account_id, transaction_type, occurred_at, narrative) values (${financialAccountId}, 'SIMULATED_BUY_SETTLEMENT', now(), 'x')`)
        .rejects.toThrow(/SPOT_JOURNAL_REQUIRES_SPOT_ACCOUNT/);
    });

    it("installs append-only triggers on every perp paper table", async () => {
      const rows = await sql<{ relname: string }[]>`
        select c.relname from pg_trigger t join pg_class c on c.oid = t.tgrelid
        where c.relname like 'perp_paper_%' and t.tgname like '%immutable' order by c.relname`;
      expect(rows.map((row) => row.relname)).toEqual([
        "perp_paper_funding_postings", "perp_paper_position_closes", "perp_paper_positions", "perp_paper_rejections", "perp_paper_runs",
      ]);
    });

  });

  describe("repository write", () => {
    const repositories: PerpPaperRepository[] = [];
    function repository(): PerpPaperRepository {
      const created = new PerpPaperRepository(testUrl!, { ssl: false });
      repositories.push(created);
      return created;
    }
    afterAll(async () => { await Promise.all(repositories.map((item) => item.close())); });

    async function sqlBalances(financialAccountId: string): Promise<Record<string, bigint>> {
      const rows = await sql<{ code: string; balance: string }[]>`
        select la.code, coalesce(sum(case when le.direction = la.normal_balance then le.amount_atoms else -le.amount_atoms end), 0)::text as balance
        from public.ledger_accounts la left join public.ledger_entries le on le.ledger_account_id = la.id
        where la.financial_account_id = ${financialAccountId} group by la.code`;
      return Object.fromEntries(rows.map((row) => [row.code, BigInt(row.balance)]));
    }
    async function count(table: string, financialAccountId: string): Promise<number> {
      const [row] = await sql<{ n: number }[]>`select count(*)::int as n from ${sql(table)} where financial_account_id = ${financialAccountId}`;
      return row.n;
    }

    it("creates one owned PERP_FUTURES account under concurrent requests", async () => {
      const actor = await owner();
      const repo = repository();
      const results = await Promise.all([repo.createOwnedPerpPaperAccount(actor), repo.createOwnedPerpPaperAccount(actor), repo.createOwnedPerpPaperAccount(actor)]);
      expect(new Set(results.map((result) => result.financialAccountId)).size).toBe(1);
      expect(results.filter((result) => result.created)).toHaveLength(1);
      const [row] = await sql<{ mode: string; base_currency_code: string; product_kind: string }[]>`select mode, base_currency_code, product_kind from public.financial_accounts where id = ${results[0].financialAccountId}`;
      expect(row).toEqual({ mode: "PAPER", base_currency_code: "USD", product_kind: "PERP_FUTURES" });
    });

    it("persists a replay whose ledger balances equal the in-memory simulation", async () => {
      const actor = await owner();
      const repo = repository();
      const { financialAccountId } = await repo.createOwnedPerpPaperAccount(actor);
      const replay = crashReplay();
      const stored = await repo.persistReplayRun({ actorId: actor, financialAccountId, idempotencyKey: "run-1", replay });
      expect(stored.replayed).toBe(false);
      const memory = runPerpPaperReplay({ ...replay, financialAccountId });
      expect(stored.summary).toEqual(memory.summary);
      const entries = memory.state.journals.flatMap((journal) => journal.entries);
      const balances = await sqlBalances(financialAccountId);
      for (const account of Object.values(memory.state.accounts)) {
        expect(balances[account.code]).toBe(calculateAccountBalance(entries, account));
      }
      expect(await count("perp_paper_positions", financialAccountId)).toBe(memory.state.closed.length + memory.state.positions.length);
      expect(await count("perp_paper_position_closes", financialAccountId)).toBe(memory.state.closed.length);
      expect(await count("perp_paper_rejections", financialAccountId)).toBe(memory.rejections.length);
      const [{ n }] = await sql<{ n: number }[]>`select count(*)::int as n from public.audit_events where financial_account_id = ${financialAccountId}`;
      expect(n).toBe(1);
    });

    it("returns the stored run for the same key and input, and conflicts on a different input", async () => {
      const actor = await owner();
      const repo = repository();
      const { financialAccountId } = await repo.createOwnedPerpPaperAccount(actor);
      const first = await repo.persistReplayRun({ actorId: actor, financialAccountId, idempotencyKey: "same", replay: crashReplay() });
      const again = await repo.persistReplayRun({ actorId: actor, financialAccountId, idempotencyKey: "same", replay: crashReplay() });
      expect(again).toEqual({ ...first, replayed: true });
      await expect(repo.persistReplayRun({ actorId: actor, financialAccountId, idempotencyKey: "same", replay: { ...crashReplay(), leverage: 2n } }))
        .rejects.toThrow(/IDEMPOTENCY_CONFLICT/);
      await expect(repo.persistReplayRun({ actorId: actor, financialAccountId, idempotencyKey: "other", replay: crashReplay() }))
        .rejects.toThrow(/PERP_ACCOUNT_NOT_EMPTY/);
      expect(await count("perp_paper_runs", financialAccountId)).toBe(1);
    });

    it("refuses another owner's account and SPOT accounts", async () => {
      const actor = await owner();
      const stranger = await owner();
      const repo = repository();
      const { financialAccountId } = await repo.createOwnedPerpPaperAccount(actor);
      await expect(repo.persistReplayRun({ actorId: stranger, financialAccountId, idempotencyKey: "x", replay: flatReplay() })).rejects.toThrow(/PERP_ACCOUNT_NOT_ELIGIBLE/);
      const [spot] = await sql<{ id: string }[]>`insert into public.financial_accounts (owner_id, mode, base_currency_code) values (${actor}, 'PAPER', 'USD') returning id`;
      await expect(repo.persistReplayRun({ actorId: actor, financialAccountId: spot.id, idempotencyKey: "x", replay: flatReplay() })).rejects.toThrow(/PERP_ACCOUNT_NOT_ELIGIBLE/);
    });

    it("stores exactly one run under concurrent persists of the same request", async () => {
      const actor = await owner();
      const { financialAccountId } = await repository().createOwnedPerpPaperAccount(actor);
      const results = await Promise.all([repository(), repository()].map((repo) =>
        repo.persistReplayRun({ actorId: actor, financialAccountId, idempotencyKey: "race", replay: crashReplay() })));
      expect(results.filter((result) => !result.replayed)).toHaveLength(1);
      expect(results[0].runId).toBe(results[1].runId);
      expect(await count("perp_paper_runs", financialAccountId)).toBe(1);
    });

    it.each(["JOURNALS", "POSITIONS"] as const)("leaves no rows after a failure injected after %s", async (failAfter) => {
      const actor = await owner();
      const repo = repository();
      const { financialAccountId } = await repo.createOwnedPerpPaperAccount(actor);
      await expect(repo.persistReplayRun({ actorId: actor, financialAccountId, idempotencyKey: "boom", replay: crashReplay(), failAfter })).rejects.toThrow(/INJECTED_FAILURE/);
      for (const table of ["ledger_transactions", "idempotency_records", "audit_events", "perp_paper_runs", "perp_paper_positions", "perp_paper_position_closes", "perp_paper_funding_postings", "perp_paper_rejections"]) {
        expect(await count(table, financialAccountId)).toBe(0);
      }
    });

    it("stores a run with no trades as just the starting deposit", async () => {
      const actor = await owner();
      const repo = repository();
      const { financialAccountId } = await repo.createOwnedPerpPaperAccount(actor);
      const stored = await repo.persistReplayRun({ actorId: actor, financialAccountId, idempotencyKey: "flat", replay: flatReplay() });
      expect(stored.summary.trades).toBe(0);
      expect(await count("ledger_transactions", financialAccountId)).toBe(1);
      expect((await sqlBalances(financialAccountId)).CASH).toBe(10_000_000n);
      const status = await repo.loadOwnedPerpPaperStatus(actor);
      expect(status.account?.openPositions).toEqual([]);
      expect(status.account?.recentCloses).toEqual([]);
      expect(status.account?.latestRun?.summary.trades).toBe(0);
      const rebuilt = await repo.rebuildPerpAccountState(financialAccountId);
      expect([rebuilt.journals.length, rebuilt.positions.length, rebuilt.closed.length]).toEqual([1, 0, 0]);
    });

    it("grants the owner reads of every perp table, a stranger none, and anon nothing", async () => {
      const actor = await owner();
      const stranger = await owner();
      const repo = repository();
      const { financialAccountId } = await repo.createOwnedPerpPaperAccount(actor);
      await repo.persistReplayRun({ actorId: actor, financialAccountId, idempotencyKey: "rls", replay: crashReplay() });
      const tables = ["perp_paper_runs", "perp_paper_positions", "perp_paper_position_closes", "perp_paper_funding_postings", "perp_paper_rejections"];
      const visible = async (actorId: string) => sql.begin(async (tx) => {
        await tx`set local role authenticated`;
        await tx`select set_config('request.jwt.claim.sub', ${actorId}, true)`;
        const counts: Record<string, number> = {};
        for (const table of tables) {
          const [row] = await tx<{ n: number }[]>`select count(*)::int as n from ${tx(table)} where financial_account_id = ${financialAccountId}`;
          counts[table] = row.n;
        }
        return counts;
      });
      const mine = await visible(actor);
      for (const table of tables) expect(mine[table]).toBeGreaterThan(0);
      expect(Object.values(await visible(stranger))).toEqual([0, 0, 0, 0, 0]);
      for (const table of tables) {
        await expect(sql.begin(async (tx) => {
          await tx`set local role anon`;
          return tx`select 1 from ${tx(table)} limit 1`;
        })).rejects.toThrow(/permission denied/);
      }
    });

    it("refuses perp rows that link to another account's run or journal, or to the wrong journal type", async () => {
      const actorA = await owner();
      const actorB = await owner();
      const repo = repository();
      const a = await repo.createOwnedPerpPaperAccount(actorA);
      const b = await repo.createOwnedPerpPaperAccount(actorB);
      await repo.persistReplayRun({ actorId: actorA, financialAccountId: a.financialAccountId, idempotencyKey: "a", replay: crashReplay() });
      await repo.persistReplayRun({ actorId: actorB, financialAccountId: b.financialAccountId, idempotencyKey: "b", replay: crashReplay() });
      const [runB] = await sql<{ id: string }[]>`select id from public.perp_paper_runs where financial_account_id = ${b.financialAccountId}`;
      await expect(sql`insert into public.perp_paper_rejections (run_id, financial_account_id, decided_at, side, codes)
        values (${runB.id}, ${a.financialAccountId}, now(), 'LONG', ${sql.array(["DAILY_LOSS_HALT"])})`).rejects.toThrow();
      const [posA] = await sql<{ position_id: string; open_ledger_transaction_id: string }[]>`
        select position_id, open_ledger_transaction_id from public.perp_paper_positions where financial_account_id = ${a.financialAccountId} limit 1`;
      const [openB] = await sql<{ id: string }[]>`select id from public.ledger_transactions where financial_account_id = ${b.financialAccountId} and transaction_type = 'SIMULATED_PERP_OPEN' limit 1`;
      const [runA] = await sql<{ id: string }[]>`select id from public.perp_paper_runs where financial_account_id = ${a.financialAccountId}`;
      const positionWith = (openTx: string) => sql`insert into public.perp_paper_positions (financial_account_id, position_id, run_id, instrument_id, side, quantity_atoms, quantity_scale,
          entry_price_atoms, price_scale, leverage, margin_minor, open_fee_minor, stop_price_atoms, liquidation_price_atoms, opened_at, open_ledger_transaction_id)
        values (${a.financialAccountId}, ${`probe-${randomUUID()}`}, ${runA.id}, 'BTC-USD-PERP', 'LONG', 1, 4, 1, 2, 3, 1, 1, 1, 1, now(), ${openTx})`;
      await expect(positionWith(openB.id)).rejects.toThrow(/PERP_LINK_ACCOUNT_MISMATCH/);
      const [depositA] = await sql<{ id: string }[]>`select id from public.ledger_transactions where financial_account_id = ${a.financialAccountId} and transaction_type = 'VIRTUAL_DEPOSIT'`;
      await expect(positionWith(depositA.id)).rejects.toThrow(/PERP_LINK_TYPE_MISMATCH/);
      await expect(sql`insert into public.perp_paper_funding_postings (financial_account_id, position_id, funding_at, amount_minor, ledger_transaction_id)
        values (${a.financialAccountId}, ${posA.position_id}, now(), 1, ${posA.open_ledger_transaction_id})`).rejects.toThrow(/PERP_LINK_TYPE_MISMATCH|duplicate key/);
    });

    it("treats the same replay with keys in another order as the same request", async () => {
      const actor = await owner();
      const repo = repository();
      const { financialAccountId } = await repo.createOwnedPerpPaperAccount(actor);
      const replay = crashReplay();
      const first = await repo.persistReplayRun({ actorId: actor, financialAccountId, idempotencyKey: "order", replay });
      const reordered = {
        leverage: replay.leverage,
        funding: replay.funding.map((event) => ({ ratePpm: event.ratePpm, fundingTime: event.fundingTime, instrumentId: event.instrumentId })),
        bars: replay.bars.map((bar) => ({ close: bar.close, availableAt: bar.availableAt, closeTime: bar.closeTime, openTime: bar.openTime, instrumentId: bar.instrumentId })),
        startingCashMinor: replay.startingCashMinor,
      };
      const again = await repo.persistReplayRun({ actorId: actor, financialAccountId, idempotencyKey: "order", replay: reordered });
      expect(again).toEqual({ ...first, replayed: true });
    });

    it("rejects a stored position update after a persisted run", async () => {
      const actor = await owner();
      const repo = repository();
      const { financialAccountId } = await repo.createOwnedPerpPaperAccount(actor);
      await repo.persistReplayRun({ actorId: actor, financialAccountId, idempotencyKey: "imm", replay: crashReplay() });
      await expect(sql`update public.perp_paper_positions set leverage = 2 where financial_account_id = ${financialAccountId}`).rejects.toThrow(/append-only/);
    });
  });

  describe("rebuild and owner status", () => {
    const repositories: PerpPaperRepository[] = [];
    function repository(): PerpPaperRepository {
      const created = new PerpPaperRepository(testUrl!, { ssl: false });
      repositories.push(created);
      return created;
    }
    afterAll(async () => { await Promise.all(repositories.map((item) => item.close())); });

    function normalized(journals: readonly LedgerTransaction[]) {
      return journals.map((journal) => ({
        id: journal.id,
        type: journal.type,
        occurredAt: journal.occurredAt.toISOString(),
        entries: journal.entries
          .map((entry) => `${entry.ledgerAccount.id}|${entry.direction}|${entry.amountAtoms}`)
          .sort(),
      }));
    }

    it("rebuilds the same journals, open positions and closed records as the in-memory replay", async () => {
      const actor = await owner();
      const repo = repository();
      const { financialAccountId } = await repo.createOwnedPerpPaperAccount(actor);
      const replay = crashReplay();
      await repo.persistReplayRun({ actorId: actor, financialAccountId, idempotencyKey: "rebuild", replay });
      const memory = runPerpPaperReplay({ ...replay, financialAccountId });
      const rebuilt = await repo.rebuildPerpAccountState(financialAccountId);
      expect(rebuilt.accounts).toEqual(memory.state.accounts);
      expect(normalized(rebuilt.journals)).toEqual(normalized(memory.state.journals));
      expect(rebuilt.positions).toEqual(memory.state.positions);
      expect(rebuilt.closed).toEqual(memory.state.closed);
    });

    it("shows the owner their balances, positions and latest run, and nothing to another owner", async () => {
      const actor = await owner();
      const repo = repository();
      const { financialAccountId } = await repo.createOwnedPerpPaperAccount(actor);
      const replay = crashReplay();
      const stored = await repo.persistReplayRun({ actorId: actor, financialAccountId, idempotencyKey: "status", replay });
      const memory = runPerpPaperReplay({ ...replay, financialAccountId });
      const entries = memory.state.journals.flatMap((journal) => journal.entries);
      const status = await repo.loadOwnedPerpPaperStatus(actor);
      expect(status.mode).toBe("PAPER");
      expect(status.account?.financialAccountId).toBe(financialAccountId);
      expect(status.account?.cashMinor).toBe(calculateAccountBalance(entries, memory.state.accounts.cash).toString());
      expect(status.account?.marginPostedMinor).toBe(calculateAccountBalance(entries, memory.state.accounts.marginPosted).toString());
      expect(status.account?.realizedPnlMinor).toBe(calculateAccountBalance(entries, memory.state.accounts.realizedPnl).toString());
      expect(status.account?.openPositions).toHaveLength(memory.state.positions.length);
      expect(status.account?.recentCloses).toHaveLength(memory.state.closed.length);
      const closedTimes = (status.account?.recentCloses ?? []).map((close) => close.closedAt);
      expect(closedTimes).toEqual([...closedTimes].sort().reverse());
      expect(status.account?.latestRun?.runId).toBe(stored.runId);
      expect(status.account?.latestRun?.summary.liquidations).toBe(1);
      expect(status.account?.latestRun?.summary.netMinor).toBe(memory.summary.netMinor.toString());
      expect(() => JSON.stringify(status)).not.toThrow();
      const stranger = await owner();
      expect((await repo.loadOwnedPerpPaperStatus(stranger)).account).toBeNull();
    });

    it("caps recent closes at 50", async () => {
      const actor = await owner();
      const repo = repository();
      const { financialAccountId } = await repo.createOwnedPerpPaperAccount(actor);
      const bars = barsFromCloses("BTC-USD-PERP", Date.UTC(2026, 0, 1), closes(300, 1_000_000_000n, 10_005n));
      const stored = await repo.persistReplayRun({ actorId: actor, financialAccountId, idempotencyKey: "many", replay: { startingCashMinor: 10_000_000n, bars, funding: [], leverage: 3n } });
      expect(stored.summary.trades).toBeGreaterThan(50);
      const status = await repo.loadOwnedPerpPaperStatus(actor);
      expect(status.account?.recentCloses).toHaveLength(50);
    });
  });

  describe("market data and shadow storage", () => {
    const stores: PerpMarketRepository[] = [];
    function store(): PerpMarketRepository {
      const created = new PerpMarketRepository(testUrl!, { ssl: false });
      stores.push(created);
      return created;
    }
    afterAll(async () => { await Promise.all(stores.map((item) => item.close())); });
    const H = 3_600_000;
    let base = Date.UTC(2027, 0, 1);
    function storedBars(count: number, step = 10_005n) {
      base += 1_000 * H; // fresh time range per test
      const start = base;
      return closes(count, 1_000_000_000n, step).map((atoms, index) => ({
        instrumentId: "BTC-USD-PERP" as const, openTime: start + index * H, closeTime: start + (index + 1) * H,
        closePriceAtoms: atoms, priceScale: 2 as const, closeOriginal: (Number(atoms) / 100).toFixed(2), availableAt: start + (index + 1) * H + 120_000,
      }));
    }

    it("stores bars idempotently and refuses a revised close", async () => {
      const bars = storedBars(5);
      await store().runExclusive(async (session) => {
        const runId = await session.startRun(Date.now());
        expect(await session.insertBars(bars, runId)).toBe(5);
        expect(await session.insertBars(bars, runId)).toBe(0);
        const loaded = await session.loadBars("BTC-USD-PERP", bars[0].openTime);
        expect(loaded.map((bar) => bar.closePriceAtoms)).toEqual(bars.map((bar) => bar.closePriceAtoms));
        await session.finishRun(runId, "OK", { "BTC-USD-PERP": "OK" }, Date.now());
      });
      await expect(store().runExclusive(async (session) => {
        const runId = await session.startRun(Date.now());
        await session.insertBars([{ ...bars[2], closePriceAtoms: bars[2].closePriceAtoms + 1n }], runId);
      })).rejects.toThrow(/MARKET_DATA_REVISION/);
    });

    it("stores funding idempotently and refuses a revised rate", async () => {
      const at = storedBars(1)[0].closeTime;
      const events = [{ instrumentId: "ETH-USD-PERP" as const, fundingTime: at, ratePpm: -12n }];
      await store().runExclusive(async (session) => {
        expect(await session.insertFunding(events, at + 1)).toBe(1);
        expect(await session.insertFunding(events, at + 2)).toBe(0);
        expect(await session.loadFunding("ETH-USD-PERP", at - 1)).toEqual(events);
      });
      await expect(store().runExclusive((session) => session.insertFunding([{ ...events[0], ratePpm: 5n }], at + 3))).rejects.toThrow(/MARKET_DATA_REVISION/);
    });

    it("stores one prediction per bar, its score, and exposes it in the status", async () => {
      const bars = storedBars(60);
      const repo = store();
      let saved: ReturnType<typeof predictDirection> | undefined;
      await repo.runExclusive(async (session) => {
        const runId = await session.startRun(Date.now());
        await session.insertBars(bars, runId);
        const series = bars.map((bar) => ({ instrumentId: bar.instrumentId, openTime: bar.openTime, closeTime: bar.closeTime, availableAt: bar.closeTime + 60_000, close: { currencyCode: "USD", priceAtoms: bar.closePriceAtoms, priceScale: 2 } }));
        const decisionIndex = 50;
        const prediction = predictDirection(series.slice(0, decisionIndex + 1) as never, series[decisionIndex].availableAt);
        await session.insertPrediction(prediction, "LIVE", runId, null);
        saved = prediction;
        expect([...(await session.predictedCloseTimes("BTC-USD-PERP", 0))]).toContain(bars[decisionIndex].closeTime);
        const unscored = await session.unscoredPredictions("BTC-USD-PERP");
        const mine = unscored.find((item) => item.prediction.decisionBarCloseTime === bars[decisionIndex].closeTime)!;
        expect(mine.prediction).toEqual(prediction);
        expect(mine.mode).toBe("LIVE");
        await session.insertScore(scorePrediction(mine.prediction, series as never, [], series.at(-1)!.availableAt));
        expect((await session.unscoredPredictions("BTC-USD-PERP")).some((item) => item.prediction.decisionBarCloseTime === bars[decisionIndex].closeTime)).toBe(false);
        await session.finishRun(runId, "OK", { "BTC-USD-PERP": "OK" }, Date.now());
      });
      await expect(repo.runExclusive(async (session) => {
        const runId = await session.startRun(Date.now());
        await session.insertPrediction(saved!, "BACKFILL", runId, null);
      })).rejects.toThrow(/duplicate key/);
      const status = await repo.loadShadowStatus(bars.at(-1)!.closeTime + H);
      const btc = status.instruments.find((item) => item.instrumentId === "BTC-USD-PERP")!;
      expect(btc.latestMark?.priceAtoms).toBe(bars.at(-1)!.closePriceAtoms.toString());
      expect(btc.freshness).toBe("FRESH");
      expect(btc.scoreboardAll.total).toBeGreaterThanOrEqual(1); // a LIVE row without an observed time is not in the v2 gate
      expect(status.lastRun?.outcome).toBe("OK");
      expect(() => JSON.stringify(status)).not.toThrow();
    });

    it("runs a tick end to end, keeping one instrument's revision out of the other's writes", async () => {
      const start = Date.UTC(2029, 0, 1);
      const candleJson = (hours: number, override?: Record<number, string>) => ({
        candles: Array.from({ length: hours }, (_, i) => ({ time: start + i * H, open: "0", high: "0", low: "0", close: override?.[i] ?? (100_000 + i * 10).toFixed(2), volume: 1 })),
        more_candles: false,
      });
      const source = (btc: unknown, eth: unknown) => ({
        fetchMarkCandles: async (id: string) => ({ status: "OK" as const, json: id === "BTC-USD-PERP" ? btc : eth, fetchedAt: now }),
        fetchFundingRates: async () => ({ status: "FAILED" as const, reason: "HTTP_STATUS" as const }),
        fetchMinuteMarks: async () => ({ status: "FAILED" as const, reason: "HTTP_STATUS" as const }),
      });
      let now = start + 72 * H + 30 * 60_000;
      const repo = store();
      const both = ["BTC-USD-PERP", "ETH-USD-PERP"] as const;
      const first = await runFuturesShadowTick({ source: source(candleJson(73), candleJson(73)), store: repo, now: () => now, instruments: both });
      expect(first.outcome).toBe("OK");
      expect(first.instruments["ETH-USD-PERP"]).toMatchObject({ barsInserted: 72, predictionsInserted: 24, scoresInserted: 20 });
      now += H;
      const second = await runFuturesShadowTick({ source: source(candleJson(74, { 3: "1.00" }), candleJson(74)), store: repo, now: () => now, instruments: both });
      expect(second.outcome).toBe("PARTIAL");
      expect(second.instruments["BTC-USD-PERP"].status).toMatch(/MARKET_DATA_REVISION/);
      expect(second.instruments["ETH-USD-PERP"]).toMatchObject({ barsInserted: 1, predictionsInserted: 1 });
      await repo.runExclusive(async (session) => {
        expect((await session.loadBars("BTC-USD-PERP", start)).length).toBe(72);
        expect((await session.loadBars("ETH-USD-PERP", start)).length).toBe(73);
      });
      const status = await repo.loadShadowStatus(now);
      expect(status.lastRun?.outcome).toBe("PARTIAL");
    });

    it("stores a LIVE prediction's observed time and its v2 score, and counts only those in the gate", async () => {
      base = Date.UTC(2035, 0, 1); // the most recent rows, so they appear in the status's recent list
      const bars = storedBars(60);
      const repo = store();
      const series = bars.map((bar) => ({ instrumentId: bar.instrumentId, openTime: bar.openTime, closeTime: bar.closeTime, availableAt: bar.closeTime + 60_000, close: { currencyCode: "USD", priceAtoms: bar.closePriceAtoms, priceScale: 2 } }));
      const index = 55;
      const prediction = predictDirection(series.slice(0, index + 1) as never, series[index].availableAt);
      const observedAt = bars[index].closeTime + 7 * 60_000 + 30_000;
      const entryTime = observedEntryMinute(observedAt);
      await repo.runExclusive(async (session) => {
        const runId = await session.startRun(Date.now());
        await session.insertBars(bars, runId);
        await session.insertPrediction(prediction, "LIVE", runId, observedAt);
        const mine = (await session.unscoredPredictions("BTC-USD-PERP")).find((item) => item.prediction.decisionBarCloseTime === bars[index].closeTime)!;
        expect(mine.observedAt).toBe(observedAt);
        await session.insertScore(scoreObservedPrediction(prediction, observedAt,
          { time: entryTime, priceAtoms: 1_000_000_000n, priceScale: 2 }, { time: entryTime + 4 * H, priceAtoms: 1_001_000_000n, priceScale: 2 }, []));
        await session.finishRun(runId, "OK", { "BTC-USD-PERP": "OK" }, Date.now());
      });
      await expect(repo.runExclusive(async (session) => {
        const runId = await session.startRun(Date.now());
        await session.insertPrediction({ ...prediction, decisionBarCloseTime: bars[index - 1].closeTime }, "BACKFILL", runId, observedAt);
      })).rejects.toThrow(/perp_shadow_predictions_observed_live_only/);
      // An older deployment must not bar-close score an observed prediction, and v2 needs an observed prediction.
      const other = predictDirection(series.slice(0, index) as never, series[index - 1].availableAt);
      await expect(repo.runExclusive(async (session) => {
        const runId = await session.startRun(Date.now());
        await session.insertPrediction(other, "LIVE", runId, observedAt - H);
        await session.insertScore(scorePrediction(other, series as never, [], series.at(-1)!.availableAt));
      })).rejects.toThrow(/basis does not match/);
      await expect(repo.runExclusive(async (session) => {
        const runId = await session.startRun(Date.now());
        await session.insertPrediction(other, "LIVE", runId, null);
        const entry = observedEntryMinute(observedAt - H);
        await session.insertScore(scoreObservedPrediction(other, observedAt - H,
          { time: entry, priceAtoms: 1_000_000_000n, priceScale: 2 }, { time: entry + 4 * H, priceAtoms: 1_000_000_000n, priceScale: 2 }, []));
      })).rejects.toThrow(/basis does not match/);
      const status = await repo.loadShadowStatus(bars.at(-1)!.closeTime + H);
      const btc = status.instruments.find((item) => item.instrumentId === "BTC-USD-PERP")!;
      const view = btc.recent.find((item) => item.decisionBarCloseTime === new Date(bars[index].closeTime).toISOString())!;
      expect(view).toMatchObject({ scoringBasis: "OBSERVED_MINUTE", decisionDelayMs: "450000" });
      expect(btc.scoreboardLive.total).toBeGreaterThanOrEqual(1);
      expect(btc.scoreboardLive.total).toBeLessThan(btc.scoreboardAll.total); // the earlier v1 LIVE rows stay out of the gate
    });

    it("creates the shadow dispatch clock function, closed to client roles", async () => {
      const [row] = await sql<{ anon: boolean; authenticated: boolean }[]>`
        select has_function_privilege('anon', 'public.dispatch_futures_shadow_tick()', 'execute') as anon,
               has_function_privilege('authenticated', 'public.dispatch_futures_shadow_tick()', 'execute') as authenticated`;
      expect(row).toEqual({ anon: false, authenticated: false });
    });

    it("creates the mark monitor dispatch function, closed to client roles", async () => {
      const [row] = await sql<{ anon: boolean; authenticated: boolean }[]>`
        select has_function_privilege('anon', 'public.dispatch_perp_mark_monitor()', 'execute') as anon,
               has_function_privilege('authenticated', 'public.dispatch_perp_mark_monitor()', 'execute') as authenticated`;
      expect(row).toEqual({ anon: false, authenticated: false });
      // Without the Vault secret the function does nothing. The local database has no Vault, so a rolled-back stub stands in.
      const outcome = await sql.begin(async (tx) => {
        await tx.unsafe("create schema vault");
        await tx.unsafe("create view vault.decrypted_secrets as select null::text as name, null::text as decrypted_secret where false");
        const [called] = await tx<{ id: string | null }[]>`select public.dispatch_perp_mark_monitor()::text as id`;
        throw Object.assign(new Error("rollback"), { id: called.id });
      }).catch((error: Error & { id?: string | null }) => error);
      expect((outcome as { id?: string | null }).id).toBeNull();
    });

    it("stores v2 shadow predictions and observed scores in their own tables, closed to client roles", async () => {
      base = Date.UTC(2036, 0, 1);
      const bars = storedBars(140);
      const series = bars.map((bar) => ({ instrumentId: bar.instrumentId, openTime: bar.openTime, closeTime: bar.closeTime, availableAt: bar.closeTime + 60_000, close: { currencyCode: "USD", priceAtoms: bar.closePriceAtoms, priceScale: 2 } }));
      const index = 130;
      const prediction = predictDirection(series.slice(0, index + 1) as never, series[index].availableAt, DIRECTIONAL_SIGNAL_V2);
      expect(prediction.version).toBe("directional-signal/v2");
      const observedAt = bars[index].closeTime + 7 * 60_000 + 30_000;
      const entryTime = observedEntryMinute(observedAt);
      const repo = store();
      await repo.runExclusive(async (session) => {
        const runId = await session.startRun(Date.now());
        await session.insertBars(bars, runId);
        await session.insertPredictionV2(prediction, runId, observedAt);
        expect((await session.predictedCloseTimesV2("BTC-USD-PERP", bars[0].closeTime)).has(bars[index].closeTime)).toBe(true);
        const [mine] = await session.unscoredPredictionsV2("BTC-USD-PERP");
        expect(mine.observedAt).toBe(observedAt);
        expect(mine.prediction.version).toBe("directional-signal/v2");
        expect(mine.prediction.horizonBars).toBe(24);
        await session.insertScoreV2(scoreObservedPrediction(prediction, observedAt,
          { time: entryTime, priceAtoms: 1_000_000_000n, priceScale: 2 }, { time: entryTime + 24 * H, priceAtoms: 1_010_000_000n, priceScale: 2 }, []));
        expect(await session.unscoredPredictionsV2("BTC-USD-PERP")).toHaveLength(0);
        await session.finishRun(runId, "OK", { "BTC-USD-PERP": "OK" }, Date.now());
      });
      const status = await repo.loadShadowStatus(Date.now());
      const v2 = status.instruments.find((item) => item.instrumentId === "BTC-USD-PERP")!.v2;
      expect(v2?.scoreboard.total).toBe(1);
      expect(v2?.horizonBars).toBe(24);
      expect(v2?.scoreboard.scoredDirectional).toBe(prediction.direction === "FLAT" ? 0 : 1);
      expect(v2?.latestDirection).toBe(prediction.direction);
      // v1 tables never see it.
      const [v1] = await sql<{ n: string }[]>`select count(*)::text as n from public.perp_shadow_predictions where signal_version = 'directional-signal/v2'`;
      expect(v1.n).toBe("0");
      await expect(sql`insert into public.perp_shadow_predictions (instrument_id, decision_bar_close_time, direction, reason_code, mode, signal_version, input_hash, prediction, created_run_id)
        select 'BTC-USD-PERP', now(), 'FLAT', 'X', 'LIVE', 'directional-signal/v2', repeat('a', 64), '{}'::jsonb, id from public.perp_shadow_runs limit 1`).rejects.toThrow();
      await expect(sql`update public.perp_shadow_v2_scores set hit = true`).rejects.toThrow(/append-only/);
      await expect(sql`delete from public.perp_shadow_v2_predictions`).rejects.toThrow(/append-only/);
      for (const table of ["perp_shadow_v2_predictions", "perp_shadow_v2_scores"]) {
        const [row] = await sql<{ rls: boolean }[]>`select relrowsecurity as rls from pg_class where oid = ${`public.${table}`}::regclass`;
        expect(row.rls).toBe(true);
        for (const role of ["anon", "authenticated"]) {
          await expect(sql.begin(async (tx) => {
            await tx`set local role ${tx.unsafe(role)}`;
            return tx.unsafe(`select 1 from public.${table} limit 1`);
          })).rejects.toThrow(/permission denied/);
        }
      }
    });

    it("creates perp_mark_ticks closed to client roles", async () => {
      const [table] = await sql<{ rls: boolean }[]>`select relrowsecurity as rls from pg_class where oid = 'public.perp_mark_ticks'::regclass`;
      expect(table.rls).toBe(true);
      for (const role of ["anon", "authenticated"]) {
        await expect(sql.begin(async (tx) => {
          await tx`set local role ${tx.unsafe(role)}`;
          return tx`select 1 from public.perp_mark_ticks limit 1`;
        })).rejects.toThrow(/permission denied/);
      }
    });

    it("perp_mark_ticks is append only", async () => {
      const minute = new Date(Date.UTC(2026, 11, 13, 12, 0));
      await sql`insert into public.perp_mark_ticks (instrument_id, minute_open_time, mark_price_atoms, price_scale) values ('BTC-USD-PERP', ${minute}, 4754716, 2) on conflict do nothing`;
      await expect(sql`update public.perp_mark_ticks set mark_price_atoms = 1`).rejects.toThrow(/append-only/);
      await expect(sql`delete from public.perp_mark_ticks`).rejects.toThrow(/append-only/);
    });

    it("rejects a non-positive price or a wrong instrument", async () => {
      const minute = new Date(Date.UTC(2026, 11, 13, 12, 1));
      await expect(sql`insert into public.perp_mark_ticks (instrument_id, minute_open_time, mark_price_atoms, price_scale) values ('BTC-USD-PERP', ${minute}, 0, 2)`).rejects.toThrow();
      await expect(sql`insert into public.perp_mark_ticks (instrument_id, minute_open_time, mark_price_atoms, price_scale) values ('DOGE-USD-PERP', ${minute}, 1, 2)`).rejects.toThrow();
      await expect(sql`insert into public.perp_mark_ticks (instrument_id, minute_open_time, mark_price_atoms, price_scale) values ('BTC-USD-PERP', ${minute}, 1, 3)`).rejects.toThrow();
    });

    it("insert is idempotent", async () => {
      const tick = { instrumentId: "ETH-USD-PERP" as const, minuteOpenTime: Date.UTC(2026, 11, 13, 13, 0), priceAtoms: 310_012n, priceScale: 2 };
      expect(await insertMarkTicks(sql, [tick])).toBe(1);
      expect(await insertMarkTicks(sql, [tick])).toBe(0);
      expect(await insertMarkTicks(sql, [])).toBe(0);
    });

    it("loadMarkHealth reports FRESH, STALE and NO_DATA", async () => {
      const base = Date.UTC(2026, 11, 14, 8, 0);
      const ticks = [0, 1, 2, 4].map((i) => ({ instrumentId: "BTC-USD-PERP" as const, minuteOpenTime: base + i * 60_000, priceAtoms: 4_754_716n + BigInt(i), priceScale: 2 }));
      await insertMarkTicks(sql, ticks);
      // newest BTC minute opens 08:04 and closes 08:05; ETH has no ticks on this day-window, but may on others, so look at BTC only.
      const fresh = (await loadMarkHealth(sql, base + 5 * 60_000 + 60_000)).find((row) => row.instrumentId === "BTC-USD-PERP")!;
      expect(fresh).toMatchObject({ status: "FRESH", ageMs: 60_000, latestPriceAtoms: "4754720", priceScale: 2 });
      const stale = (await loadMarkHealth(sql, base + 5 * 60_000 + 180_001)).find((row) => row.instrumentId === "BTC-USD-PERP")!;
      expect(stale.status).toBe("STALE");
      expect(fresh.missingMinutesLastHour).toBeGreaterThan(0);
      const none = await loadMarkHealth(sql, Date.UTC(2020, 0, 1));
      expect(none.map((row) => row.status)).toEqual(["NO_DATA", "NO_DATA"]);
      expect(none.every((row) => row.latestPriceAtoms === null && row.ageMs === null)).toBe(true);
    });

    it("keeps market and shadow tables append-only and closed to client roles", async () => {
      await expect(sql`update public.perp_market_bars set close_original = 'x'`).rejects.toThrow(/append-only/);
      for (const table of ["perp_market_bars", "perp_funding_rates", "perp_shadow_runs", "perp_shadow_predictions", "perp_shadow_scores"]) {
        for (const role of ["anon", "authenticated"]) {
          await expect(sql.begin(async (tx) => {
            await tx`set local role ${tx.unsafe(role)}`;
            return tx`select 1 from ${tx(table)} limit 1`;
          })).rejects.toThrow(/permission denied/);
        }
      }
    });
  });
});
