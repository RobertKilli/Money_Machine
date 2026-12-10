import { describe, expect, it } from "vitest";
import type { Direction, DirectionalPrediction } from "@/domain/futures/directional-signal";
import { observedEntryMinute, observedExitMinute, scoreObservedPrediction, scorePrediction } from "@/domain/futures/directional-scoring";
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

describe("scoreObservedPrediction (directional-scoring/v2)", () => {
  const observedAt = entryClose + 8 * 60_000 + 12_345; // the tick ran 8 min 12 s after the bar closed
  const entryTime = entryClose + 9 * 60_000; // first full minute after the decision
  const exitTime = entryTime + 4 * H;
  const mark = (time: number, priceAtoms: bigint) => ({ time, priceAtoms, priceScale: 2 as const });

  it("enters at the first full minute after the decision, not at the bar close", () => {
    expect(observedEntryMinute(observedAt)).toBe(entryTime);
    expect(observedEntryMinute(entryTime)).toBe(entryTime);
    expect(observedExitMinute(prediction("LONG", entryClose), observedAt)).toBe(exitTime);
  });

  it("scores LONG from the observed entry mark to the exit mark 4 hours later, net of costs", () => {
    const funded = [1, 2, 3, 4].map((k) => ({ instrumentId: "BTC-USD-PERP" as const, fundingTime: entryClose + k * H, ratePpm: k === 2 ? 100n : 0n }));
    const scored = scoreObservedPrediction(prediction("LONG", entryClose), observedAt, mark(entryTime, 10_000n), mark(exitTime, 10_100n), funded);
    expect(scored).toMatchObject({ status: "SCORED", grossBps: 100n, costBps: 26n, fundingBps: 1n, netBps: 73n, hit: true, entryCloseTime: entryTime, exitCloseTime: exitTime });
    expect(scored.observed).toEqual({ observedAt, decisionDelayMs: observedAt - entryClose, entryTime, entryPriceAtoms: 10_000n, exitTime, exitPriceAtoms: 10_100n });
  });

  it("charges the fallback for each of the 4 hourly slots that has no funding", () => {
    const scored = scoreObservedPrediction(prediction("SHORT", entryClose), observedAt, mark(entryTime, 10_000n), mark(exitTime, 10_000n), []);
    expect(scored).toMatchObject({ grossBps: 0n, fundingBps: 1n, netBps: -27n, hit: false });
  });

  it("scores FLAT as zero and not directional", () => {
    const scored = scoreObservedPrediction(prediction("FLAT", entryClose), observedAt, mark(entryTime, 10_000n), mark(exitTime, 9_000n), []);
    expect(scored).toMatchObject({ grossBps: 0n, costBps: 0n, fundingBps: 0n, netBps: 0n, hit: null });
  });

  it("refuses marks at the wrong minutes or a decision before the bar closed", () => {
    const p = prediction("LONG", entryClose);
    expect(() => scoreObservedPrediction(p, observedAt, mark(entryTime + 60_000, 10_000n), mark(exitTime, 10_000n), [])).toThrow(/OBSERVED_ENTRY_TIME_MISMATCH/);
    expect(() => scoreObservedPrediction(p, observedAt, mark(entryTime, 10_000n), mark(exitTime - 60_000, 10_000n), [])).toThrow(/OBSERVED_EXIT_TIME_MISMATCH/);
    expect(() => scoreObservedPrediction(p, entryClose - 1, mark(entryTime, 10_000n), mark(exitTime, 10_000n), [])).toThrow(/OBSERVED_BEFORE_BAR_CLOSE/);
  });
});
