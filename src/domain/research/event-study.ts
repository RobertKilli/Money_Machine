import { createHash } from "node:crypto";
import { floorDivision } from "@/domain/financial/rounding";
import { scoreObservedPrediction } from "@/domain/futures/directional-scoring";
import { DIRECTIONAL_SIGNAL_VERSION, BAR_INTERVAL_MS } from "@/domain/futures/policies";
import type { FundingEvent } from "@/domain/futures/mark-bars";

export const SEC_8K_EVENT_STUDY_VERSION = "sec-8k-btc-event-study/v1" as const;
export const SEC_8K_BASELINE_VERSION = "sec-8k-btc-baseline/v1" as const;
export const SEC_8K_REACTION_DELAY_MS = 300_000;
export const SEC_8K_HORIZONS_HOURS = Object.freeze([1, 4, 24] as const);
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;
const BPS = 10_000n;

export interface StudyMark {
  readonly instrumentId: "BTC-USD-PERP";
  readonly time: number;
  readonly priceAtoms: bigint;
  readonly availableAt: number;
  readonly priceScale: 2;
}

export interface AvailableFunding extends FundingEvent {
  readonly availableAt: number;
}

export interface StudyEvent {
  readonly accession: string;
  readonly issuer: string;
  readonly eventTime: number;
  readonly form: "8-K" | "8-K/A";
  readonly label: "BTC_PURCHASE";
  readonly reviewerNote: string;
}

export interface EventStudyParams {
  readonly registrationHash: string;
  readonly seed: string;
  readonly baselineSamplesPerEvent: number;
  readonly minimumEvents: number;
  readonly baselineMarginBps: bigint;
  readonly marks: readonly StudyMark[];
  readonly funding: readonly AvailableFunding[];
  readonly fundingDataPolicy?: "ALLOW_DIRECTIONAL_FALLBACK" | "OBSERVED_ONLY";
  readonly baselineSamples?: readonly BaselineSamplePlan[];
}

export interface BaselineSamplePlan {
  readonly eventAccession: string;
  readonly sampleIndex: number;
  readonly matchedEventTime: number;
  readonly entryTime: number;
  readonly reusedCandidate: boolean;
}

export interface HorizonReturn {
  readonly horizonHours: 1 | 4 | 24;
  readonly entryTime: number;
  readonly exitTime: number;
  readonly grossBps: bigint | null;
  readonly costBps: bigint | null;
  readonly fundingBps: bigint | null;
  readonly netBps: bigint | null;
  readonly dataGap: string | null;
  readonly fundingCoverage: "OBSERVED" | "FALLBACK" | "MIXED" | "INCOMPLETE" | "UNKNOWN";
}

export interface EventStudyRow {
  readonly accession: string;
  readonly issuer: string;
  readonly eventTime: number;
  readonly reactionTime: number;
  readonly preEventDriftBps: bigint | null;
  readonly preEventGap: string | null;
  readonly horizons: Readonly<Record<1 | 4 | 24, HorizonReturn>>;
}

export interface ReturnAggregate {
  readonly count: number;
  readonly meanBps: bigint | null;
  readonly medianBps: bigint | null;
  readonly hitRateBps: bigint | null;
  readonly netSumBps: bigint | null;
  readonly worstBps: bigint | null;
}

export interface BaselineRow {
  readonly eventAccession: string;
  readonly sampleIndex: number;
  readonly matchedEventTime: number;
  readonly entryTime: number;
  readonly reusedCandidate: boolean;
  readonly horizons: Readonly<Record<1 | 4 | 24, HorizonReturn>>;
}

export interface EventStudyResult {
  readonly contractVersion: typeof SEC_8K_EVENT_STUDY_VERSION;
  readonly baselineVersion: typeof SEC_8K_BASELINE_VERSION;
  readonly registrationHash: string;
  readonly seed: string;
  readonly rows: readonly EventStudyRow[];
  readonly aggregates: Readonly<Record<1 | 4 | 24, ReturnAggregate>>;
  readonly baselineRows: readonly BaselineRow[];
  readonly baselineAggregates: Readonly<Record<1 | 4 | 24, ReturnAggregate>>;
  readonly decisions: Readonly<Record<1 | 4 | 24, "EDGE_CANDIDATE" | "NO_TRADABLE_EDGE">>;
  readonly excludedMissingAcceptanceCount: number;
}

function exactUtcMinute(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0 && value % MINUTE_MS === 0;
}

export function sec8kReactionTime(eventTime: number): number {
  if (!Number.isSafeInteger(eventTime) || eventTime < 0) throw new Error("EVENT_TIME_INVALID");
  const afterDelay = eventTime + SEC_8K_REACTION_DELAY_MS;
  return Math.floor(afterDelay / MINUTE_MS) * MINUTE_MS + MINUTE_MS;
}

