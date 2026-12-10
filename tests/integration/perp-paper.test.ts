import { randomUUID } from "node:crypto";
import postgres, { type Sql } from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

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

    it("grants owner-only reads to authenticated and nothing to anon", async () => {
      const { financialAccountId } = await perpAccount();
      const stranger = await owner();
      const visible = await sql.begin(async (tx) => {
        await tx`set local role authenticated`;
        await tx`select set_config('request.jwt.claim.sub', ${stranger}, true)`;
        return tx<{ id: string }[]>`select id from public.perp_paper_runs where financial_account_id = ${financialAccountId}`;
      });
      expect(visible).toEqual([]);
      await expect(sql.begin(async (tx) => {
        await tx`set local role anon`;
        return tx`select 1 from public.perp_paper_positions limit 1`;
      })).rejects.toThrow(/permission denied/);
    });
  });
});
