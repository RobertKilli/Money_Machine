import { describe, expect, it } from "vitest";
import { runShadowReplay } from "@/application/futures/run-shadow-replay";
import { fallingSeries, risingSeries } from "../fixtures/futures/mark-bar-fixtures";

const H = 3_600_000;
const T0 = Date.UTC(2026, 0, 1);

function demoInput() {
  const rising = risingSeries("BTC-USD-PERP", T0, 80);
  const falling = fallingSeries("BTC-USD-PERP", rising[79].closeTime, 40);
  const bars = [...rising, ...falling];
  const funding = bars
    .filter((_, index) => index % 8 === 0)
    .map((bar) => ({ instrumentId: "BTC-USD-PERP" as const, fundingTime: bar.closeTime, ratePpm: 50n }));
  return { bars, funding, asOf: bars[bars.length - 1].availableAt };
}

describe("runShadowReplay", () => {
  it("makes one prediction per bar and leaves the last horizon PENDING", () => {
    const input = demoInput();
    const { predictions, scoreboard } = runShadowReplay(input);
    expect(predictions).toHaveLength(input.bars.length);
    expect(predictions.slice(-4).every((item) => item.status === "PENDING")).toBe(true);
    expect(predictions.slice(0, -4).every((item) => item.status === "SCORED")).toBe(true);
    expect(scoreboard.total).toBe(input.bars.length);
    expect(scoreboard.pending).toBe(4);
    expect(scoreboard.scoredDirectional).toBeGreaterThan(0);
  });

  it("is deterministic", () => {
    expect(runShadowReplay(demoInput())).toEqual(runShadowReplay(demoInput()));
  });

  it("rejects a series with a missing hour", () => {
    const { bars, funding, asOf } = demoInput();
    const gapped = [...bars.slice(0, 50), ...bars.slice(51)];
    expect(() => runShadowReplay({ bars: gapped, funding, asOf })).toThrow(/^NON_CONTIGUOUS_BARS/);
  });

  it("rejects a series where a bar is published after a later bar", () => {
    const { bars, funding, asOf } = demoInput();
    const delayed = bars.map((bar, index) => (index === 55 ? { ...bar, availableAt: bar.closeTime + 3 * H } : bar));
    expect(() => runShadowReplay({ bars: delayed, funding, asOf })).toThrow(/^AVAILABILITY_OUT_OF_ORDER/);
  });

  it("rejects duplicate funding events", () => {
    const { bars, funding, asOf } = demoInput();
    expect(() => runShadowReplay({ bars, funding: [...funding, funding[0]], asOf })).toThrow(/^DUPLICATE_FUNDING_EVENT/);
  });

  it("decides each bar only from data available at that bar", () => {
    const { predictions } = runShadowReplay(demoInput());
    for (const item of predictions) {
      expect(item.prediction.decisionBarCloseTime).toBe(item.prediction.decisionTimestamp - 60_000);
      expect(item.prediction.decisionBarCloseTime! % H).toBe(T0 % H);
    }
  });
});