function validateInputs(events: readonly StudyEvent[], params: EventStudyParams): void {
  if (!/^[0-9a-f]{64}$/.test(params.registrationHash) || params.seed.length < 1 || params.seed.length > 128 ||
      !Number.isSafeInteger(params.baselineSamplesPerEvent) || params.baselineSamplesPerEvent < 1 || params.baselineSamplesPerEvent > 100_000 ||
      !Number.isSafeInteger(params.minimumEvents) || params.minimumEvents < 1 || params.minimumEvents > 100_000 ||
      params.baselineMarginBps < 0n || (params.fundingDataPolicy !== undefined && !["ALLOW_DIRECTIONAL_FALLBACK", "OBSERVED_ONLY"].includes(params.fundingDataPolicy))) throw new Error("STUDY_PARAMS_INVALID");
  const accessions = new Set<string>();
  for (const event of events) {
    if (!/^\d{10}-\d{2}-\d{6}$/.test(event.accession) || !event.issuer || event.issuer.length > 160 ||
        !Number.isSafeInteger(event.eventTime) || event.eventTime < 0 || (event.form !== "8-K" && event.form !== "8-K/A") ||
        event.label !== "BTC_PURCHASE" || !event.reviewerNote || event.reviewerNote.length > 2000 || accessions.has(event.accession)) throw new Error("STUDY_EVENT_INVALID");
    accessions.add(event.accession);
  }
  const markTimes = new Set<number>();
  for (const mark of params.marks) {
    if (mark.instrumentId !== "BTC-USD-PERP" || !exactUtcMinute(mark.time) || !Number.isSafeInteger(mark.availableAt) ||
        mark.availableAt < mark.time || mark.priceAtoms <= 0n || mark.priceScale !== 2 || markTimes.has(mark.time)) throw new Error("STUDY_MARK_INVALID");
    markTimes.add(mark.time);
  }
  const fundingKeys = new Set<string>();
  for (const event of params.funding) {
    const key = `${event.instrumentId}@${event.fundingTime}`;
    if (event.instrumentId !== "BTC-USD-PERP" || !Number.isSafeInteger(event.fundingTime) || !Number.isSafeInteger(event.availableAt) ||
        event.availableAt < event.fundingTime || fundingKeys.has(key)) throw new Error("STUDY_FUNDING_INVALID");
    fundingKeys.add(key);
  }
}

function eligibleMarkAt(marks: readonly StudyMark[], time: number): StudyMark | null {
  const eligible = marks.filter(mark => mark.time === time && mark.availableAt <= time);
  return eligible.length === 1 ? eligible[0]! : null;
}

function lastEligibleMarkAtOrBefore(marks: readonly StudyMark[], time: number): StudyMark | null {
  return marks.filter(mark => mark.time <= time && mark.availableAt <= time).sort((a, b) => b.time - a.time)[0] ?? null;
}

function makeReturn(marks: readonly StudyMark[], funding: readonly AvailableFunding[], entryTime: number, horizon: 1 | 4 | 24, fundingDataPolicy: EventStudyParams["fundingDataPolicy"] = "ALLOW_DIRECTIONAL_FALLBACK"): HorizonReturn {
  const exitTime = entryTime + horizon * BAR_INTERVAL_MS;
  const entry = eligibleMarkAt(marks, entryTime);
  if (!entry) return Object.freeze({ horizonHours: horizon, entryTime, exitTime, grossBps: null, costBps: null, fundingBps: null, netBps: null, dataGap: "ENTRY_MARK_MISSING_OR_UNAVAILABLE", fundingCoverage: "UNKNOWN" });
  const exit = eligibleMarkAt(marks, exitTime);
  if (!exit) return Object.freeze({ horizonHours: horizon, entryTime, exitTime, grossBps: null, costBps: null, fundingBps: null, netBps: null, dataGap: "EXIT_MARK_MISSING_OR_UNAVAILABLE", fundingCoverage: "UNKNOWN" });
  let missingFundingSlots = 0;
  const fundingSlotCount = horizon;
  for (let start = entryTime; start < exitTime; start += BAR_INTERVAL_MS) {
    const slotEvents = funding.filter(item => item.instrumentId === "BTC-USD-PERP" && item.fundingTime > start && item.fundingTime <= start + BAR_INTERVAL_MS && item.availableAt <= exitTime);
    if (slotEvents.length === 0) missingFundingSlots++;
  }
  const fundingCoverage: HorizonReturn["fundingCoverage"] = missingFundingSlots === 0 ? "OBSERVED" : missingFundingSlots === fundingSlotCount ? "FALLBACK" : "MIXED";
  if (fundingDataPolicy === "OBSERVED_ONLY" && missingFundingSlots > 0) return Object.freeze({ horizonHours: horizon, entryTime, exitTime, grossBps: null, costBps: null, fundingBps: null, netBps: null, dataGap: "OBSERVED_FUNDING_SLOT_MISSING", fundingCoverage: "INCOMPLETE" });
  const prediction = {
    version: DIRECTIONAL_SIGNAL_VERSION, instrumentId: "BTC-USD-PERP" as const, decisionTimestamp: entryTime,
    decisionBarCloseTime: entryTime, direction: "LONG" as const, reasonCode: "TREND_UP_CONFIRMED" as const,
    horizonBars: horizon, trendBps: null, momentumBps: null, meanAbsReturnBps: null,
    inputHash: createHash("sha256").update(`sec-8k-event-study|${entryTime}|${horizon}`).digest("hex"),
  };
  try {
    const scored = scoreObservedPrediction(
      prediction,
      entryTime,
      { time: entry.time, priceAtoms: entry.priceAtoms, priceScale: 2 },
      { time: exit.time, priceAtoms: exit.priceAtoms, priceScale: 2 },
      funding.filter(item => item.availableAt <= exitTime),
    );
    if (scored.status !== "SCORED" || scored.grossBps === null || scored.costBps === null || scored.fundingBps === null || scored.netBps === null) throw new Error("SCORER_INCOMPLETE");
    return Object.freeze({ horizonHours: horizon, entryTime, exitTime, grossBps: scored.grossBps, costBps: scored.costBps, fundingBps: scored.fundingBps, netBps: scored.netBps, dataGap: null, fundingCoverage });
  } catch {
    return Object.freeze({ horizonHours: horizon, entryTime, exitTime, grossBps: null, costBps: null, fundingBps: null, netBps: null, dataGap: "COST_SCORING_FAILED", fundingCoverage });
  }
}

