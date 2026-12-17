import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { runSec8kEventStudy, type AvailableFunding, type StudyEvent, type StudyMark } from "../src/domain/research/event-study";

const root = process.cwd();
const specPath = resolve(root, "docs/superpowers/specs/2026-12-16-sec-8k-btc-event-study-design.md");
const reportPath = resolve(root, "docs/evidence/sec-8k-btc-event-study-2026-12-16.md");
const minute = 60_000;
const hour = 3_600_000;
const day = 86_400_000;
const preRegistrationHash = createHash("sha256").update(readFileSync(specPath)).digest("hex");
const eventTimes = [Date.UTC(2026, 0, 5, 9), Date.UTC(2026, 0, 12, 9)];
const baselineTime = Date.UTC(2026, 0, 26, 9);
const events: StudyEvent[] = eventTimes.map((eventTime, index) => ({
  accession: "000000000" + (index + 1) + "-26-00000" + (index + 1),
  issuer: "Synthetic Issuer " + (index + 1),
  eventTime,
  form: index === 0 ? "8-K" : "8-K/A",
  label: "BTC_PURCHASE",
  reviewerNote: "Deterministic runner fixture; not a real filing or owner label.",
}));
const marks: StudyMark[] = [];
const funding: AvailableFunding[] = [];
function addPath(base: number, profitable: boolean): void {
  const entryTime = base + 6 * minute;
  marks.push(
    { instrumentId: "BTC-USD-PERP", time: base - day, priceAtoms: 100_000n, availableAt: base - day, priceScale: 2 },
    { instrumentId: "BTC-USD-PERP", time: base, priceAtoms: 100_100n, availableAt: base, priceScale: 2 },
    { instrumentId: "BTC-USD-PERP", time: entryTime, priceAtoms: 100_000n, availableAt: entryTime, priceScale: 2 },
  );
  for (let h = 1; h <= 24; h++) {
    const time = entryTime + h * hour;
    funding.push({ instrumentId: "BTC-USD-PERP", fundingTime: time, ratePpm: 0n, availableAt: time });
    if (h === 1 || h === 4 || h === 24) marks.push({ instrumentId: "BTC-USD-PERP", time, priceAtoms: profitable ? 100_300n : 100_000n, availableAt: time, priceScale: 2 });
  }
}
for (const eventTime of eventTimes) addPath(eventTime, true);
addPath(baselineTime, false);

