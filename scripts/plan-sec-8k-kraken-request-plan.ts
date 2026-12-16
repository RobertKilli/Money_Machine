import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import labelsConfig from "../config/intelligence/sec-8k-btc-labels.json";
import { parseSec8kBtcLabels, isSec8kConfoundedLabel } from "../src/domain/research/sec-8k-btc-labels";
import { runSec8kEventStudy, sec8kReactionTime, type StudyEvent, type StudyMark } from "../src/domain/research/event-study";

type FilingMetadata = Readonly<{ issuer: string; cik: string; accession: string; form: "8-K" | "8-K/A"; filingDate: string; acceptanceDateTime: string | null }>;
type PlannedMinuteSet = Readonly<{ category: "PRIMARY_EVENT" | "PRIMARY_BASELINE" | "SENSITIVITY_EVENT" | "SENSITIVITY_BASELINE" | "POSSIBLE_CONTROL"; time: number }>;
const root = process.cwd();
const HOUR = 3_600_000;
const MINUTE = 60_000;
const DAY = 86_400_000;
const MAX_FUNDING = "2025-12-10T00:00:00.000Z";
const labels = parseSec8kBtcLabels(labelsConfig);
if (!labels) throw new Error("OWNER_APPROVED_LABELS_INVALID");
const metadataPath = resolve(root, "docs/evidence/sec-8k-btc-filings-2026-12-16.json");
const metadata = JSON.parse(readFileSync(metadataPath, "utf8")) as { filings: FilingMetadata[] };
if (!Array.isArray(metadata.filings)) throw new Error("SEC_FILING_METADATA_INVALID");
const filingMap = new Map(metadata.filings.map(filing => [filing.accession, filing]));
const allPurchases = labels.labels.filter(label => label.label === "BTC_PURCHASE");
const missingMetadata = allPurchases.filter(label => !filingMap.has(label.accession));
if (missingMetadata.length) throw new Error("APPROVED_LABEL_METADATA_MISSING");
const missingAcceptanceCount = allPurchases.filter(label => !filingMap.get(label.accession)!.acceptanceDateTime).length;
function makeEvents(selected: typeof allPurchases): StudyEvent[] {
  return selected.flatMap(label => {
    const filing = filingMap.get(label.accession)!;
    if (!filing.acceptanceDateTime) return [];
    if (filing.cik !== label.cik || filing.issuer !== label.issuer) throw new Error("LABEL_METADATA_IDENTITY_MISMATCH");
    return [{ accession: label.accession, issuer: label.issuer, eventTime: Date.parse(filing.acceptanceDateTime), form: filing.form, label: "BTC_PURCHASE" as const, reviewerNote: label.note }];
  }).sort((a, b) => a.eventTime - b.eventTime || a.accession.localeCompare(b.accession));
}
const primaryEvents = makeEvents(allPurchases);
const sensitivityLabels = allPurchases.filter(label => {
  const filing = filingMap.get(label.accession)!;
  return !!filing.acceptanceDateTime && filing.acceptanceDateTime >= MAX_FUNDING && !isSec8kConfoundedLabel(label);
});
const sensitivityEvents = makeEvents(sensitivityLabels);

const plannedAt = Date.now();
const lastSettledHourlyOpen = Math.floor((plannedAt - HOUR - MINUTE) / HOUR) * HOUR;
const hourlyStart = Date.UTC(2024, 0, 1);
if (lastSettledHourlyOpen < hourlyStart) throw new Error("HOURLY_WINDOW_INVALID");
const hourlyEndExclusive = lastSettledHourlyOpen + HOUR;
const lastSettledMinuteOpen = Math.floor((plannedAt - 2 * MINUTE) / MINUTE) * MINUTE;
const specBytes = readFileSync(resolve(root, "docs/superpowers/specs/2026-12-16-sec-8k-btc-event-study-design.md"));
const registrationHash = createHash("sha256").update(specBytes).digest("hex");
const hourlyMarks: StudyMark[] = [];
for (let time = hourlyStart; time <= lastSettledHourlyOpen; time += HOUR) hourlyMarks.push({ instrumentId: "BTC-USD-PERP", time, priceAtoms: 100_000n, availableAt: time, priceScale: 2 });
const baselineParams = { registrationHash, seed: "0x8b7c2026", baselineSamplesPerEvent: 20, minimumEvents: 10, baselineMarginBps: 5n, marks: hourlyMarks, funding: [] as const };
function baselineRows(events: StudyEvent[]) {
  return runSec8kEventStudy(events, baselineParams).baselineRows;
}
const primaryBaselines = baselineRows(primaryEvents);
const sensitivityBaselines = baselineRows(sensitivityEvents);

