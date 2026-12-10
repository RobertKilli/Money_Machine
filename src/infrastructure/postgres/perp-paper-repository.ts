import { createHash, randomUUID } from "node:crypto";
import postgres, { type Sql, type TransactionSql } from "postgres";
import { runPerpPaperReplay, type PerpPaperReplayInput, type PerpPaperSummary } from "@/application/futures/run-perp-paper-replay";
import { DIRECTIONAL_SIGNAL_VERSION } from "@/domain/futures/policies";
import {
  getPerpInstrument,
  PERP_EXECUTION_VERSION,
  PERP_INSTRUMENT_REGISTRY_VERSION,
  PERP_MARGIN_VERSION,
  PERP_RISK_POLICY_VERSION,
} from "@/domain/futures/perp/perp-policies";
import { createLedgerTransaction, ledgerEntry, type LedgerTransaction } from "@/domain/ledger/ledger";
import { price, type Price } from "@/domain/financial/price";
import type { DirectionalInstrumentId } from "@/domain/futures/policies";
import { createPerpLedgerAccounts, type PerpLedgerAccounts } from "@/domain/futures/perp/perp-ledger";
import type { PerpAccountState, PerpClosedPosition, PerpOpenPosition } from "@/domain/futures/perp/perp-simulator";
import { PERP_PAPER_RECENT_CLOSES_LIMIT, type PerpPaperStatusReadModel, type PerpPaperSummaryView } from "@/application/futures/perp-paper-status";

export const PERP_PAPER_REPLAY_COMMAND = "PERP_PAPER_REPLAY";

export const PERP_PAPER_POLICY_VERSIONS = Object.freeze({
  signal: DIRECTIONAL_SIGNAL_VERSION,
  instrumentRegistry: PERP_INSTRUMENT_REGISTRY_VERSION,
  margin: PERP_MARGIN_VERSION,
  execution: PERP_EXECUTION_VERSION,
  risk: PERP_RISK_POLICY_VERSION,
});

export type PerpPaperReplayRequest = Omit<PerpPaperReplayInput, "financialAccountId">;

export interface PersistReplayRunInput {
  readonly actorId: string;
  readonly financialAccountId: string;
  readonly idempotencyKey: string;
  readonly replay: PerpPaperReplayRequest;
  /** Test-only failure injection; refused outside the integration test environment. */
  readonly failAfter?: "JOURNALS" | "POSITIONS";
}

export interface PersistReplayRunResult {
  readonly runId: string;
  readonly replayed: boolean;
  readonly summary: PerpPaperSummary;
}

/** Key-sorted JSON with bigints tagged, so key order and number types cannot change the request hash. */
function normalize(value: unknown): unknown {
  if (typeof value === "bigint") return { $type: "bigint", value: value.toString() };
  if (value instanceof Date) return { $type: "date", value: value.toISOString() };
  if (Array.isArray(value)) return value.map(normalize);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([key, item]) => [key, normalize(item)]));
  }
  return value;
}