function aggregate(values: readonly (bigint | null)[]): ReturnAggregate {
  const included = values.filter((value): value is bigint => value !== null).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  if (!included.length) return Object.freeze({ count: 0, meanBps: null, medianBps: null, hitRateBps: null, netSumBps: null, worstBps: null });
  const count = BigInt(included.length);
  const median = included.length % 2 ? included[(included.length - 1) / 2]! : floorDivision(included[included.length / 2 - 1]! + included[included.length / 2]!, 2n);
  return Object.freeze({
    count: included.length,
    meanBps: floorDivision(included.reduce((sum, v) => sum + v, 0n), count),
    medianBps: median,
    hitRateBps: floorDivision(BigInt(included.filter(value => value > 0n).length) * BPS, count),
    netSumBps: included.reduce((sum, v) => sum + v, 0n),
    worstBps: included[0]!,
  });
}

function xorshift(seed: string): () => number {
  const digest = createHash("sha256").update(seed).digest();
  let state = digest.readUInt32BE(0) || 0x9e3779b9;
  return () => {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return state >>> 0;
  };
}

function sameWeekdayAndHour(a: number, b: number): boolean {
  const da = new Date(a); const db = new Date(b);
  return da.getUTCDay() === db.getUTCDay() && da.getUTCHours() === db.getUTCHours();
}

function distanceFromEvents(time: number, events: readonly StudyEvent[]): boolean {
  return events.some(event => Math.abs(time - event.eventTime) <= 48 * 60 * 60 * 1000);
}

