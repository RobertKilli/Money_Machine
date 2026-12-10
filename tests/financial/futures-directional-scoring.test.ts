import { describe, expect, it } from "vitest";
import type { Direction, DirectionalPrediction } from "@/domain/futures/directional-signal";
import { scorePrediction } from "@/domain/futures/directional-scoring";
import type { FundingEvent } from "@/domain/futures/mark-bars";
import { barsFromCloses } from "../fixtures/futures/mark-bar-fixtures";

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 1);

function prediction(direction: Direction, decisionBarCloseTime: number): DirectionalPrediction {
  return {
    version: "directional-signal/v1",
    instrumentId: "BTC-USD-PERP",
    decisionTimestamp: decisionBarCloseTime + 60_000,
    decisionBarCloseTime,
    direction,
    reasonCode: direction === "LONG" ? "TREND_UP_CONFIRMED" : direction === "SHORT" ? "TREND_DOWN_CONFIRMED" : "WEAK_TREND",
    horizonBars: 4,
    trendBps: null,
    momentumBps: null,
    meanAbsReturnBps: null,
    inputHash: "0".repeat(64),
  };
}

// Entry at bar 0 close ($100.00), exit at bar 4 close.
function bars(exitAtoms: bigint, entryAtoms = 10_000n) {
  return barsFromCloses("BTC-USD-PERP", T0, [entryAtoms, entryAtoms, entryAtoms, entryAtoms, exitAtoms]);
}

const entryClose = T0 + H;
const asOfAll = T0 + 10 * H;

/** One event in each of the 4 hourly slots; `ratePpm` in slot `slot` (1-4), zero elsewhere. */
function funding(ratePpm: bigint, slot = 2): FundingEvent[] {
  return [1, 2, 3, 4].map((k) => ({
    instrumentId: "BTC-USD-PERP" as const,
    fundingTime: entryClose + k * H,
    ratePpm: k === slot ? ratePpm : 0n,
  }));
}

