import { createHash, randomUUID } from "node:crypto";
import postgres, { type Sql } from "postgres";
import { runPerpPaperReplay, type PerpPaperReplayInput, type PerpPaperSummary } from "@/application/futures/run-perp-paper-replay";
import { DIRECTIONAL_SIGNAL_VERSION } from "@/domain/futures/policies";
import {
  getPerpInstrument,
  PERP_EXECUTION_VERSION,
  PERP_INSTRUMENT_REGISTRY_VERSION,
  PERP_MARGIN_VERSION,
  PERP_RISK_POLICY_VERSION,
} from "@/domain/futures/perp/perp-policies";
import type { LedgerTransaction } from "@/domain/ledger/ledger";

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

function canonical(value: unknown): string {
  return JSON.stringify(value, (_key, item) => (typeof item === "bigint" ? `${item.toString()}n` : item));
}

function sha256(value: unknown): string {
  return createHash("sha256").update(canonical(value)).digest("hex");
}

function encodeSummary(summary: PerpPaperSummary): Record<string, string | number> {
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
      const summaryJson = encodeSummary(result.summary);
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
}