export function runSec8kEventStudy(events: readonly StudyEvent[], params: EventStudyParams & { readonly excludedMissingAcceptanceCount?: number }): EventStudyResult {
  validateInputs(events, params);
  const excludedMissingAcceptanceCount = params.excludedMissingAcceptanceCount ?? 0;
  if (!Number.isSafeInteger(excludedMissingAcceptanceCount) || excludedMissingAcceptanceCount < 0) throw new Error("EXCLUDED_EVENT_COUNT_INVALID");
  const marks = [...params.marks].sort((a, b) => a.time - b.time);
  const funding = [...params.funding].sort((a, b) => a.fundingTime - b.fundingTime);
  const eventRows: EventStudyRow[] = events.map(event => {
    const reactionTime = sec8kReactionTime(event.eventTime);
    const start = lastEligibleMarkAtOrBefore(marks, event.eventTime - DAY_MS);
    const end = lastEligibleMarkAtOrBefore(marks, event.eventTime);
    const preMarksFresh = start !== null && end !== null && event.eventTime - DAY_MS - start.time <= BAR_INTERVAL_MS && event.eventTime - end.time <= BAR_INTERVAL_MS;
    const preEventDriftBps = preMarksFresh ? floorDivision((end!.priceAtoms - start!.priceAtoms) * BPS, start!.priceAtoms) : null;
    const horizons = Object.fromEntries(SEC_8K_HORIZONS_HOURS.map(h => [h, makeReturn(marks, funding, reactionTime, h, params.fundingDataPolicy)])) as Record<1 | 4 | 24, HorizonReturn>;
    return Object.freeze({ accession: event.accession, issuer: event.issuer, eventTime: event.eventTime, reactionTime, preEventDriftBps, preEventGap: preMarksFresh ? null : "PRE_EVENT_MARK_MISSING_STALE_OR_UNAVAILABLE", horizons: Object.freeze(horizons) });
  });
  const aggregates = Object.fromEntries(SEC_8K_HORIZONS_HOURS.map(h => [h, aggregate(eventRows.map(row => row.horizons[h].netBps))])) as Record<1 | 4 | 24, ReturnAggregate>;
  const baselineRows: BaselineRow[] = [];
  let plannedMatches: readonly BaselineSamplePlan[];
  if (params.baselineSamples) {
    plannedMatches = params.baselineSamples;
    if (plannedMatches.length !== events.length * params.baselineSamplesPerEvent) throw new Error("BASELINE_PLAN_LENGTH_INVALID");
    const eventByAccession = new Map(events.map(event => [event.accession, event]));
    const seen = new Set<string>();
    for (const match of plannedMatches) {
      const event = eventByAccession.get(match.eventAccession);
      const key = `${match.eventAccession}/${match.sampleIndex}`;
      if (!event || !Number.isSafeInteger(match.sampleIndex) || match.sampleIndex < 0 || match.sampleIndex >= params.baselineSamplesPerEvent || seen.has(key) ||
          !exactUtcMinute(match.matchedEventTime) || !exactUtcMinute(match.entryTime) || !sameWeekdayAndHour(match.matchedEventTime, event.eventTime) ||
          distanceFromEvents(match.matchedEventTime, events) || match.entryTime !== Math.ceil((match.matchedEventTime + sec8kReactionTime(event.eventTime) - event.eventTime) / MINUTE_MS) * MINUTE_MS) throw new Error("BASELINE_PLAN_INVALID");
      seen.add(key);
    }
  } else {
    const rng = xorshift(params.seed);
    const candidateTimes = marks.map(mark => mark.time).filter(time => !distanceFromEvents(time, events));
    const sampled: BaselineSamplePlan[] = [];
    for (const event of events) {
      const candidates = candidateTimes.filter(time => sameWeekdayAndHour(time, event.eventTime));
      if (!candidates.length) throw new Error("BASELINE_CANDIDATES_MISSING");
      const shuffled = [...candidates];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = rng() % (i + 1);
        [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!];
      }
      const offset = sec8kReactionTime(event.eventTime) - event.eventTime;
      for (let sampleIndex = 0; sampleIndex < params.baselineSamplesPerEvent; sampleIndex++) {
        const chosen = shuffled[sampleIndex % shuffled.length]!;
        const entryTime = Math.ceil((chosen + offset) / MINUTE_MS) * MINUTE_MS;
        sampled.push({ eventAccession: event.accession, sampleIndex, matchedEventTime: chosen, entryTime, reusedCandidate: sampleIndex >= candidates.length });
      }
    }
    plannedMatches = sampled;
  }
  for (const match of plannedMatches) {
    const horizons = Object.fromEntries(SEC_8K_HORIZONS_HOURS.map(h => [h, makeReturn(marks, funding, match.entryTime, h, params.fundingDataPolicy)])) as Record<1 | 4 | 24, HorizonReturn>;
    baselineRows.push(Object.freeze({ ...match, horizons: Object.freeze(horizons) }));
  }
  const baselineAggregates = Object.fromEntries(SEC_8K_HORIZONS_HOURS.map(h => [h, aggregate(baselineRows.map(row => row.horizons[h].netBps))])) as Record<1 | 4 | 24, ReturnAggregate>;
  const decisions = Object.fromEntries(SEC_8K_HORIZONS_HOURS.map(h => {
    const event = aggregates[h]; const baseline = baselineAggregates[h];
    const qualifies = event.count >= params.minimumEvents && baseline.count > 0 && event.meanBps !== null && baseline.meanBps !== null &&
      event.meanBps > 0n && event.meanBps - baseline.meanBps >= params.baselineMarginBps;
    return [h, qualifies ? "EDGE_CANDIDATE" : "NO_TRADABLE_EDGE"];
  })) as Record<1 | 4 | 24, "EDGE_CANDIDATE" | "NO_TRADABLE_EDGE">;
  return Object.freeze({
    contractVersion: SEC_8K_EVENT_STUDY_VERSION, baselineVersion: SEC_8K_BASELINE_VERSION,
    registrationHash: params.registrationHash, seed: params.seed, rows: Object.freeze(eventRows),
    aggregates: Object.freeze(aggregates), baselineRows: Object.freeze(baselineRows), baselineAggregates: Object.freeze(baselineAggregates),
    decisions: Object.freeze(decisions), excludedMissingAcceptanceCount,
  });
}
