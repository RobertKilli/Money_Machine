import { describe, expect, it } from "vitest";
import { calculateAccountBalance } from "@/domain/ledger/ledger";
import { runPerpPaperReplay } from "@/application/futures/run-perp-paper-replay";
import { barsFromCloses } from "../fixtures/futures/mark-bar-fixtures";

const H = 3_600_000;
// Starts at 12:00 UTC so that bar 60 becomes available at 01:01 UTC and the following bars share its UTC day.
const T0 = Date.UTC(2026, 0, 1, 12);
const START = 10_000_000n; // $100,000

function closes(count: number, startAtoms: bigint, stepNumerator: bigint): bigint[] {
  const out: bigint[] = [];
  let atoms = startAtoms;
  for (let i = 0; i < count; i += 1) {
    out.push(atoms);
    atoms = (atoms * stepNumerator) / 10_000n;
  }
  return out;
}

function rising() {
  return barsFromCloses("BTC-USD-PERP", T0, closes(90, 1_000_000_000n, 10_005n));
}

function crash() {
  // 60 bars rising 5 bps, one bar falling 34%, then 20 bars falling 5 bps.
  const up = closes(60, 1_000_000_000n, 10_005n);
  const crashed = (up[59] * 6_600n) / 10_000n;
  const after = closes(21, crashed, 9_995n);
  return barsFromCloses("BTC-USD-PERP", T0, [...up, ...after]);
}

function run(bars: ReturnType<typeof rising>) {
  return runPerpPaperReplay({ financialAccountId: "paper-futures-replay", startingCashMinor: START, bars, funding: [], leverage: 3n });
}

describe("runPerpPaperReplay", () => {
  it("trades a rising market with horizon closes", () => {
    const { trades, summary } = run(rising());
    expect(trades.length).toBeGreaterThan(5);
    expect(trades.every((trade) => trade.side === "LONG")).toBe(true);
    expect(trades.some((trade) => trade.reason === "HORIZON")).toBe(true);
    expect(summary.trades).toBe(trades.length);
    expect(summary.liquidations).toBe(0);
  });

  it("is deterministic", () => {
    expect(run(crash())).toEqual(run(crash()));
  });

  it("keeps every journal balanced and cash non-negative after every journal, with hourly funding", () => {
    const bars = crash();
    const funding = bars.map((bar, index) => ({ instrumentId: "BTC-USD-PERP" as const, fundingTime: bar.closeTime, ratePpm: index % 3 === 0 ? -40n : 60n }));
    const { state } = runPerpPaperReplay({ financialAccountId: "paper-futures-replay", startingCashMinor: START, bars, funding, leverage: 3n });
    expect(state.journals.some((journal) => journal.type === "SIMULATED_PERP_FUNDING")).toBe(true);
    let entries: (typeof state.journals)[number]["entries"][number][] = [];
    for (const journal of state.journals) {
      entries = [...entries, ...journal.entries];
      expect(calculateAccountBalance(entries, state.accounts.cash) >= 0n).toBe(true);
    }
  });

  it("liquidates a 3x long in a 34% one-bar crash", () => {
    const { trades, summary } = run(crash());
    const liquidation = trades.find((trade) => trade.reason === "LIQUIDATION");
    expect(liquidation?.side).toBe("LONG");
    expect(summary.liquidations).toBe(1);
  });

  it("opens no position for the rest of the UTC day after the daily loss halt", () => {
    const { trades, rejections } = run(crash());
    const liquidation = trades.find((trade) => trade.reason === "LIQUIDATION")!;
    const dayEnd = Math.floor(liquidation.closedAt / (24 * H)) * 24 * H + 24 * H;
    const halted = rejections.filter((rejection) => rejection.codes.includes("DAILY_LOSS_HALT"));
    expect(halted.length).toBeGreaterThan(0);
    expect(trades.some((trade) => trade.openedAt > liquidation.closedAt && trade.openedAt < dayEnd)).toBe(false);
  });

  it("halts for the rest of the day when the loss lands on the first bar of a UTC day", () => {
    // Starting at 11:00 UTC puts the crash bar (60) at 00:01 UTC, the first bar of a new day.
    const up = closes(60, 1_000_000_000n, 10_005n);
    const after = closes(21, (up[59] * 6_600n) / 10_000n, 9_995n);
    const bars = barsFromCloses("BTC-USD-PERP", Date.UTC(2026, 0, 1, 11), [...up, ...after]);
    const { trades, rejections } = run(bars);
    const liquidation = trades.find((trade) => trade.reason === "LIQUIDATION")!;
    expect(new Date(liquidation.closedAt).getUTCHours()).toBe(0);
    const dayEnd = Math.floor(liquidation.closedAt / 86_400_000) * 86_400_000 + 86_400_000;
    expect(rejections.some((rejection) => rejection.codes.includes("DAILY_LOSS_HALT"))).toBe(true);
    expect(trades.some((trade) => trade.openedAt > liquidation.closedAt && trade.openedAt < dayEnd)).toBe(false);
  });

  it("rejects a bar series priced in another unit than the instrument", () => {
    const bars = barsFromCloses("BTC-USD-PERP", T0, closes(60, 1_000_000_000n, 10_005n)).map((bar) => ({ ...bar, close: { ...bar.close, priceScale: 3 } }));
    expect(() => run(bars)).toThrow(/^PRICE_UNIT_MISMATCH/);
  });

  it("nets a liquidated trade to minus margin, open fee and funding", () => {
    const { state, trades } = run(crash());
    const liquidation = trades.find((trade) => trade.reason === "LIQUIDATION")!;
    const open = state.journals.find((journal) => journal.id === `${liquidation.positionId}:open`)!;
    const posted = open.entries.filter((entry) => entry.ledgerAccount.code === "PERP_MARGIN_POSTED").reduce((sum, entry) => sum + entry.amountAtoms, 0n);
    const openFee = open.entries.filter((entry) => entry.ledgerAccount.code === "PERP_FEES").reduce((sum, entry) => sum + entry.amountAtoms, 0n);
    expect(liquidation.netMinor).toBe(-(posted + openFee));
  });

  it("keeps posted margin equal to the margin of open positions", () => {
    const { state, summary } = run(rising());
    const posted = calculateAccountBalance(state.journals.flatMap((journal) => journal.entries), state.accounts.marginPosted);
    expect(posted).toBe(state.positions.reduce((sum, position) => sum + position.marginMinor, 0n));
    expect(summary.endingEquityMinor > 0n).toBe(true);
  });
});
