import { describe, expect, it } from "vitest";
import { runSec8kEventStudy, type AvailableFunding, type StudyEvent, type StudyMark } from "@/domain/research/event-study";

const DAY = 86_400_000;
const HOUR = 3_600_000;
const firstEventTime = Date.UTC(2026, 0, 5, 9, 0);
const secondEventTime = firstEventTime + 7 * DAY;
const baselineTime = firstEventTime + 21 * DAY;
const events: readonly StudyEvent[] = [
  { accession: "0000000001-26-000001", issuer: "Synthetic Issuer A", eventTime: firstEventTime, form: "8-K", label: "BTC_PURCHASE", reviewerNote: "Fixture owner label" },
  { accession: "0000000002-26-000002", issuer: "Synthetic Issuer B", eventTime: secondEventTime, form: "8-K/A", label: "BTC_PURCHASE", reviewerNote: "Fixture owner label" },
];

function series(): { marks: StudyMark[]; funding: AvailableFunding[] } {
  const marks: StudyMark[] = [];
  const funding: AvailableFunding[] = [];
  const makePath = (eventTime: number, entryPrice: bigint, profitable: boolean) => {
    const reaction = Math.floor((eventTime + 300_000) / 60_000) * 60_000 + 60_000;
    marks.push(
      { instrumentId: "BTC-USD-PERP", time: eventTime - DAY, priceAtoms: 100_000n, availableAt: eventTime - DAY, priceScale: 2 },
      { instrumentId: "BTC-USD-PERP", time: eventTime, priceAtoms: 100_100n, availableAt: eventTime, priceScale: 2 },
      { instrumentId: "BTC-USD-PERP", time: reaction, priceAtoms: entryPrice, availableAt: reaction, priceScale: 2 },
    );
    for (let hour = 1; hour <= 24; hour++) {
      const fundingTime = reaction + hour * HOUR;
      funding.push({ instrumentId: "BTC-USD-PERP", fundingTime, ratePpm: 0n, availableAt: fundingTime });
      if (hour === 1 || hour === 4 || hour === 24) {
        marks.push({ instrumentId: "BTC-USD-PERP", time: fundingTime, priceAtoms: profitable ? 100_300n : entryPrice, availableAt: fundingTime, priceScale: 2 });
      }
    }
  };
  makePath(firstEventTime, 100_000n, true);
  makePath(secondEventTime, 100_000n, true);
  const reaction = baselineTime + 6 * 60_000;
  marks.push({ instrumentId: "BTC-USD-PERP", time: baselineTime, priceAtoms: 100_000n, availableAt: baselineTime, priceScale: 2 });
  marks.push({ instrumentId: "BTC-USD-PERP", time: reaction, priceAtoms: 100_000n, availableAt: reaction, priceScale: 2 });
  for (let hour = 1; hour <= 24; hour++) {
    const fundingTime = reaction + hour * HOUR;
    funding.push({ instrumentId: "BTC-USD-PERP", fundingTime, ratePpm: 0n, availableAt: fundingTime });
    if (hour === 1 || hour === 4 || hour === 24) marks.push({ instrumentId: "BTC-USD-PERP", time: fundingTime, priceAtoms: 100_000n, availableAt: fundingTime, priceScale: 2 });
  }
  return { marks, funding };
}

function run(overrides: Partial<{ marks: StudyMark[]; funding: AvailableFunding[]; fundingDataPolicy: "ALLOW_DIRECTIONAL_FALLBACK" | "OBSERVED_ONLY"; baselineSamples: import("@/domain/research/event-study").BaselineSamplePlan[] }> = {}) {
  const input = series();
  return runSec8kEventStudy(events, {
    registrationHash: "a".repeat(64), seed: "fixture-seed-v1", baselineSamplesPerEvent: 20,
    minimumEvents: 2, baselineMarginBps: 5n, marks: overrides.marks ?? input.marks, funding: overrides.funding ?? input.funding,
    ...(overrides.fundingDataPolicy ? { fundingDataPolicy: overrides.fundingDataPolicy } : {}),
    ...(overrides.baselineSamples ? { baselineSamples: overrides.baselineSamples } : {}),
  });
}