function canonical(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

export function encodeSummary(summary: PerpPaperSummary): PerpPaperSummaryView {
  return {
    trades: summary.trades,
    wins: summary.wins,
    liquidations: summary.liquidations,
    rejectedProposals: summary.rejectedProposals,
    netMinor: summary.netMinor.toString(),
    maxDrawdownMinor: summary.maxDrawdownMinor.toString(),
    endingEquityMinor: summary.endingEquityMinor.toString(),
  };
}

export function decodePerpPaperSummary(raw: Record<string, unknown>): PerpPaperSummary {
  return Object.freeze({
    trades: Number(raw.trades),
    wins: Number(raw.wins),
    liquidations: Number(raw.liquidations),
    rejectedProposals: Number(raw.rejectedProposals),
    netMinor: BigInt(String(raw.netMinor)),
    maxDrawdownMinor: BigInt(String(raw.maxDrawdownMinor)),
    endingEquityMinor: BigInt(String(raw.endingEquityMinor)),
  });
}

/** Signed funding cost of a funding journal: positive when the position paid. */
function fundingAmount(journal: LedgerTransaction): bigint {
  const entry = journal.entries.find((item) => item.ledgerAccount.code === "PERP_FUNDING");
  if (!entry) throw new Error("PERP_FUNDING_ENTRY_MISSING");
  return entry.direction === "DEBIT" ? entry.amountAtoms : -entry.amountAtoms;
}

/** PostgreSQL unit of work for PAPER perpetual futures accounts. Writes lock the account row. */
export class PerpPaperRepository {
  private readonly client: Sql;

  constructor(connectionString: string, connectionOptions: { readonly ssl?: "require" | false } = {}) {
    if (connectionOptions.ssl === false && process.env.NODE_ENV !== "test") throw new Error("PAPER_DATABASE_SSL_REQUIRED");
    this.client = postgres(connectionString, { max: 5, prepare: true, onnotice: () => undefined, ...(connectionOptions.ssl ? { ssl: connectionOptions.ssl } : {}) });
  }

  async close(): Promise<void> {
    await this.client.end({ timeout: 5 });
  }

  async createOwnedPerpPaperAccount(actorId: string): Promise<{ readonly financialAccountId: string; readonly created: boolean }> {
    const inserted = await this.client<{ id: string }[]>`
      insert into public.financial_accounts (owner_id, mode, status, base_currency_code, product_kind)
      values (${actorId}, 'PAPER', 'ACTIVE', 'USD', 'PERP_FUTURES')
      on conflict (owner_id) where product_kind = 'PERP_FUTURES' do nothing
      returning id`;
    if (inserted[0]) return { financialAccountId: inserted[0].id, created: true };
    const [existing] = await this.client<{ id: string }[]>`
      select id from public.financial_accounts where owner_id = ${actorId} and product_kind = 'PERP_FUTURES'`;
    if (!existing) throw new Error("PERP_ACCOUNT_CREATE_FAILED");
    return { financialAccountId: existing.id, created: false };
  }

  /**
   * Runs the offline replay and stores its journals and records atomically into an empty PERP_FUTURES account.
   * Idempotent by (account, idempotency key); the same key with a different request is a conflict.
   */
  async persistReplayRun(input: PersistReplayRunInput): Promise<PersistReplayRunResult> {
    if (input.failAfter && process.env.MONEY_MACHINE_INTEGRATION_TEST !== "1") throw new Error("FAILURE_INJECTION_NOT_ALLOWED");
    const replayInput: PerpPaperReplayInput = { ...input.replay, financialAccountId: input.financialAccountId };
    const requestHash = sha256({ policyVersions: PERP_PAPER_POLICY_VERSIONS, replay: input.replay });

    return this.client.begin(async (tx) => {
      const [account] = await tx<{ owner_id: string; mode: string; status: string; base_currency_code: string; product_kind: string }[]>`
        select owner_id, mode, status, base_currency_code, product_kind from public.financial_accounts
        where id = ${input.financialAccountId} for update`;
      if (!account || account.owner_id !== input.actorId || account.mode !== "PAPER" || account.status !== "ACTIVE"
        || account.base_currency_code !== "USD" || account.product_kind !== "PERP_FUTURES") {
        throw new Error("PERP_ACCOUNT_NOT_ELIGIBLE");
      }

      const [existing] = await tx<{ id: string; request_hash: string; summary: Record<string, unknown> }[]>`
        select id, request_hash, summary from public.perp_paper_runs
        where financial_account_id = ${input.financialAccountId} and idempotency_key = ${input.idempotencyKey}`;
      if (existing) {
        if (existing.request_hash !== requestHash) throw new Error("IDEMPOTENCY_CONFLICT");
        return { runId: existing.id, replayed: true, summary: decodePerpPaperSummary(existing.summary) };
      }
      const [{ has_ledger }] = await tx<{ has_ledger: boolean }[]>`
        select exists (select 1 from public.ledger_transactions where financial_account_id = ${input.financialAccountId}) as has_ledger`;
      if (has_ledger) throw new Error("PERP_ACCOUNT_NOT_EMPTY");

      const result = runPerpPaperReplay(replayInput);
      const summaryJson = { ...encodeSummary(result.summary) };
      const commandId = randomUUID();
      const runId = randomUUID();
      const bars = input.replay.bars;
      await tx`insert into public.idempotency_records (id, financial_account_id, command_type, idempotency_key, request_hash, result_json)
        values (${commandId}, ${input.financialAccountId}, ${PERP_PAPER_REPLAY_COMMAND}, ${input.idempotencyKey}, ${requestHash}, ${tx.json({ runId, summary: summaryJson })})`;
      await tx`insert into public.perp_paper_runs (id, financial_account_id, idempotency_record_id, idempotency_key, request_hash, policy_versions,
          starting_cash_minor, leverage, instrument_id, bar_count, first_bar_at, last_bar_at, summary)
        values (${runId}, ${input.financialAccountId}, ${commandId}, ${input.idempotencyKey}, ${requestHash}, ${tx.json(PERP_PAPER_POLICY_VERSIONS)},
          ${input.replay.startingCashMinor.toString()}::numeric, ${Number(input.replay.leverage)}, ${bars[0].instrumentId}, ${bars.length},
          ${new Date(bars[0].openTime)}, ${new Date(bars[bars.length - 1].availableAt)}, ${tx.json(summaryJson)})`;

      const ledgerAccounts = await tx<{ id: string; code: string }[]>`
        select id, code from public.ledger_accounts where financial_account_id = ${input.financialAccountId}`;
      const accountIdByCode = new Map(ledgerAccounts.map((row) => [row.code, row.id]));
      const journalIds = new Map<string, string>();
      for (const journal of result.state.journals) {
        const id = randomUUID();
        journalIds.set(journal.id, id);
        await tx`insert into public.ledger_transactions (id, financial_account_id, idempotency_record_id, transaction_type, occurred_at, narrative)
          values (${id}, ${input.financialAccountId}, ${journal.type === "VIRTUAL_DEPOSIT" ? commandId : null}, ${journal.type}, ${journal.occurredAt}, ${journal.narrative})`;
        for (const entry of journal.entries) {
          const accountId = accountIdByCode.get(entry.ledgerAccount.code);
          if (!accountId) throw new Error(`PERP_LEDGER_ACCOUNT_MISSING: ${entry.ledgerAccount.code}`);
          await tx`insert into public.ledger_entries (ledger_transaction_id, ledger_account_id, direction, amount_atoms)
            values (${id}, ${accountId}, ${entry.direction}, ${entry.amountAtoms.toString()}::numeric)`;
        }
      }
      if (input.failAfter === "JOURNALS") throw new Error("INJECTED_FAILURE");

      const requireJournal = (domainId: string): string => {
        const id = journalIds.get(domainId);
        if (!id) throw new Error(`PERP_JOURNAL_LINK_MISSING: ${domainId}`);
        return id;
      };
      const positions = [...result.state.closed.map((record) => record.position), ...result.state.positions];
      for (const position of positions) {
        await tx`insert into public.perp_paper_positions (financial_account_id, position_id, run_id, instrument_id, side, quantity_atoms, quantity_scale,
            entry_price_atoms, price_scale, leverage, margin_minor, open_fee_minor, stop_price_atoms, liquidation_price_atoms, opened_at, open_ledger_transaction_id)
          values (${input.financialAccountId}, ${position.positionId}, ${runId}, ${position.instrumentId}, ${position.side},
            ${position.quantityAtoms.toString()}::numeric, ${getPerpInstrument(position.instrumentId).quantityScale}, ${position.entryPrice.priceAtoms.toString()}::numeric,
            ${position.entryPrice.priceScale}, ${Number(position.leverage)}, ${position.marginMinor.toString()}::numeric, ${position.openFeeMinor.toString()}::numeric,
            ${position.stopPrice.priceAtoms.toString()}::numeric, ${position.liquidationPrice.priceAtoms.toString()}::numeric, ${new Date(position.openedAt)},
            ${requireJournal(`${position.positionId}:open`)})`;
      }
      if (input.failAfter === "POSITIONS") throw new Error("INJECTED_FAILURE");

      for (const journal of result.state.journals.filter((item) => item.type === "SIMULATED_PERP_FUNDING")) {
        const match = /^(.*):funding:(\d+)$/.exec(journal.id);
        if (!match) throw new Error(`PERP_FUNDING_ID_UNRECOGNIZED: ${journal.id}`);
        await tx`insert into public.perp_paper_funding_postings (financial_account_id, position_id, funding_at, amount_minor, ledger_transaction_id)
          values (${input.financialAccountId}, ${match[1]}, ${new Date(Number(match[2]))}, ${fundingAmount(journal).toString()}::numeric, ${requireJournal(journal.id)})`;
      }
      for (const record of result.state.closed) {
        const closeJournalId = requireJournal(`${record.positionId}:${record.reason === "LIQUIDATION" ? "liquidation" : "close"}`);
        await tx`insert into public.perp_paper_position_closes (financial_account_id, position_id, reason, close_mark_atoms, closed_at, funding_minor, net_minor, close_ledger_transaction_id)
          values (${input.financialAccountId}, ${record.positionId}, ${record.reason}, ${record.closeMark.priceAtoms.toString()}::numeric, ${new Date(record.closedAt)},
            ${record.position.fundingMinor.toString()}::numeric, ${record.netMinor.toString()}::numeric, ${closeJournalId})`;
      }
      for (const rejection of result.rejections) {
        await tx`insert into public.perp_paper_rejections (run_id, financial_account_id, decided_at, side, codes)
          values (${runId}, ${input.financialAccountId}, ${new Date(rejection.at)}, ${rejection.side}, ${tx.array([...rejection.codes])})`;
      }
      const depositId = requireJournal(result.state.journals[0].id);
      await tx`insert into public.audit_events (financial_account_id, actor_id, command_id, command_type, idempotency_key, outcome, policy_versions,
          ledger_transaction_id, input_hash, output_hash, occurred_at)
        values (${input.financialAccountId}, ${input.actorId}, ${commandId}, ${PERP_PAPER_REPLAY_COMMAND}, ${input.idempotencyKey}, 'SUCCEEDED',
          ${tx.json(PERP_PAPER_POLICY_VERSIONS)}, ${depositId}, ${requestHash}, ${sha256(summaryJson)}, now())`;
      return { runId, replayed: false, summary: result.summary };
    }) as Promise<PersistReplayRunResult>;
  }

  /** Rebuilds the simulator state of a PERP_FUTURES account from its stored journals and records. */
  async rebuildPerpAccountState(financialAccountId: string): Promise<PerpAccountState> {
    const accounts = createPerpLedgerAccounts(financialAccountId);
    const byCode = new Map(Object.values(accounts).map((account) => [account.code, account]));
    const transactions = await this.client<{ id: string; transaction_type: LedgerTransaction["type"]; occurred_at: Date; narrative: string }[]>`
      select id, transaction_type, occurred_at, narrative from public.ledger_transactions where financial_account_id = ${financialAccountId}`;
    const entries = await this.client<{ ledger_transaction_id: string; code: string; direction: "DEBIT" | "CREDIT"; amount_atoms: string }[]>`
      select le.ledger_transaction_id, la.code, le.direction, le.amount_atoms::text as amount_atoms
      from public.ledger_entries le join public.ledger_accounts la on la.id = le.ledger_account_id
      where la.financial_account_id = ${financialAccountId}`;
    const positionRows = await this.client<PositionRow[]>`
      select position_id, instrument_id, side, quantity_atoms::text, entry_price_atoms::text, price_scale, leverage, margin_minor::text,
        open_fee_minor::text, stop_price_atoms::text, liquidation_price_atoms::text, opened_at, open_ledger_transaction_id
      from public.perp_paper_positions where financial_account_id = ${financialAccountId}`;
    const closeRows = await this.client<{ position_id: string; reason: PerpClosedPosition["reason"]; close_mark_atoms: string; closed_at: Date; funding_minor: string; net_minor: string; close_ledger_transaction_id: string }[]>`
      select position_id, reason, close_mark_atoms::text, closed_at, funding_minor::text, net_minor::text, close_ledger_transaction_id
      from public.perp_paper_position_closes where financial_account_id = ${financialAccountId}`;
    const fundingRows = await this.client<{ position_id: string; funding_at: Date; amount_minor: string; ledger_transaction_id: string }[]>`
      select position_id, funding_at, amount_minor::text, ledger_transaction_id
      from public.perp_paper_funding_postings where financial_account_id = ${financialAccountId}`;

    const domainIds = new Map<string, string>();
    for (const row of positionRows) domainIds.set(row.open_ledger_transaction_id, `${row.position_id}:open`);
    for (const row of closeRows) domainIds.set(row.close_ledger_transaction_id, `${row.position_id}:${row.reason === "LIQUIDATION" ? "liquidation" : "close"}`);
    for (const row of fundingRows) domainIds.set(row.ledger_transaction_id, `${row.position_id}:funding:${row.funding_at.getTime()}`);

    const rank: Record<string, number> = { VIRTUAL_DEPOSIT: 0, SIMULATED_PERP_FUNDING: 1, SIMULATED_PERP_CLOSE: 2, SIMULATED_PERP_LIQUIDATION: 2, SIMULATED_PERP_OPEN: 3 };
    const journals = transactions
      .map((row) => {
        const domainId = row.transaction_type === "VIRTUAL_DEPOSIT" ? `${financialAccountId}:starting-deposit` : domainIds.get(row.id);
        if (!domainId) throw new Error(`PERP_JOURNAL_UNLINKED: ${row.id}`);
        const journalEntries = entries
          .filter((entry) => entry.ledger_transaction_id === row.id)
          .sort((a, b) => (a.direction === b.direction ? a.code.localeCompare(b.code) : a.direction === "DEBIT" ? -1 : 1))
          .map((entry) => {
            const account = byCode.get(entry.code);
            if (!account) throw new Error(`PERP_LEDGER_ACCOUNT_UNKNOWN: ${entry.code}`);
            return ledgerEntry(account, entry.direction, BigInt(entry.amount_atoms));
          });
        return createLedgerTransaction({ id: domainId, financialAccountId, type: row.transaction_type, occurredAt: row.occurred_at, narrative: row.narrative, entries: journalEntries });
      })
      .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || (rank[a.type] ?? 9) - (rank[b.type] ?? 9));

    const usd = (atoms: string, scale: number): Price => price("USD", BigInt(atoms), scale);
    const toPosition = (row: PositionRow, fundingMinor: bigint): PerpOpenPosition => Object.freeze({
      positionId: row.position_id,
      instrumentId: row.instrument_id,
      side: row.side,
      quantityAtoms: BigInt(row.quantity_atoms),
      entryPrice: usd(row.entry_price_atoms, row.price_scale),
      leverage: BigInt(row.leverage),
      marginMinor: BigInt(row.margin_minor),
      stopPrice: usd(row.stop_price_atoms, row.price_scale),
      liquidationPrice: usd(row.liquidation_price_atoms, row.price_scale),
      openedAt: row.opened_at.getTime(),
      openFeeMinor: BigInt(row.open_fee_minor),
      fundingMinor,
    });
    const closedIds = new Set(closeRows.map((row) => row.position_id));
    const positions = positionRows
      .filter((row) => !closedIds.has(row.position_id))
      .sort((a, b) => a.opened_at.getTime() - b.opened_at.getTime())
      .map((row) => toPosition(row, fundingRows.filter((item) => item.position_id === row.position_id).reduce((sum, item) => sum + BigInt(item.amount_minor), 0n)));
    const closed = closeRows
      .sort((a, b) => a.closed_at.getTime() - b.closed_at.getTime())
      .map((row): PerpClosedPosition => {
        const positionRow = positionRows.find((item) => item.position_id === row.position_id);
        if (!positionRow) throw new Error(`PERP_CLOSE_WITHOUT_POSITION: ${row.position_id}`);
        const position = toPosition(positionRow, BigInt(row.funding_minor));
        return Object.freeze({
          positionId: row.position_id,
          instrumentId: position.instrumentId,
          side: position.side,
          openedAt: position.openedAt,
          position,
          closedAt: row.closed_at.getTime(),
          reason: row.reason,
          closeMark: usd(row.close_mark_atoms, positionRow.price_scale),
          netMinor: BigInt(row.net_minor),
        });
      });
    return Object.freeze({ financialAccountId, accounts, journals: Object.freeze(journals), positions: Object.freeze(positions), closed: Object.freeze(closed) });
  }

  /** The owner's PAPER futures account: balances, open positions, latest closes and latest run. */
  async loadOwnedPerpPaperStatus(actorId: string): Promise<PerpPaperStatusReadModel> {
    return this.client.begin("isolation level repeatable read read only", (tx) => this.readOwnedStatus(tx, actorId)) as Promise<PerpPaperStatusReadModel>;
  }

  private async readOwnedStatus(client: TransactionSql, actorId: string): Promise<PerpPaperStatusReadModel> {
    const [account] = await client<{ id: string }[]>`
      select id from public.financial_accounts where owner_id = ${actorId} and product_kind = 'PERP_FUTURES'`;
    if (!account) return Object.freeze({ mode: "PAPER", account: null });
    const balances = await client<{ code: string; balance: string }[]>`
      select la.code, coalesce(sum(case when le.direction = la.normal_balance then le.amount_atoms else -le.amount_atoms end), 0)::text as balance
      from public.ledger_accounts la left join public.ledger_entries le on le.ledger_account_id = la.id
      where la.financial_account_id = ${account.id} group by la.code`;
    const balance = (code: keyof PerpLedgerAccounts | string) => balances.find((row) => row.code === code)?.balance ?? "0";
    const open = await client<(PositionRow & { quantity_scale: number })[]>`
      select p.position_id, p.instrument_id, p.side, p.quantity_atoms::text, p.quantity_scale, p.entry_price_atoms::text, p.price_scale, p.leverage,
        p.margin_minor::text, p.open_fee_minor::text, p.stop_price_atoms::text, p.liquidation_price_atoms::text, p.opened_at, p.open_ledger_transaction_id
      from public.perp_paper_positions p
      where p.financial_account_id = ${account.id}
        and not exists (select 1 from public.perp_paper_position_closes c where c.financial_account_id = p.financial_account_id and c.position_id = p.position_id)
      order by p.opened_at`;
    const closes = await client<{ position_id: string; instrument_id: string; side: "LONG" | "SHORT"; reason: "HORIZON" | "STOP" | "LIQUIDATION"; opened_at: Date; closed_at: Date; close_mark_atoms: string; funding_minor: string; net_minor: string }[]>`
      select c.position_id, p.instrument_id, p.side, c.reason, p.opened_at, c.closed_at, c.close_mark_atoms::text, c.funding_minor::text, c.net_minor::text
      from public.perp_paper_position_closes c
      join public.perp_paper_positions p on p.financial_account_id = c.financial_account_id and p.position_id = c.position_id
      where c.financial_account_id = ${account.id}
      order by c.closed_at desc limit ${PERP_PAPER_RECENT_CLOSES_LIMIT}`;
    const [run] = await client<{ id: string; recorded_at: Date; summary: Record<string, unknown> }[]>`
      select id, recorded_at, summary from public.perp_paper_runs where financial_account_id = ${account.id} order by recorded_at desc limit 1`;
    return Object.freeze({
      mode: "PAPER",
      account: Object.freeze({
        financialAccountId: account.id,
        currency: "USD",
        cashMinor: balance("CASH"),
        marginPostedMinor: balance("PERP_MARGIN_POSTED"),
        realizedPnlMinor: balance("PERP_REALIZED_PNL"),
        feesMinor: balance("PERP_FEES"),
        fundingMinor: balance("PERP_FUNDING"),
        liquidationFeesMinor: balance("PERP_LIQUIDATION_FEES"),
        openPositions: open.map((row) => Object.freeze({
          positionId: row.position_id, instrumentId: row.instrument_id, side: row.side,
          quantityAtoms: row.quantity_atoms, quantityScale: row.quantity_scale, entryPriceAtoms: row.entry_price_atoms, priceScale: row.price_scale,
          leverage: row.leverage, marginMinor: row.margin_minor, stopPriceAtoms: row.stop_price_atoms, liquidationPriceAtoms: row.liquidation_price_atoms,
          openedAt: row.opened_at.toISOString(),
        })),
        recentCloses: closes.map((row) => Object.freeze({
          positionId: row.position_id, instrumentId: row.instrument_id, side: row.side, reason: row.reason,
          openedAt: row.opened_at.toISOString(), closedAt: row.closed_at.toISOString(), closeMarkAtoms: row.close_mark_atoms,
          fundingMinor: row.funding_minor, netMinor: row.net_minor,
        })),
        latestRun: run ? Object.freeze({ runId: run.id, recordedAt: run.recorded_at.toISOString(), summary: encodeSummary(decodePerpPaperSummary(run.summary)) }) : null,
      }),
    });
  }
}

interface PositionRow {
  readonly position_id: string;
  readonly instrument_id: DirectionalInstrumentId;
  readonly side: "LONG" | "SHORT";
  readonly quantity_atoms: string;
  readonly entry_price_atoms: string;
  readonly price_scale: number;
  readonly leverage: number;
  readonly margin_minor: string;
  readonly open_fee_minor: string;
  readonly stop_price_atoms: string;
  readonly liquidation_price_atoms: string;
  readonly opened_at: Date;
  readonly open_ledger_transaction_id: string;
}
