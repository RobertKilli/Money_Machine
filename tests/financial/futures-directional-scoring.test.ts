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

function funding(ratePpm: bigint, at = entryClose + 2 * H): FundingEvent[] {
  return [{ instrumentId: "BTC-USD-PERP", fundingTime: at, ratePpm }];
}

describe("scorePrediction (directional-cost/v1)", () => {
  it("scores a LONG on a +1.00% move net of 26 bps cost", () => {
    const s = scorePrediction(prediction("LONG", entryClose), bars(10_100n), [], asOfAll);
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
    const s = scorePrediction(prediction("SHORT", entryClose), bars(10_100n), [], asOfAll);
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
    const atEntry = scorePrediction(prediction("LONG", entryClose), bars(10_100n), funding(100n, entryClose), asOfAll);
    const atExit = scorePrediction(prediction("LONG", entryClose), bars(10_100n), funding(100n, entryClose + 4 * H), asOfAll);
    expect(atEntry.fundingBps).toBe(0n);
    expect(atExit.fundingBps).toBe(1n);
  });

  it("rounds the gross move toward negative infinity", () => {
    const s = scorePrediction(prediction("LONG", entryClose), bars(29_900n, 30_000n), [], asOfAll);
    expect(s.grossBps).toBe(-34n);
  });

  it("charges the fallback funding when an 8-hour window has no funding event", () => {
    const series = barsFromCloses("BTC-USD-PERP", T0, Array<bigint>(9).fill(10_000n));
    const eightHour = { ...prediction("SHORT", entryClose), horizonBars: 8 };
    const s = scorePrediction(eightHour, series, [], asOfAll);
    expect(s.fundingBps).toBe(1n);
    expect(s.netBps).toBe(-27n);
  });
});