const pointSets: PlannedMinuteSet[] = [];
function addTradePoints(category: PlannedMinuteSet["category"], time: number): void {
  for (const horizon of [0, 1, 4, 24]) pointSets.push({ category, time: time + horizon * HOUR });
}
for (const event of primaryEvents) addTradePoints("PRIMARY_EVENT", sec8kReactionTime(event.eventTime));
for (const row of primaryBaselines) addTradePoints("PRIMARY_BASELINE", row.entryTime);
for (const event of sensitivityEvents) addTradePoints("SENSITIVITY_EVENT", sec8kReactionTime(event.eventTime));
for (const row of sensitivityBaselines) addTradePoints("SENSITIVITY_BASELINE", row.entryTime);

const controls = ["0001193125-25-327598", "0001193125-26-202611", "0001193125-26-286871"] as const;
const controlEvents = controls.map(accession => {
  const filing = filingMap.get(accession);
  if (!filing?.acceptanceDateTime || filing.issuer !== "Strategy Inc" || filing.form !== "8-K") throw new Error("POSSIBLE_CONTROL_METADATA_INVALID");
  return filing;
});
for (const filing of controlEvents) addTradePoints("POSSIBLE_CONTROL", sec8kReactionTime(Date.parse(filing.acceptanceDateTime!)));

const pointCategories = Object.fromEntries(["PRIMARY_EVENT", "PRIMARY_BASELINE", "SENSITIVITY_EVENT", "SENSITIVITY_BASELINE", "POSSIBLE_CONTROL"].map(category => [category, new Set<number>()])) as Record<PlannedMinuteSet["category"], Set<number>>;
let unavailableMinutePointCount = 0;
for (const point of pointSets) {
  if (point.time > lastSettledMinuteOpen) { unavailableMinutePointCount++; continue; }
  pointCategories[point.category].add(point.time);
}
const minuteTimes = [...new Set(Object.values(pointCategories).flatMap(times => [...times]))].sort((a, b) => a - b);