describe("pre-registered SEC 8-K event study", () => {
  it("matches hand calculations, reuses directional-cost/v2 and compares the fixed-seed baseline", () => {
    const { funding } = series();
    const result = run({ funding: funding.map(item => item.fundingTime === firstEventTime + 6 * 60_000 + HOUR ? { ...item, ratePpm: 100n } : item) });
    expect(result.rows).toHaveLength(2);
    expect(result.rows[0]!.preEventDriftBps).toBe(10n);
    expect(result.rows[0]!.horizons[1]).toMatchObject({ grossBps: 30n, costBps: 26n, fundingBps: 1n, netBps: 3n, dataGap: null });
    expect(result.aggregates[1]).toMatchObject({ count: 2, meanBps: 3n, medianBps: 3n, hitRateBps: 10_000n, netSumBps: 7n, worstBps: 3n });
    expect(result.baselineRows).toHaveLength(40);
    expect(result.baselineAggregates[1]).toMatchObject({ count: 20, meanBps: -26n, netSumBps: -520n });
    expect(result.decisions[1]).toBe("EDGE_CANDIDATE");
  });

  it("reuses directional-cost/v2 fallback for missing primary funding slots and flags coverage", () => {
    const { funding } = series();
    const withoutOneHour = funding.filter(item => item.fundingTime !== firstEventTime + 6 * 60_000 + HOUR);
    const result = run({ funding: withoutOneHour });
    expect(result.rows[0]!.horizons[1]!).toMatchObject({ dataGap: null, fundingCoverage: "FALLBACK", fundingBps: 1n, netBps: 3n });
    expect(result.rows[0]!.horizons[4]!.fundingCoverage).toBe("MIXED");
  });

  it("requires observed funding in the sensitivity analysis and uses the pinned baseline samples", () => {
    const baselineSamples = Array.from({ length: 40 }, (_, index) => {
      const event = events[Math.floor(index / 20)]!;
      const matchedEventTime = baselineTime + Math.floor(index / 20) * 7 * DAY;
      const offset = Math.floor((event.eventTime + 300_000) / MINUTE) * MINUTE + MINUTE - event.eventTime;
      return { eventAccession: event.accession, sampleIndex: index % 20, matchedEventTime, entryTime: Math.ceil((matchedEventTime + offset) / MINUTE) * MINUTE, reusedCandidate: false };
    });
    const { funding } = series();
    const result = run({ funding: funding.filter(item => item.fundingTime !== firstEventTime + 6 * MINUTE + HOUR), fundingDataPolicy: "OBSERVED_ONLY", baselineSamples });
    expect(result.rows[0]!.horizons[1]!).toMatchObject({ netBps: null, dataGap: "OBSERVED_FUNDING_SLOT_MISSING", fundingCoverage: "INCOMPLETE" });
    expect(result.baselineRows.map(row => row.matchedEventTime)).toEqual(baselineSamples.map(row => row.matchedEventTime));
  });

  it("rejects future-available entry marks and excludes baseline points inside event windows", () => {
    const { marks } = series();
    const entry = firstEventTime + 6 * 60_000;
    const futureAvailable = marks.map(mark => mark.time === entry ? { ...mark, availableAt: mark.time + MINUTE } : mark);
    const result = run({ marks: futureAvailable });
    expect(result.rows[0]!.horizons[1]!.dataGap).toBe("ENTRY_MARK_MISSING_OR_UNAVAILABLE");
    for (const row of result.baselineRows) {
      expect(Math.abs(row.matchedEventTime - firstEventTime)).toBeGreaterThan(48 * HOUR);
      expect(Math.abs(row.matchedEventTime - secondEventTime)).toBeGreaterThan(48 * HOUR);
    }
  });

  it("is deterministic for the registered seed and inputs", () => {
    expect(run()).toEqual(run());
  });
});

const MINUTE = 60_000;
