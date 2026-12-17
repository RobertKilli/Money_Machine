import { describe, expect, it } from "vitest";
import type { FundingEvent } from "@/domain/futures/mark-bars";
import { fundingCarryTrailingMeanBps, runFundingCarryPaperStudy, type FundingCarryHour } from "@/domain/research/funding-carry-paper-study";

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 1);
const USD100 = 10_000n;

function hours(count: number, spot = USD100, perp = USD100): FundingCarryHour[] {
  return Array.from({ length: count }, (_, i) => ({
    openTime: T0 + i * H,
    closeTime: T0 + (i + 1) * H,
    spotClosePriceAtoms: spot,
    perpMarkPriceAtoms: perp,
  }));
}

function event(hour: number, ratePpm: bigint): FundingEvent {
  return { instrumentId: "BTC-USD-PERP", fundingTime: T0 + hour * H, ratePpm };
}

describe("funding-carry-paper-study", () => {
  it("accounts for entry/exit costs and observed short funding exactly", () => {
    const result = runFundingCarryPaperStudy({
      hours: hours(2),
      funding: [event(2, 10_000n)],
    });
    expect(result.S0.entries).toBe(1);
    expect(result.S0.exits).toBe(1);
    expect(result.S0.fundingPnlMinor).toBe(100n);
    expect(result.S0.basisPnlMinor).toBe(0n);
    // Spot 80 bps + perp 13 bps on both entry and exit, rounded per leg.
    expect(result.S0.costsMinor).toBe(186n);
    expect(result.S0.netPnlMinor).toBe(-86n);
    expect(result.S0.capitalMinor).toBe(15_000n);
  });

  it("reports hedged basis P&L and excludes a common BTC price move", () => {
    const rows = hours(2, 11_000n, 11_000n);
    rows[1] = { ...rows[1]!, spotClosePriceAtoms: 12_000n, perpMarkPriceAtoms: 12_000n };
    const movedTogether = runFundingCarryPaperStudy({ hours: rows, funding: [] });
    expect(movedTogether.S0.basisPnlMinor).toBe(0n);

    const basisRows = hours(2, 11_000n, 11_000n);
    basisRows[1] = { ...basisRows[1]!, spotClosePriceAtoms: 12_000n, perpMarkPriceAtoms: 11_000n };
    const basis = runFundingCarryPaperStudy({ hours: basisRows, funding: [] });
    expect(basis.S0.basisPnlMinor).toBe(1_000n);
  });

  it("keeps S1 flat without 160 observed hours and enters when the qualifying mean clears 10% annualised", () => {
    const coverage159 = Array.from({ length: 159 }, (_, i) => event(i + 10, 200n));
    const coverage160 = [...coverage159, event(169, 200n)];
    const decision = T0 + 169 * H;
    expect(fundingCarryTrailingMeanBps(coverage159, decision)).toBeNull();
    expect(fundingCarryTrailingMeanBps(coverage160, decision)).toBe(17_520n);

    const result = runFundingCarryPaperStudy({ hours: hours(169), funding: coverage160 });
    expect(result.S1.entries).toBe(1);
  });

  it("keeps a held S1 position unchanged when observed coverage drops below 160 slots", () => {
    const rows = hours(180);
    const rates = Array.from({ length: 160 }, (_, i) => event(i + 10, 200n));
    const result = runFundingCarryPaperStudy({ hours: rows, funding: rates });
    // It entered at hour 169; the later sub-160-coverage windows retain that state until the study ends.
    expect(result.S1.entries).toBe(1);
    expect(result.S1.exits).toBe(1);
  });

  it("flags sub-10% margin before reducing both legs and charging each leg's cost", () => {
    const rows = hours(2);
    rows[1] = { ...rows[1]!, spotClosePriceAtoms: 15_000n, perpMarkPriceAtoms: 15_000n };
    const result = runFundingCarryPaperStudy({ hours: rows, funding: [] });
    expect(result.S0.liquidationFlag).toBe(true);
    expect(result.S0.rebalances).toBe(1);
    expect(result.S0.rebalanceFailure).toBe(false);
  });

  it("rejects missing hourly bars and duplicate observed funding slots", () => {
    expect(() => runFundingCarryPaperStudy({ hours: [hours(1)[0]!, hours(1)[0]!], funding: [] })).toThrow(/NON_CONTIGUOUS/);
    expect(() => runFundingCarryPaperStudy({ hours: hours(2), funding: [event(1, 1n), event(1, 2n)] })).toThrow(/DUPLICATE_FUNDING/);
  });
});
