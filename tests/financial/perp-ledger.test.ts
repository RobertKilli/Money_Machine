import { describe, expect, it } from "vitest";
import { money } from "@/domain/financial/money";
import { calculateAccountBalance, createVirtualDepositTransaction, type LedgerTransaction } from "@/domain/ledger/ledger";
import {
  closeJournal,
  createPerpLedgerAccounts,
  fundingJournal,
  liquidationJournal,
  openJournal,
} from "@/domain/futures/perp/perp-ledger";

const FA = "paper-futures-test";
const accounts = createPerpLedgerAccounts(FA);
const at = new Date("2026-01-01T00:00:00.000Z");

function deposit(amount: bigint): LedgerTransaction {
  return createVirtualDepositTransaction({
    id: "dep", financialAccountId: FA, occurredAt: at, amount: money("USD", amount), idempotencyRecordId: "dep",
    cashAccount: accounts.cash, contributedCapitalAccount: accounts.contributedCapital,
  });
}

function balance(journals: readonly LedgerTransaction[], account: (typeof accounts)[keyof typeof accounts]): bigint {
  return calculateAccountBalance(journals.flatMap((journal) => journal.entries), account);
}

describe("perp ledger accounts", () => {
  it("creates deterministic USD accounts with the right classes", () => {
    expect(accounts.cash).toMatchObject({ id: `${FA}:CASH`, code: "CASH", accountClass: "ASSET", normalBalance: "DEBIT", commodity: { kind: "MONEY", currencyCode: "USD" } });
    expect(accounts.marginPosted).toMatchObject({ code: "PERP_MARGIN_POSTED", accountClass: "ASSET", normalBalance: "DEBIT" });
    expect(accounts.realizedPnl).toMatchObject({ code: "PERP_REALIZED_PNL", accountClass: "INCOME", normalBalance: "CREDIT" });
    expect(accounts.fees).toMatchObject({ code: "PERP_FEES", accountClass: "EXPENSE", normalBalance: "DEBIT" });
    expect(accounts.funding).toMatchObject({ code: "PERP_FUNDING", accountClass: "EXPENSE", normalBalance: "DEBIT" });
    expect(accounts.liquidationFees).toMatchObject({ code: "PERP_LIQUIDATION_FEES", accountClass: "EXPENSE", normalBalance: "DEBIT" });
    expect(accounts.contributedCapital).toMatchObject({ code: "VIRTUAL_CONTRIBUTED_CAPITAL", accountClass: "EQUITY", normalBalance: "CREDIT" });
  });
});

describe("perp journals", () => {
  it("posts margin and fee on open", () => {
    const open = openJournal({ id: "o1", accounts, occurredAt: at, marginMinor: 1_000n, feeMinor: 6n });
    expect(open.type).toBe("SIMULATED_PERP_OPEN");
    const journals = [deposit(10_000n), open];
    expect(balance(journals, accounts.cash)).toBe(8_994n);
    expect(balance(journals, accounts.marginPosted)).toBe(1_000n);
    expect(balance(journals, accounts.fees)).toBe(6n);
  });

  it("returns margin minus loss and fee to cash on a losing close", () => {
    const journals = [
      deposit(10_000n),
      openJournal({ id: "o1", accounts, occurredAt: at, marginMinor: 1_000n, feeMinor: 6n }),
      closeJournal({ id: "c1", accounts, occurredAt: at, marginMinor: 1_000n, realizedPnlMinor: -200n, feeMinor: 6n }),
    ];
    expect(journals[2].type).toBe("SIMULATED_PERP_CLOSE");
    expect(balance(journals, accounts.cash)).toBe(10_000n - 6n - 200n - 6n);
    expect(balance(journals, accounts.marginPosted)).toBe(0n);
    expect(balance(journals, accounts.realizedPnl)).toBe(-200n);
  });

  it("credits a gain on close", () => {
    const journals = [
      deposit(10_000n),
      openJournal({ id: "o1", accounts, occurredAt: at, marginMinor: 1_000n, feeMinor: 6n }),
      closeJournal({ id: "c1", accounts, occurredAt: at, marginMinor: 1_000n, realizedPnlMinor: 300n, feeMinor: 6n }),
    ];
    expect(balance(journals, accounts.cash)).toBe(10_000n - 12n + 300n);
    expect(balance(journals, accounts.realizedPnl)).toBe(300n);
  });

  it("books funding paid and received", () => {
    const paid = fundingJournal({ id: "f1", accounts, occurredAt: at, fundingMinor: 5n });
    const received = fundingJournal({ id: "f2", accounts, occurredAt: at, fundingMinor: -4n });
    expect(paid.type).toBe("SIMULATED_PERP_FUNDING");
    expect(balance([deposit(100n), paid, received], accounts.cash)).toBe(99n);
    expect(balance([paid, received], accounts.funding)).toBe(1n);
    expect(() => fundingJournal({ id: "f3", accounts, occurredAt: at, fundingMinor: 0n })).toThrow(/^ZERO_FUNDING/);
  });

  it("liquidates: margin posted goes to zero and cash gets only the remainder", () => {
    const journals = [
      deposit(10_000n),
      openJournal({ id: "o1", accounts, occurredAt: at, marginMinor: 1_000n, feeMinor: 6n }),
      liquidationJournal({ id: "l1", accounts, occurredAt: at, marginMinor: 1_000n, lossMinor: 950n, liquidationFeeMinor: 50n }),
    ];
    expect(journals[2].type).toBe("SIMULATED_PERP_LIQUIDATION");
    expect(balance(journals, accounts.marginPosted)).toBe(0n);
    expect(balance(journals, accounts.cash)).toBe(10_000n - 6n - 1_000n);
    expect(balance(journals, accounts.liquidationFees)).toBe(50n);
  });

  it("returns a remainder to cash when loss and fee are below the margin", () => {
    const journals = [
      deposit(10_000n),
      openJournal({ id: "o1", accounts, occurredAt: at, marginMinor: 1_000n, feeMinor: 6n }),
      liquidationJournal({ id: "l1", accounts, occurredAt: at, marginMinor: 1_000n, lossMinor: 900n, liquidationFeeMinor: 50n }),
    ];
    expect(balance(journals, accounts.cash)).toBe(10_000n - 6n - 950n);
  });

  it("refuses a liquidation that exceeds the margin", () => {
    expect(() => liquidationJournal({ id: "l1", accounts, occurredAt: at, marginMinor: 1_000n, lossMinor: 960n, liquidationFeeMinor: 50n }))
      .toThrow(/^LIQUIDATION_EXCEEDS_MARGIN/);
  });
});
