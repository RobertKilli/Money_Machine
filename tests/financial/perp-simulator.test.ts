import { describe, expect, it } from "vitest";
import { money } from "@/domain/financial/money";
import { price } from "@/domain/financial/price";
import { calculateAccountBalance, createVirtualDepositTransaction } from "@/domain/ledger/ledger";
import { assessPerpProposal, type PerpProposal } from "@/domain/futures/perp/perp-risk";
import {
  applyFunding,
  applyMark,
  closePosition,
  emptyPerpAccountState,
  openPosition,
  projectAccount,
  type PerpAccountState,
} from "@/domain/futures/perp/perp-simulator";

const FA = "paper-futures-sim";
const T = Date.UTC(2026, 0, 2, 12);
const START = 10_000_000n; // $100,000
const MARK = price("USD", 1_000_000_000n, 2);

function funded(): PerpAccountState {
  const state = emptyPerpAccountState(FA);
  const deposit = createVirtualDepositTransaction({
    id: "dep", financialAccountId: FA, occurredAt: new Date(T - 1), amount: money("USD", START), idempotencyRecordId: "dep",
    cashAccount: state.accounts.cash, contributedCapitalAccount: state.accounts.contributedCapital,
  });
  return { ...state, journals: [deposit] };
}

const longProposal: PerpProposal = {
  instrumentId: "BTC-USD-PERP", side: "LONG", quantityAtoms: 2_000n, leverage: 3n, referenceMark: MARK,
  markAvailableAt: T - 60_000, stopPrice: price("USD", 971_000_000n, 2), decisionTimestamp: T,
};
const approval = assessPerpProposal(longProposal, {
  paperOnly: true, accountActive: true, equityMinor: START, cashMinor: START, marginInUseMinor: 0n, openInstrumentIds: [],
  dayStartEquityMinor: START, highWaterEquityMinor: START, maxPriceAgeMs: 7_200_000,
});

function cash(state: PerpAccountState): bigint {
  return calculateAccountBalance(state.journals.flatMap((journal) => journal.entries), state.accounts.cash);
}

describe("perp simulator", () => {
  it("opens a position: cash goes down by margin plus fee", () => {
    expect(approval.disposition).toBe("APPROVE");
    const state = openPosition(funded(), longProposal, approval, T);
    const [position] = state.positions;
    expect(position.positionId).toBe(`BTC-USD-PERP:${T}`);
    expect(position.entryPrice).toEqual(price("USD", 1_000_700_000n, 2));
    expect(position.marginMinor).toBe(667_134n); // ceil(2_001_400 / 3)
    expect(cash(state)).toBe(START - 667_134n - position.openFeeMinor);
  });

  it("refuses an unapproved proposal", () => {
    const rejected = { ...approval, disposition: "REJECT" as const };
    expect(() => openPosition(funded(), longProposal, rejected, T)).toThrow(/^NOT_RISK_APPROVED/);
  });

  it("is idempotent for the same position id", () => {
    const once = openPosition(funded(), longProposal, approval, T);
    expect(openPosition(once, longProposal, approval, T)).toBe(once);
  });

  it("stops out at the mark, not at the stop price", () => {
    const open = openPosition(funded(), longProposal, approval, T);
    const gapMark = price("USD", 950_000_000n, 2); // below the 971,000.00 stop
    const after = applyMark(open, "BTC-USD-PERP", gapMark, T + 3_600_000);
    expect(after.positions).toHaveLength(0);
    const [trade] = after.closed;
    expect(trade.reason).toBe("STOP");
    expect(trade.closeMark).toEqual(gapMark);
  });

  it("liquidates a gap through stop and liquidation price and consumes exactly the margin", () => {
    const open = openPosition(funded(), longProposal, approval, T);
    const position = open.positions[0];
    const crash = price("USD", 500_000_000n, 2);
    const after = applyMark(open, "BTC-USD-PERP", crash, T + 3_600_000);
    expect(after.closed[0].reason).toBe("LIQUIDATION");
    expect(cash(after)).toBe(START - position.openFeeMinor - position.marginMinor);
    expect(after.closed[0].netMinor).toBe(-(position.openFeeMinor + position.marginMinor));
    expect(after.journals.at(-1)?.type).toBe("SIMULATED_PERP_LIQUIDATION");
  });

  it("liquidates (never a STOP close) one atom past the liquidation price", () => {
    const open = openPosition(funded(), longProposal, approval, T);
    const after = applyMark(open, "BTC-USD-PERP", price("USD", open.positions[0].liquidationPrice.priceAtoms - 1n, 2), T + 3_600_000);
    expect(after.closed[0].reason).toBe("LIQUIDATION");
  });

  it("credits funding received and charges funding paid", () => {
    const open = openPosition(funded(), longProposal, approval, T);
    const before = cash(open);
    const received = applyFunding(open, "BTC-USD-PERP", -100n, MARK, T + 3_600_000);
    expect(cash(received)).toBe(before + 200n); // 0.2 BTC × $100,000 × 0.0001 = $2.00
    const paid = applyFunding(received, "BTC-USD-PERP", 100n, MARK, T + 7_200_000);
    expect(cash(paid)).toBe(before);
    expect(applyFunding(paid, "BTC-USD-PERP", 100n, MARK, T + 7_200_000)).toBe(paid);
  });

  it("fails closed when funding would push cash below zero", () => {
    const open = openPosition(funded(), longProposal, approval, T);
    expect(() => applyFunding(open, "BTC-USD-PERP", 50_000_000n, MARK, T + 3_600_000)).toThrow(/^INSUFFICIENT_CASH_FOR_FUNDING/);
  });

  it("rejects a mark in another price unit", () => {
    const open = openPosition(funded(), longProposal, approval, T);
    expect(() => applyMark(open, "BTC-USD-PERP", price("USD", 10_000_000_000n, 3), T + 3_600_000)).toThrow(/^PRICE_UNIT_MISMATCH/);
  });

  it("closes on horizon with realized P&L and fees in the trade net", () => {
    const open = openPosition(funded(), longProposal, approval, T);
    const position = open.positions[0];
    const after = closePosition(open, position.positionId, price("USD", 1_010_000_000n, 2), T + 4 * 3_600_000, "HORIZON");
    const [trade] = after.closed;
    expect(trade.reason).toBe("HORIZON");
    expect(cash(after)).toBe(START + trade.netMinor);
    expect(after.positions).toHaveLength(0);
  });

  it("projects equity from journals plus unrealized P&L", () => {
    const open = openPosition(funded(), longProposal, approval, T);
    const projection = projectAccount(open, { "BTC-USD-PERP": price("USD", 1_010_000_000n, 2) });
    expect(projection.cashMinor).toBe(cash(open));
    expect(projection.marginPostedMinor).toBe(open.positions[0].marginMinor);
    expect(projection.equityMinor).toBe(projection.cashMinor + projection.marginPostedMinor + projection.unrealizedPnlMinor);
    expect(() => projectAccount(open, {})).toThrow(/^MISSING_MARK/);
  });
});
