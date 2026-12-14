import { describe, expect, it } from "vitest";
import type { Direction, DirectionalPrediction } from "@/domain/futures/directional-signal";
import type { ScoredPrediction } from "@/domain/futures/directional-scoring";
import { buildScoreboard, F1_GATE_MIN_SCORED_DIRECTIONAL } from "@/domain/futures/directional-scoreboard";

let seq = 0;
function scored(direction: Direction, netBps: bigint | null): ScoredPrediction {
  seq += 1;
  const prediction = { direction, decisionTimestamp: seq } as unknown as DirectionalPrediction;
  if (netBps === null) {
    return { prediction, status: "PENDING", entryCloseTime: seq, exitCloseTime: null, grossBps: null, costBps: null, fundingBps: null, netBps: null, hit: null };
  }
  const directional = direction !== "FLAT";
  return {
    prediction,
    status: "SCORED",
    entryCloseTime: seq,
    exitCloseTime: seq + 4,
    grossBps: netBps,
    costBps: 0n,
    fundingBps: 0n,
    netBps: directional ? netBps : 0n,
    hit: directional ? netBps > 0n : null,
  };
}

describe("buildScoreboard", () => {
  it("handles an empty list", () => {
    expect(buildScoreboard([])).toEqual({
      total: 0, pending: 0, scoredFlat: 0, scoredDirectional: 0, hits: 0,
      hitRateBps: null, sumNetBps: 0n, netExpectancyBps: null, maxDrawdownBps: 0n, gateCriteriaMet: false,
    });
  });

  it("returns null rates when every prediction is FLAT", () => {
    const board = buildScoreboard([scored("FLAT", 0n), scored("FLAT", 0n)]);
    expect(board.scoredFlat).toBe(2);
    expect(board.hitRateBps).toBeNull();
    expect(board.netExpectancyBps).toBeNull();
    expect(board.gateCriteriaMet).toBe(false);
  });

  it("computes hit rate, sum, expectancy and drawdown", () => {
    const board = buildScoreboard([scored("LONG", 10n), scored("SHORT", -30n), scored("LONG", 5n), scored("SHORT", -10n)]);
    expect(board.hits).toBe(2);
    expect(board.hitRateBps).toBe(5000n);
    expect(board.sumNetBps).toBe(-25n);
    expect(board.netExpectancyBps).toBe(-7n); // floor(-25 / 4)
    expect(board.maxDrawdownBps).toBe(35n); // peak 10, trough -25
  });

  it("counts pending predictions but does not score them", () => {
    const board = buildScoreboard([scored("LONG", 10n), scored("LONG", null)]);
    expect(board.total).toBe(2);
    expect(board.pending).toBe(1);
    expect(board.scoredDirectional).toBe(1);
  });

  it("meets the gate criteria at 300 directional with a positive sum", () => {
    const list = [scored("LONG", 1n), ...Array.from({ length: 299 }, () => scored("SHORT", 0n))];
    expect(F1_GATE_MIN_SCORED_DIRECTIONAL).toBe(300);
    expect(buildScoreboard(list).gateCriteriaMet).toBe(true);
  });

  it("does not meet the gate criteria at 299 directional", () => {
    const list = [scored("LONG", 1n), ...Array.from({ length: 298 }, () => scored("SHORT", 0n))];
    expect(buildScoreboard(list).gateCriteriaMet).toBe(false);
  });

  it("does not meet the gate criteria with a zero sum", () => {
    const list = Array.from({ length: 300 }, () => scored("LONG", 0n));
    expect(buildScoreboard(list).gateCriteriaMet).toBe(false);
  });
});

describe("countIndependentWindows", () => {
  const H = 3_600_000;
  const item = (hour: number, direction: "LONG" | "SHORT" | "FLAT" = "LONG", status: "SCORED" | "PENDING" = "SCORED") => ({
    prediction: { decisionTimestamp: hour * H, direction } as never,
    status, entryCloseTime: hour * H, exitCloseTime: null, grossBps: null, costBps: null, fundingBps: null, netBps: 0n, hit: false,
  }) as never;

  it("counts scored directional predictions at least one horizon apart", async () => {
    const { countIndependentWindows } = await import("@/domain/futures/directional-scoreboard");
    const hourly = Array.from({ length: 50 }, (_, hour) => item(hour));
    expect(countIndependentWindows(hourly, 24)).toBe(3); // hours 0, 24, 48
    expect(countIndependentWindows(hourly, 4)).toBe(13); // 0, 4, ... 48
    expect(countIndependentWindows([], 24)).toBe(0);
  });

  it("ignores FLAT and pending predictions and does not depend on input order", async () => {
    const { countIndependentWindows } = await import("@/domain/futures/directional-scoreboard");
    const mixed = [item(30), item(0), item(10, "FLAT"), item(5, "LONG", "PENDING"), item(24)];
    expect(countIndependentWindows(mixed, 24)).toBe(2); // 0 and 24; 30 is inside 24's window
  });
});