describe("scorePrediction (directional-cost/v2)", () => {
  it("scores a LONG on a +1.00% move net of 26 bps cost", () => {
    const s = scorePrediction(prediction("LONG", entryClose), bars(10_100n), funding(0n), asOfAll);
    expect(s.status).toBe("SCORED");
    expect(s.grossBps).toBe(100n);
    expect(s.costBps).toBe(26n);
    expect(s.fundingBps).toBe(0n);
    expect(s.netBps).toBe(74n);
    expect(s.hit).toBe(true);
    expect(s.entryCloseTime).toBe(entryClose);
    expect(s.exitCloseTime).toBe(entryClose + 4 * H);
  });

  it("scores a SHORT on the same move as a loss", () => {
    const s = scorePrediction(prediction("SHORT", entryClose), bars(10_100n), funding(0n), asOfAll);
    expect(s.grossBps).toBe(-100n);
    expect(s.netBps).toBe(-126n);
    expect(s.hit).toBe(false);
  });

  it("scores FLAT as zero with no hit", () => {
    const s = scorePrediction(prediction("FLAT", entryClose), bars(10_100n), [], asOfAll);
    expect(s.status).toBe("SCORED");
    expect([s.grossBps, s.costBps, s.fundingBps, s.netBps]).toEqual([0n, 0n, 0n, 0n]);
    expect(s.hit).toBeNull();
  });

  it("stays PENDING while the exit bar is not available", () => {
    const series = bars(10_100n);
    const s = scorePrediction(prediction("LONG", entryClose), series, [], series[4].availableAt - 1);
    expect(s.status).toBe("PENDING");
    expect([s.grossBps, s.costBps, s.fundingBps, s.netBps, s.hit, s.exitCloseTime]).toEqual([null, null, null, null, null, null]);
  });

  it("stays PENDING when the exit bar does not exist yet", () => {
    const s = scorePrediction(prediction("LONG", entryClose), bars(10_100n).slice(0, 3), [], asOfAll);
    expect(s.status).toBe("PENDING");
  });

  it("charges positive funding to LONG and credits SHORT", () => {
    const long = scorePrediction(prediction("LONG", entryClose), bars(10_100n), funding(100n), asOfAll);
    const short = scorePrediction(prediction("SHORT", entryClose), bars(10_100n), funding(100n), asOfAll);
    expect(long.fundingBps).toBe(1n);
    expect(long.netBps).toBe(73n);
    expect(short.fundingBps).toBe(-1n);
    expect(short.netBps).toBe(-125n);
  });

  it("charges negative funding to SHORT and credits LONG", () => {
    const long = scorePrediction(prediction("LONG", entryClose), bars(10_100n), funding(-100n), asOfAll);
    const short = scorePrediction(prediction("SHORT", entryClose), bars(10_100n), funding(-100n), asOfAll);
    expect(long.fundingBps).toBe(-1n);
    expect(short.fundingBps).toBe(1n);
  });

  it("rounds paid funding up and received funding down", () => {
    const long = scorePrediction(prediction("LONG", entryClose), bars(10_100n), funding(150n), asOfAll);
    const short = scorePrediction(prediction("SHORT", entryClose), bars(10_100n), funding(150n), asOfAll);
    expect(long.fundingBps).toBe(2n);
    expect(short.fundingBps).toBe(-1n);
  });

  it("ignores funding at the entry close and includes funding at the exit close", () => {
    const extraAtEntry = [...funding(0n), { instrumentId: "BTC-USD-PERP" as const, fundingTime: entryClose, ratePpm: 100n }];
    const atEntry = scorePrediction(prediction("LONG", entryClose), bars(10_100n), extraAtEntry, asOfAll);
    const atExit = scorePrediction(prediction("LONG", entryClose), bars(10_100n), funding(100n, 4), asOfAll);
    expect(atEntry.fundingBps).toBe(0n);
    expect(atExit.fundingBps).toBe(1n);
  });

  it("rounds the gross move toward negative infinity", () => {
    const s = scorePrediction(prediction("LONG", entryClose), bars(29_900n, 30_000n), funding(0n), asOfAll);
    expect(s.grossBps).toBe(-34n);
  });

  it("charges the hourly fallback as a cost when there is no funding data", () => {
    const long = scorePrediction(prediction("LONG", entryClose), bars(10_100n), [], asOfAll);
    const short = scorePrediction(prediction("SHORT", entryClose), bars(10_100n), [], asOfAll);
    // 4 hours x 13 ppm = 52 ppm, paid, rounded up to 1 bps for either direction
    expect(long.fundingBps).toBe(1n);
    expect(long.netBps).toBe(73n);
    expect(short.fundingBps).toBe(1n);
    expect(short.netBps).toBe(-127n);
  });

  it("charges the fallback only for hours that have no funding event", () => {
    const onlyFirstHour = funding(0n).slice(0, 1);
    const twoMissing = funding(0n).slice(0, 2);
    // 3 x 13 = 39 ppm -> 1 bps; 2 x 13 = 26 ppm -> 1 bps
    expect(scorePrediction(prediction("SHORT", entryClose), bars(10_100n), onlyFirstHour, asOfAll).fundingBps).toBe(1n);
    expect(scorePrediction(prediction("SHORT", entryClose), bars(10_100n), twoMissing, asOfAll).fundingBps).toBe(1n);
  });

  it("charges the fallback per hour over a longer window", () => {
    const series = barsFromCloses("BTC-USD-PERP", T0, Array<bigint>(9).fill(10_000n));
    const eightHour = { ...prediction("SHORT", entryClose), horizonBars: 8 };
    const s = scorePrediction(eightHour, series, [], asOfAll);
    // 8 x 13 = 104 ppm -> rounded up to 2 bps
    expect(s.fundingBps).toBe(2n);
    expect(s.netBps).toBe(-28n);
  });

  it("does not let funding from another instrument cover a missing hour", () => {
    const other = funding(0n).map((event) => ({ ...event, instrumentId: "ETH-USD-PERP" as const }));
    expect(scorePrediction(prediction("LONG", entryClose), bars(10_100n), other, asOfAll).fundingBps).toBe(1n);
  });
});
