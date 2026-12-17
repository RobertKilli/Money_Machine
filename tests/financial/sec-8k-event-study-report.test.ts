import { describe, expect, it } from "vitest";
import { formatNetReturnComparison, type NetReturnComparisonRow } from "@/domain/research/sec-8k-event-study-report";

describe("SEC event-study report tables", () => {
  it("prints baseline sample counts in their own columns and keeps every row aligned", () => {
    const rows: NetReturnComparisonRow[] = [{
      horizonHours: 1,
      primary: { count: 111, meanNetBps: -23n, baselineCount: 2220, baselineMeanNetBps: -31n, decision: "NO_TRADABLE_EDGE" },
      sensitivity: { count: 36, meanNetBps: -12n, baselineCount: 720, baselineMeanNetBps: -40n, decision: "NO_TRADABLE_EDGE" },
    }];
    const table = formatNetReturnComparison(rows);
    const lines = table.split("\n");
    const cellCount = (line: string) => line.split("|").length - 2;

    expect(lines[0]).toContain("Primary baseline n");
    expect(lines[0]).toContain("Sensitivity baseline n");
    expect(cellCount(lines[0]!)).toBe(11);
    expect(cellCount(lines[1]!)).toBe(11);
    expect(cellCount(lines[2]!)).toBe(11);
    expect(lines[2]).toContain("| 2220 | -31 | NO_TRADABLE_EDGE | 36 | -12 | 720 | -40 |");
  });
});