const hourlyRequests: Array<{ from: number; to: number; count: number }> = [];
for (let from = hourlyStart; from < hourlyEndExclusive;) {
  const utcDayStart = Math.floor(from / DAY) * DAY;
  const to = Math.min(utcDayStart + DAY, hourlyEndExclusive);
  const count = Math.ceil((to - from) / HOUR);
  hourlyRequests.push({ from: Math.floor(from / 1000), to: Math.floor(to / 1000), count });
  from = to;
}
const hourlyPaths = hourlyRequests.map(request => `/api/charts/v1/mark/PF_XBTUSD/1h?from=${request.from}&to=${request.to}&count=${request.count}`);
// A candle stamped at measurement time t is not available until t+1m. Fetch the
// preceding interval [t-1m,t) and use its close at t to honor the preregistered
// availableAt=time+interval rule without look-ahead.
const minutePaths = minuteTimes.map(time => `/api/charts/v1/mark/PF_XBTUSD/1m?from=${Math.floor(time / 1000) - 60}&to=${Math.floor(time / 1000)}&count=1`);
const fundingPath = "/derivatives/api/v3/historical-funding-rates?symbol=PF_XBTUSD";
const requestPlanLines = [...hourlyPaths, ...minutePaths, fundingPath];
const planHash = createHash("sha256").update(JSON.stringify({
  plannedAt: new Date(plannedAt).toISOString(), hourlyStart, hourlyEndExclusive, lastSettledMinuteOpen,
  primaryEvents: primaryEvents.map(event => [event.accession, event.eventTime]),
  sensitivityEvents: sensitivityEvents.map(event => [event.accession, event.eventTime]),
  primaryBaselines: primaryBaselines.map(row => [row.eventAccession, row.sampleIndex, row.matchedEventTime, row.entryTime]),
  sensitivityBaselines: sensitivityBaselines.map(row => [row.eventAccession, row.sampleIndex, row.matchedEventTime, row.entryTime]),
  controlEvents: controlEvents.map(filing => [filing.accession, filing.acceptanceDateTime]),
  requestPlanLines,
})).digest("hex");
const plan = {
  contractVersion: "sec-8k-kraken-event-study-request-plan/v1",
  planAsOf: new Date(plannedAt).toISOString(),
  acquisitionWindow: { from: new Date(hourlyStart).toISOString(), lastHourlyCandleOpen: new Date(lastSettledHourlyOpen).toISOString(), lastSettledMinuteOpen: new Date(lastSettledMinuteOpen).toISOString(), hourlyEndExclusive: new Date(hourlyEndExclusive).toISOString() },
  registrationHash,
  source: "Kraken Futures public PF_XBTUSD candles and funding endpoint; planning only, no network used.",
  labelCounts: { approvedLabels: labels.labels.length, primaryPurchaseEvents: primaryEvents.length, missingAcceptanceExcluded: missingAcceptanceCount, confoundedPurchaseLabels: allPurchases.filter(isSec8kConfoundedLabel).length, sensitivityEventsFrom2025_12_10WithObservedFundingAndNotConfounded: sensitivityEvents.length, possibleStrategyControls: controlEvents.length },
  baseline: {
    version: "sec-8k-btc-baseline/v1", seed: "0x8b7c2026", samplesPerEvent: 20,
    primarySampleCount: primaryBaselines.length, sensitivitySampleCount: sensitivityBaselines.length,
    candidates: "Hourly UTC candle timestamps in the planned history, as used by the event-study baseline sampler. The exact sampled matches are pinned here so the acquisition requests are reproducible.",
    primarySamples: primaryBaselines.map(row => ({ eventAccession: row.eventAccession, sampleIndex: row.sampleIndex, matchedEventTime: new Date(row.matchedEventTime).toISOString(), entryTime: new Date(row.entryTime).toISOString(), reusedCandidate: row.reusedCandidate })),
    sensitivitySamples: sensitivityBaselines.map(row => ({ eventAccession: row.eventAccession, sampleIndex: row.sampleIndex, matchedEventTime: new Date(row.matchedEventTime).toISOString(), entryTime: new Date(row.entryTime).toISOString(), reusedCandidate: row.reusedCandidate })),
  },
  markPlan: { hourlyCandleCount: hourlyMarks.length, hourlyRequests: hourlyRequests.length, hourlyCandlesPerRequestMax: 24, minuteRequestCount: minutePaths.length, uniqueRequiredMeasurementTimesByCategory: Object.fromEntries(Object.entries(pointCategories).map(([key, values]) => [key, values.size])), minutePointsBeyondSettledCutoffOmitted: unavailableMinutePointCount, measurementTimes: minuteTimes, minuteCandleRule: "For measurement time t, request the immediately preceding 1m interval [t-60s,t) and use its close; availableAt=t." },
  fundingRequests: 1,
  plannedRequestCount: requestPlanLines.length,
  hardCapToUseForAnySeparatelyApprovedAcquisition: requestPlanLines.length,
  requestsPerSecond: 1,
  lowerBoundRuntimeSeconds: requestPlanLines.length,
  lowerBoundRuntime: `${Math.floor(requestPlanLines.length / 3600)}h ${Math.floor((requestPlanLines.length % 3600) / 60)}m ${requestPlanLines.length % 60}s`,
  requestPlanSha256: planHash,
  noPriceDataFetched: true,
  noDatabaseWrites: true,
};
const outputPath = resolve(root, "docs/evidence/sec-8k-kraken-request-plan-2026-12-16.json");
writeFileSync(outputPath, JSON.stringify(plan, null, 2) + "\n", "utf8");
process.stdout.write(JSON.stringify({ ...plan, baseline: { ...plan.baseline, primarySamples: undefined, sensitivitySamples: undefined }, markPlan: { ...plan.markPlan, measurementTimes: undefined }, outputPath: "docs/evidence/sec-8k-kraken-request-plan-2026-12-16.json" }, null, 2) + "\n");
