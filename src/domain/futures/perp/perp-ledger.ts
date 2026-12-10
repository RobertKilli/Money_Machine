import {
  createLedgerTransaction,
  ledgerEntry,
  type LedgerAccount,
  type LedgerAccountClass,
  type LedgerEntry,
  type LedgerTransaction,
  type NormalBalance,
} from "@/domain/ledger/ledger";

export interface PerpLedgerAccounts {
  readonly cash: LedgerAccount;
  readonly contributedCapital: LedgerAccount;
  readonly marginPosted: LedgerAccount;
  readonly realizedPnl: LedgerAccount;
  readonly fees: LedgerAccount;
  readonly funding: LedgerAccount;
  readonly liquidationFees: LedgerAccount;
}

function account(financialAccountId: string, code: string, accountClass: LedgerAccountClass, normalBalance: NormalBalance): LedgerAccount {
  return Object.freeze({
    id: `${financialAccountId}:${code}`,
    financialAccountId,
    code,
    accountClass,
    normalBalance,
    commodity: Object.freeze({ kind: "MONEY", currencyCode: "USD" } as const),
  });
}

export function createPerpLedgerAccounts(financialAccountId: string): PerpLedgerAccounts {
  return Object.freeze({
    cash: account(financialAccountId, "CASH", "ASSET", "DEBIT"),
    contributedCapital: account(financialAccountId, "VIRTUAL_CONTRIBUTED_CAPITAL", "EQUITY", "CREDIT"),
    marginPosted: account(financialAccountId, "PERP_MARGIN_POSTED", "ASSET", "DEBIT"),
    realizedPnl: account(financialAccountId, "PERP_REALIZED_PNL", "INCOME", "CREDIT"),
    fees: account(financialAccountId, "PERP_FEES", "EXPENSE", "DEBIT"),
    funding: account(financialAccountId, "PERP_FUNDING", "EXPENSE", "DEBIT"),
    liquidationFees: account(financialAccountId, "PERP_LIQUIDATION_FEES", "EXPENSE", "DEBIT"),
  });
}

interface JournalBase {
  readonly id: string;
  readonly accounts: PerpLedgerAccounts;
  readonly occurredAt: Date;
}

/** Debit `to`, credit `from` by `amount`; skipped when zero. */
function transfer(entries: LedgerEntry[], to: LedgerAccount, from: LedgerAccount, amount: bigint): void {
  if (amount === 0n) return;
  if (amount < 0n) throw new Error("NEGATIVE_TRANSFER: journal amounts must be non-negative");
  entries.push(ledgerEntry(to, "DEBIT", amount), ledgerEntry(from, "CREDIT", amount));
}

function journal(base: JournalBase, type: LedgerTransaction["type"], narrative: string, entries: LedgerEntry[]): LedgerTransaction {
  return createLedgerTransaction({
    id: base.id,
    financialAccountId: base.accounts.cash.financialAccountId,
    type,
    occurredAt: base.occurredAt,
    narrative,
    entries,
  });
}

export function openJournal(input: JournalBase & { readonly marginMinor: bigint; readonly feeMinor: bigint }): LedgerTransaction {
  const { accounts } = input;
  const entries: LedgerEntry[] = [];
  transfer(entries, accounts.marginPosted, accounts.cash, input.marginMinor);
  transfer(entries, accounts.fees, accounts.cash, input.feeMinor);
  return journal(input, "SIMULATED_PERP_OPEN", "Simulated perpetual open: margin posted and fee", entries);
}

export function closeJournal(input: JournalBase & { readonly marginMinor: bigint; readonly realizedPnlMinor: bigint; readonly feeMinor: bigint }): LedgerTransaction {
  const { accounts } = input;
  const entries: LedgerEntry[] = [];
  transfer(entries, accounts.cash, accounts.marginPosted, input.marginMinor);
  if (input.realizedPnlMinor >= 0n) transfer(entries, accounts.cash, accounts.realizedPnl, input.realizedPnlMinor);
  else transfer(entries, accounts.realizedPnl, accounts.cash, -input.realizedPnlMinor);
  transfer(entries, accounts.fees, accounts.cash, input.feeMinor);
  return journal(input, "SIMULATED_PERP_CLOSE", "Simulated perpetual close: margin released, P&L and fee", entries);
}

export function fundingJournal(input: JournalBase & { readonly fundingMinor: bigint }): LedgerTransaction {
  const { accounts } = input;
  if (input.fundingMinor === 0n) throw new Error("ZERO_FUNDING: skip funding journals with no amount");
  const entries: LedgerEntry[] = [];
  if (input.fundingMinor > 0n) transfer(entries, accounts.funding, accounts.cash, input.fundingMinor);
  else transfer(entries, accounts.cash, accounts.funding, -input.fundingMinor);
  return journal(input, "SIMULATED_PERP_FUNDING", "Simulated perpetual funding", entries);
}

export function liquidationJournal(input: JournalBase & { readonly marginMinor: bigint; readonly lossMinor: bigint; readonly liquidationFeeMinor: bigint }): LedgerTransaction {
  const { accounts, marginMinor, lossMinor, liquidationFeeMinor } = input;
  if (lossMinor < 0n || liquidationFeeMinor < 0n || lossMinor + liquidationFeeMinor > marginMinor) {
    throw new Error("LIQUIDATION_EXCEEDS_MARGIN: loss plus liquidation fee must be within the posted margin");
  }
  const entries: LedgerEntry[] = [];
  transfer(entries, accounts.realizedPnl, accounts.marginPosted, lossMinor);
  transfer(entries, accounts.liquidationFees, accounts.marginPosted, liquidationFeeMinor);
  transfer(entries, accounts.cash, accounts.marginPosted, marginMinor - lossMinor - liquidationFeeMinor);
  return journal(input, "SIMULATED_PERP_LIQUIDATION", "Simulated perpetual liquidation: margin consumed", entries);
}
