import { describe, expect, it } from "vitest";
import { price } from "@/domain/financial/price";
import { assessPerpProposal, liquidationDistanceOk, type PerpProposal, type PerpRiskContext } from "@/domain/futures/perp/perp-risk";

const H = 3_600_000;
const NOW = Date.UTC(2026, 0, 2, 12);

const context: PerpRiskContext = {
  paperOnly: true,
  accountActive: true,
  equityMinor: 10_000_000n, // $100,000
  cashMinor: 10_000_000n,
  marginInUseMinor: 0n,
  openInstrumentIds: [],
  dayStartEquityMinor: 10_000_000n,
  highWaterEquityMinor: 10_000_000n,
  maxPriceAgeMs: 2 * H,
};

const long: PerpProposal = {
  instrumentId: "BTC-USD-PERP",
  side: "LONG",
  quantityAtoms: 2_000n, // 0.2 BTC ≈ $20,000 notional, ≈ $6,671 margin at 3x
  leverage: 3n,
  referenceMark: price("USD", 1_000_000_000n, 2),
  markAvailableAt: NOW - 60_000,
  stopPrice: price("USD", 971_000_000n, 2),
  decisionTimestamp: NOW,
};

function codes(proposal: Partial<PerpProposal> = {}, ctx: Partial<PerpRiskContext> = {}): string[] {
  return assessPerpProposal({ ...long, ...proposal }, { ...context, ...ctx }).violations.map((violation) => violation.code);
}

describe("assessPerpProposal (perp-risk-policy/v1)", () => {
  it("approves a valid 3x long", () => {
    const decision = assessPerpProposal(long, context);
    expect(decision.policyVersion).toBe("perp-risk-policy/v1");
    expect(decision.disposition).toBe("APPROVE");
    expect(decision.violations).toEqual([]);
  });

  it("approves a valid 3x short with the stop above", () => {
    expect(codes({ side: "SHORT", stopPrice: price("USD", 1_029_000_000n, 2) })).toEqual([]);
  });

  it.each([
    ["ACCOUNT_NOT_PAPER", {}, { paperOnly: false }],
    ["ACCOUNT_NOT_ACTIVE", {}, { accountActive: false }],
    ["LOOKAHEAD_PRICE", { markAvailableAt: NOW + 1 }, {}],
    ["PRICE_STALE", { markAvailableAt: NOW - 2 * H - 1 }, {}],
    ["LEVERAGE_ABOVE_CAP", { leverage: 4n }, {}],
    ["LEVERAGE_ABOVE_CAP", { leverage: 0n }, {}],
    ["POSITION_MARGIN_LIMIT", { quantityAtoms: 4_000n }, {}],
    ["TOTAL_MARGIN_LIMIT", {}, { marginInUseMinor: 2_400_000n }],
    ["INSUFFICIENT_CASH", {}, { cashMinor: 600_000n }],
    ["STOP_MISSING_OR_WRONG_SIDE", { stopPrice: price("USD", 1_020_000_000n, 2) }, {}],
    ["STOP_TOO_WIDE", { stopPrice: price("USD", 960_000_000n, 2) }, {}],
    ["POSITION_ALREADY_OPEN", {}, { openInstrumentIds: ["BTC-USD-PERP"] }],
    ["DAILY_LOSS_HALT", {}, { equityMinor: 9_500_000n, cashMinor: 9_500_000n }],
    ["DRAWDOWN_PAUSE", {}, { highWaterEquityMinor: 11_764_706n }],
  ] as const)("rejects with %s", (code, proposal, ctx) => {
    const decision = assessPerpProposal({ ...long, ...proposal }, { ...context, ...ctx });
    expect(decision.disposition).toBe("REJECT");
    expect(decision.violations.map((violation) => violation.code)).toContain(code);
  });

  it("rejects a mark or stop in another price unit", () => {
    expect(codes({ referenceMark: price("USD", 10_000_000_000n, 3) })).toEqual(["PRICE_UNIT_MISMATCH"]);
    expect(codes({ referenceMark: price("NOK", 1_000_000_000n, 2) })).toEqual(["PRICE_UNIT_MISMATCH"]);
    expect(codes({ stopPrice: price("USD", 9_710_000_000n, 3) })).toEqual(["PRICE_UNIT_MISMATCH"]);
  });

  it("rejects an unknown instrument", () => {
    expect(codes({ instrumentId: "XRP-USD-PERP" as never })).toEqual(["UNKNOWN_INSTRUMENT"]);
  });

  it("rejects zero quantity", () => {
    expect(codes({ quantityAtoms: 0n })).toContain("INVALID_QUANTITY");
  });

  it("requires the liquidation price to be at least twice the stop distance away", () => {
    // entry 100_000, stop 97_000 (distance 3_000): liquidation must be at most 94_000 for a long
    expect(liquidationDistanceOk(100_000n, 97_000n, 94_000n)).toBe(true);
    expect(liquidationDistanceOk(100_000n, 97_000n, 94_001n)).toBe(false);
    // short mirror: stop 103_000, liquidation must be at least 106_000
    expect(liquidationDistanceOk(100_000n, 103_000n, 106_000n)).toBe(true);
    expect(liquidationDistanceOk(100_000n, 103_000n, 105_999n)).toBe(false);
  });

  it("halts at exactly 5% daily loss and approves just below", () => {
    expect(codes({}, { equityMinor: 9_500_000n, cashMinor: 9_500_000n })).toContain("DAILY_LOSS_HALT");
    expect(codes({}, { equityMinor: 9_500_001n, cashMinor: 9_500_001n })).not.toContain("DAILY_LOSS_HALT");
  });

  it("approves a 14.99% drawdown and pauses at 15%", () => {
    expect(codes({}, { highWaterEquityMinor: 11_763_000n })).not.toContain("DRAWDOWN_PAUSE");
    expect(codes({}, { highWaterEquityMinor: 11_764_706n })).toContain("DRAWDOWN_PAUSE");
  });
});