if (process.argv.includes("--live")) {
  if (!process.argv.includes("--approval")) throw new Error("LIVE_MODE_REQUIRES_EXPLICIT_APPROVAL_FLAG");
  const discovery = JSON.parse(readFileSync(resolve(root, "config/intelligence/event-intelligence-news-discovery.production.json"), "utf8")) as { usageApprovals?: { usage: string; approval: string }[] };
  const sec = JSON.parse(readFileSync(resolve(root, "config/intelligence/sec-edgar-8k-source-qualification.production.json"), "utf8")) as { approvals?: Record<string, string>; productionAcquisition?: string };
  const researchApproved = discovery.usageApprovals?.some(item => item.usage === "SIGNAL_RESEARCH" && item.approval === "APPROVED") === true;
  const acquisitionApproved = sec.approvals?.ACQUISITION === "APPROVED" && sec.productionAcquisition === "APPROVED";
  if (!researchApproved || !acquisitionApproved) throw new Error("LIVE_MODE_BLOCKED_BY_OWNER_APPROVAL_CONFIG");
  throw new Error("LIVE_MODE_NOT_IMPLEMENTED: only offline fixture inputs are supported");
}
for (const arg of process.argv.slice(2)) if (arg.startsWith("--") && arg !== "--live" && arg !== "--approval") throw new Error("UNKNOWN_ARGUMENT");
const result = runSec8kEventStudy(events, {
  registrationHash: preRegistrationHash, seed: "0x8b7c2026", baselineSamplesPerEvent: 20,
  minimumEvents: 10, baselineMarginBps: 5n, marks, funding, excludedMissingAcceptanceCount: 0,
});
const bps = (value: bigint | null) => value === null ? "N/A" : value.toString();
const eventTable = result.rows.map(row => "| " + row.accession + " | " + row.issuer + " | " + new Date(row.eventTime).toISOString() + " | " + new Date(row.reactionTime).toISOString() + " | " + bps(row.preEventDriftBps) + " | " + bps(row.horizons[1].netBps) + " | " + bps(row.horizons[4].netBps) + " | " + bps(row.horizons[24].netBps) + " |").join("\n");
const horizonTable = ([1, 4, 24] as const).map(h => {
  const actual = result.aggregates[h]; const baseline = result.baselineAggregates[h];
  return "| +" + h + "h | " + actual.count + " | " + bps(actual.meanBps) + " | " + bps(actual.medianBps) + " | " + bps(actual.hitRateBps) + " | " + bps(actual.netSumBps) + " | " + baseline.count + " | " + bps(baseline.meanBps) + " | " + result.decisions[h] + " (fixture only) |";
}).join("\n");
const report = [
  "# SEC 8-K BTC purchase event study — fixture run",
  "",
  "**Status: FIXTURE DEMONSTRATION ONLY — no real filings or market history evaluated.** Values verify arithmetic, cost/funding reuse, matching, and report wiring. They are synthetic and must not be treated as an empirical study, profit claim, forecast, or edge conclusion.",
  "",
  "- Pre-registration: [design](../superpowers/specs/2026-12-16-sec-8k-btc-event-study-design.md)",
  "- Pre-registration SHA-256: " + preRegistrationHash,
  "- Study version: " + result.contractVersion,
  "- Baseline version/seed: " + result.baselineVersion + " / " + result.seed,
  "- Cost implementation: existing directional-scoring/v2 and directional-cost/v2; fixture round trip is 26 bps and funding is zero.",
  "- Owner approval: SIGNAL_RESEARCH only, approved by Robert on 2026-12-16. Acquisition, storage, signalGeneration, scheduler and trading remain blocked.",
  "- Synthetic filings excluded for missing/invalid acceptanceDateTime: " + result.excludedMissingAcceptanceCount,
  "",
  "## Synthetic event rows", "",
  "| Accession (synthetic) | Issuer | Event UTC | Reaction UTC | Pre-event drift bps | +1h net bps | +4h net bps | +24h net bps |",
  "|---|---|---|---|---:|---:|---:|---:|", eventTable, "",
  "## Synthetic aggregate compared with matched baseline", "",
  "| Horizon | Event n | Mean net bps | Median net bps | Hit rate bps | Net sum bps | Baseline n | Baseline mean net bps | Decision rule |",
  "|---|---:|---:|---:|---:|---:|---:|---:|---|", horizonTable, "",
  "The fixture demonstrates the arithmetic, but correctly fails the registered minimum event count (2 < 10) at every horizon. It provides no evidence about actual filings. Pre-event drift is reported separately from post-reaction returns.",
  "",
  "## Limitations and next gate", "",
  "No owner-reviewed accession labels or verified issuer CIKs were used. The issuer list remains a proposal with placeholders, and manual labels remain empty. The sparse synthetic series also leaves some matched baseline samples with data gaps. Repository tables are schema evidence only: hourly perp_market_bars and perp_funding_rates were introduced by migration 20261210180000_perp_market_data.sql; minute perp_mark_ticks by migration 20261213200000_perp_mark_ticks.sql. No hosted DB query or data fetch occurred; exact row coverage is unverified.",
  "",
  "Kraken's documented 1-minute candle resolution is suitable in granularity, but history depth, timestamp meaning, gaps, funding completeness and usage rights remain unresolved in the source qualification proposal. Stop before any live SEC or market-data acquisition until Robert separately reviews and approves that source and a specific historical window. Few real BTC-purchase filings per year will leave low statistical power even after qualification.",
  "",
].join("\n");
writeFileSync(reportPath, report, "utf8");
process.stdout.write("Wrote fixture-only report: " + reportPath + "\n");
