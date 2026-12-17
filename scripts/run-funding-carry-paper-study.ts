import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { prepareFundingCarryStudyInput } from "../src/application/research/funding-carry-paper-study-input";
import { parseKrakenJsonText } from "../src/application/futures/kraken-json";
import { parseKrakenFundingRates } from "../src/application/futures/kraken-perp-parser";
import { buildKrakenStudyRequests, parseKrakenCandleResponse } from "../src/domain/research/kraken-event-study-acquisition";
import { runFundingCarryPaperStudy, FUNDING_CARRY_ACCOUNTING_VERSION, FUNDING_CARRY_SIGNAL_VERSION } from "../src/domain/research/funding-carry-paper-study";

const ROOT = process.cwd();
const BASE = "https://futures.kraken.com";
const HOUR = 3_600_000;
const SPOT_PLAN_PATH = "docs/evidence/funding-carry-spot-request-plan-2026-12-17.json";
const SEC_PLAN_PATH = "docs/evidence/sec-8k-kraken-request-plan-2026-12-16.json";
const SPOT_PLAN_SHA = "e25cf8c950d83bc4b48aaec7daf3fc362d0ec09fab571558a9cb0468f5d38635";
const REGISTRATION_SHA = "6da3e84c5dcb30e7c990b35c831781bbd414794b04949898aa13d9a0e70688e9";
const AMENDMENT_SHA = "35eecc3ed4fc5f8369d7f7b08391da7db9be835b766c0c4e6048b508804d402e";
const SEC_PLAN_SHA = "aa9aa40ec8fc481369ba6902b54633a38848bcd88b49824b78bd7ea96bcd078c";
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const bytesAt = (path: string) => readFileSync(resolve(ROOT, path));
const assert: (condition: unknown, code: string) => asserts condition = (condition, code) => { if (!condition) throw new Error(code); };

interface Envelope { url: string; status: number; body: string; bodySha256: string; fetchedAt: number }
interface SpotRequest { pathAndQuery: string; from: string; toExclusive: string; expectedHourlyCandles: number }
interface SpotPlan { requestCount: number; requests: readonly SpotRequest[]; window: { from: string; endExclusive: string } }
interface SecPlan {
  acquisitionWindow: { from: string; lastHourlyCandleOpen: string; hourlyEndExclusive: string };
  hardCapToUseForAnySeparatelyApprovedAcquisition: number;
  markPlan: { measurementTimes: readonly number[]; hourlyCandleCount: number; hourlyRequests: number; minuteRequestCount: number };
  fundingRequests: number; plannedRequestCount: number; requestPlanSha256: string;
}

function cached(path: string, expectedUrl: string): { envelope: Envelope; responseSha256: string } {
  const bytes = bytesAt(path);
  const envelope = JSON.parse(bytes.toString("utf8")) as Envelope;
  assert(envelope.url === expectedUrl && envelope.status === 200 && typeof envelope.body === "string" && sha(envelope.body) === envelope.bodySha256, `CACHE_ENVELOPE_INVALID:${path}`);
  return { envelope, responseSha256: sha(bytes) };
}

function secCachePath(requestPath: string): string { return `.cache/sec-8k-kraken-event-study/responses/${sha(requestPath)}.json`; }
function spotCachePath(pathAndQuery: string): string { return `.cache/funding-carry-spot-study/responses/${sha(pathAndQuery)}.json`; }
function iso(ms: number): string { return new Date(ms).toISOString(); }
function money(value: bigint): string { return value.toString(); }
function pctBps(value: bigint): string { return `${(Number(value) / 100).toFixed(2)}%`; }

const spotPlanBytes = bytesAt(SPOT_PLAN_PATH);
const secPlanBytes = bytesAt(SEC_PLAN_PATH);
assert(sha(spotPlanBytes) === SPOT_PLAN_SHA, "SPOT_PLAN_SHA256_MISMATCH");
assert(sha(secPlanBytes) === SEC_PLAN_SHA, "SEC_PLAN_SHA256_MISMATCH");
assert(sha(bytesAt("docs/superpowers/specs/2026-12-17-funding-carry-paper-study-design.md")) === REGISTRATION_SHA, "REGISTRATION_SHA256_MISMATCH");
assert(sha(bytesAt("docs/superpowers/specs/2026-12-17-funding-carry-paper-study-amendment-1.md")) === AMENDMENT_SHA, "AMENDMENT_SHA256_MISMATCH");

const spotPlan = JSON.parse(spotPlanBytes.toString("utf8")) as SpotPlan;
const secPlan = JSON.parse(secPlanBytes.toString("utf8")) as SecPlan;
assert(spotPlan.requestCount === 373 && spotPlan.requests.length === 373, "SPOT_PLAN_SCOPE_INVALID");
const secRequests = buildKrakenStudyRequests(secPlan);
assert(secRequests.length === 3890 && secRequests.length === secPlan.plannedRequestCount, "SEC_PLAN_SCOPE_INVALID");
const secExpected = new Set(secRequests.map((request) => `${BASE}${request.url}`));
const secResponseDir = resolve(ROOT, ".cache/sec-8k-kraken-event-study/responses");
const spotResponseDir = resolve(ROOT, ".cache/funding-carry-spot-study/responses");
assert(readdirSync(secResponseDir).filter((name) => name.endsWith(".json")).length === 3890, "SEC_CACHE_COUNT_MISMATCH");
assert(readdirSync(spotResponseDir).filter((name) => name.endsWith(".json")).length === 373, "SPOT_CACHE_COUNT_MISMATCH");
const secUrls = new Set(readdirSync(secResponseDir).filter((name) => name.endsWith(".json")).map((name) => {
  const env = JSON.parse(readFileSync(resolve(secResponseDir, name), "utf8")) as Envelope;
  assert(secExpected.has(env.url), `SEC_CACHE_URL_OUTSIDE_PLAN:${name}`);
  return env.url;
}));
assert(secUrls.size === 3890, "SEC_CACHE_URL_COUNT_MISMATCH");

const markBodies: unknown[] = [];
const markResponseHashes: string[] = [];
const markCandles: { time: number; close: string }[] = [];
let secFetchedAt = 0;
for (const request of secRequests) {
  if (request.kind !== "HOURLY_MARKS") continue;
  const url = `${BASE}${request.url}`;
  const hit = cached(secCachePath(request.url), url);
  const parsed = parseKrakenCandleResponse(parseKrakenJsonText(hit.envelope.body), request);
  markCandles.push(...parsed.candles);
  markBodies.push(parseKrakenJsonText(hit.envelope.body));
  markResponseHashes.push(hit.responseSha256);
  secFetchedAt = Math.max(secFetchedAt, hit.envelope.fetchedAt);
}
const fundingRequest = secRequests.find((request) => request.kind === "FUNDING");
assert(fundingRequest?.kind === "FUNDING", "SEC_FUNDING_REQUEST_MISSING");
const fundingUrl = `${BASE}${fundingRequest.url}`;
const fundingHit = cached(secCachePath(fundingRequest.url), fundingUrl);
secFetchedAt = Math.max(secFetchedAt, fundingHit.envelope.fetchedAt);
const fundingResponse = parseKrakenJsonText(fundingHit.envelope.body);
const parsedFunding = parseKrakenFundingRates(fundingResponse, { instrumentId: "BTC-USD-PERP", fetchedAt: secFetchedAt, includeHistorical: true });
assert(parsedFunding.status === "OK", `SEC_FUNDING_PARSE_${parsedFunding.status === "OK" ? "UNKNOWN" : parsedFunding.reason}`);

const spotBodies: unknown[] = [];
const spotResponseHashes: string[] = [];
const spotCandles: { time: number; close: string }[] = [];
let spotFetchedAt = 0;
for (const request of spotPlan.requests) {
  const url = `${BASE}${request.pathAndQuery}`;
  const hit = cached(spotCachePath(request.pathAndQuery), url);
  const body = JSON.parse(hit.envelope.body) as { candles?: unknown[] };
  assert(Array.isArray(body.candles) && body.candles.length <= request.expectedHourlyCandles, `SPOT_CANDLE_COUNT_INVALID:${request.pathAndQuery}`);
  for (const row of body.candles) {
    assert(row && typeof row === "object" && typeof (row as { time?: unknown }).time === "number", "SPOT_CANDLE_INVALID");
    const time = (row as { time: number }).time;
    assert(time >= Date.parse(request.from) && time < Date.parse(request.toExclusive) && time % HOUR === 0, "SPOT_CANDLE_OUTSIDE_PLAN");
  }
  spotCandles.push(...body.candles as { time: number; close: string }[]);
  spotBodies.push(body);
  spotResponseHashes.push(hit.responseSha256);
  spotFetchedAt = Math.max(spotFetchedAt, hit.envelope.fetchedAt);
}

markCandles.sort((a, b) => a.time - b.time);
spotCandles.sort((a, b) => a.time - b.time);
assert(markCandles.length === secPlan.markPlan.hourlyCandleCount, "SEC_MARK_CANDLE_COUNT_MISMATCH");
assert(spotCandles.length === (Date.parse(spotPlan.window.endExclusive) - Date.parse(spotPlan.window.from)) / HOUR, "SPOT_HOURLY_CANDLE_COUNT_MISMATCH");
assert(new Set(markCandles.map((candle) => candle.time)).size === markCandles.length, "SEC_MARK_DUPLICATE_HOUR");
assert(new Set(spotCandles.map((candle) => candle.time)).size === spotCandles.length, "SPOT_DUPLICATE_HOUR");
assert(spotCandles.every((candle, index) => index === 0 || candle.time === spotCandles[index - 1]!.time + HOUR), "SPOT_HOURLY_GAP");
const markTimes = new Set(markCandles.map((candle) => candle.time));
const matched = spotCandles.filter((candle) => markTimes.has(candle.time));
assert(matched.length > 1, "NO_MARK_SPOT_OVERLAP");
const firstTime = matched[0]!.time;
let lastContiguous = firstTime;
for (let index = 1; index < matched.length; index++) {
  if (matched[index]!.time !== lastContiguous + HOUR) break;
  lastContiguous = matched[index]!.time;
}
const eligible = matched.filter((candle) => candle.time <= lastContiguous);
const firstHour = eligible[0]!.time;
const lastHour = eligible[eligible.length - 1]!.time;
assert(eligible.length > 1 && eligible.length === matched.length, "COMMON_WINDOW_HAS_INTERNAL_HOURLY_GAP");

const chosenSpotBodies = spotBodies.map((body) => ({ candles: (body as { candles: { time: number; close: string }[] }).candles.filter((candle) => candle.time >= firstHour && candle.time <= lastHour) })).filter((body) => body.candles.length > 0);
const chosenMarkBodies = markBodies.map((body) => ({ candles: (body as { candles: { time: number; close: string }[] }).candles.filter((candle) => candle.time >= firstHour && candle.time <= lastHour) })).filter((body) => body.candles.length > 0);
const input = prepareFundingCarryStudyInput({
  spotResponses: chosenSpotBodies,
  markResponses: chosenMarkBodies,
  fundingResponse,
  fetchedAt: Math.max(secFetchedAt, spotFetchedAt, Date.parse(spotPlan.window.endExclusive)),
});
const commonInput = { ...input, hours: input.hours.filter((hour) => hour.openTime >= firstHour && hour.openTime <= lastHour) };
assert(commonInput.hours.length === eligible.length, "ADAPTER_COMMON_WINDOW_COUNT_MISMATCH");
const study = runFundingCarryPaperStudy(commonInput);
const observedFunding = input.funding.filter((event) => event.fundingTime > firstHour && event.fundingTime <= lastHour + HOUR);
const monthlyRows = (result: typeof study.S0) => Object.entries(result.monthlyNetPnlMinor).sort(([a], [b]) => a.localeCompare(b)).map(([month, pnl]) => `| ${month} | ${money(pnl)} |`);
const strategyBlock = (name: "S0" | "S1") => {
  const result = study[name];
  return `### ${name}\n\n| Measure | Result |\n| --- | ---: |\n| Net P&L (USD cents) | ${money(result.netPnlMinor)} |\n| Funding P&L (USD cents) | ${money(result.fundingPnlMinor)} |\n| Basis P&L (USD cents) | ${money(result.basisPnlMinor)} |\n| Trading costs (USD cents) | ${money(result.costsMinor)} |\n| Annualized return on initial capital | ${pctBps(result.annualisedReturnBps)} |\n| Negative months | ${result.negativeMonths} |\n| Entries / exits / rebalances | ${result.entries} / ${result.exits} / ${result.rebalances} |\n| Maximum drawdown (USD cents) | ${money(result.maxDrawdownMinor)} |\n| Worst 24-hour adverse mark move | ${pctBps(result.worst24hAdverseMarkMoveBps)} |\n| Liquidation flag | ${result.liquidationFlag} |\n| Rebalance failure | ${result.rebalanceFailure} |\n| Cash hurdle candidate | ${result.carryCandidate} |\n\n| Month | Net P&L (USD cents) |\n| --- | ---: |\n${monthlyRows(result).join("\n") || "| No complete months | 0 |"}\n`;
};
const report = `# Funding Carry Paper Study — Offline Results\n\n**Run date:** 2026-12-17\n\n**Mode:** offline cache only; zero network requests\n\n**Status:** completed from cached public Kraken responses\n\n**Scope:** research only; PAPER_ONLY remains on. This is not investment advice, a forecast, or live/paper trading performance.\n\n## Registered inputs and coverage\n\n- Registration SHA-256: \`${REGISTRATION_SHA}\`\n- Amendment 1 SHA-256: \`${AMENDMENT_SHA}\`\n- Approved spot request plan SHA-256: \`${SPOT_PLAN_SHA}\` (373 unique requests; cached response set only)\n- SEC study request plan SHA-256: \`${SEC_PLAN_SHA}\`\n- Common hourly window: ${iso(firstHour)} through ${iso(lastHour + HOUR)} exclusive (${eligible.length} settled hourly candles).\n- Spot cache: ${spotCandles.length} unique hourly candles, ${iso(spotCandles[0]!.time)} through ${iso(spotCandles.at(-1)!.time + HOUR)} exclusive.\n- SEC cache: ${markCandles.length} hourly mark candles, ${iso(markCandles[0]!.time)} through ${iso(markCandles.at(-1)!.time + HOUR)} exclusive; funding parser returned ${input.funding.length} historical events, of which ${observedFunding.length} fall in the common window.\n- The approved spot plan extends beyond the available SEC hourly mark cache. Analysis ends at the SEC mark cache boundary; no extrapolation or new acquisition was performed.\n- Accounting version: \`${FUNDING_CARRY_ACCOUNTING_VERSION}\`; S1 signal version: \`${FUNDING_CARRY_SIGNAL_VERSION}\`.\n- Cash hurdle: 4.00% annualized. Spot per-side cost: 80 bps (max of the registered 40 bps floor and the lowest-tier public spot taker fee recorded at preregistration). Perpetual per-side cost uses directional-cost/v2.\n- Rebalance: trigger below 25% margin/notional; reduce both legs equally until 50%; liquidation flag below 10%. Excess margin is retained.\n\n## Results\n\n${strategyBlock("S0")}\n${strategyBlock("S1")}\n## Evidence and limitations\n\nThe paired response-hash inventory and aggregate coverage details are in [the evidence summary](funding-carry-paper-study-data-2026-12-17.json). Raw response bodies and raw hourly/funding series were not copied into this repository or included in the report. Funding observations below the preregistered 160-of-168 threshold cause S1 to retain its prior state; it begins flat until its first complete window. Results depend on the registered fixed-size unit position and deterministic cost/rounding rules.\n`;
const evidence = {
  contractVersion: "funding-carry-offline-study-evidence/v1",
  runDate: "2026-12-17",
  mode: "OFFLINE_CACHE_ONLY",
  networkRequestsMade: 0,
  rawSeriesCommitted: false,
  databaseWrites: 0,
  hashes: { registrationSha256: REGISTRATION_SHA, amendment1Sha256: AMENDMENT_SHA, spotRequestPlanSha256: SPOT_PLAN_SHA, secRequestPlanFileSha256: SEC_PLAN_SHA },
  caches: {
    spot: { planRequests: spotPlan.requests.length, validatedResponses: spotResponseHashes.length, uniqueResponseSha256: [...spotResponseHashes].sort(), candles: spotCandles.length, firstOpen: iso(spotCandles[0]!.time), endExclusive: iso(spotCandles.at(-1)!.time + HOUR) },
    sec: { plannedRequests: secRequests.length, validatedResponseFiles: secUrls.size, hourlyMarkRequests: markResponseHashes.length, validatedMarkResponseHashes: [...markResponseHashes].sort(), fundingRequests: 1, fundingResponseSha256: fundingHit.responseSha256, markCandles: markCandles.length, firstOpen: iso(markCandles[0]!.time), endExclusive: iso(markCandles.at(-1)!.time + HOUR), fundingEvents: input.funding.length },
  },
  analysis: { commonWindowStart: iso(firstHour), commonWindowEndExclusive: iso(lastHour + HOUR), hourlyCandles: eligible.length, fundingEventsInWindow: observedFunding.length, spotMarkTailGapHours: Math.floor((spotCandles.at(-1)!.time - lastHour) / HOUR), accountingVersion: FUNDING_CARRY_ACCOUNTING_VERSION, signalVersion: FUNDING_CARRY_SIGNAL_VERSION, S0: study.S0, S1: study.S1 },
};
writeFileSync(resolve(ROOT, "docs/evidence/funding-carry-paper-study-2026-12-17.md"), report, "utf8");
writeFileSync(resolve(ROOT, "docs/evidence/funding-carry-paper-study-data-2026-12-17.json"), `${JSON.stringify(evidence, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2)}\n`, "utf8");
process.stdout.write(JSON.stringify({ mode: "OFFLINE_CACHE_ONLY", networkRequestsMade: 0, commonWindowStart: iso(firstHour), commonWindowEndExclusive: iso(lastHour + HOUR), hourlyCandles: eligible.length, fundingEvents: input.funding.length, S0: { netPnlMinor: money(study.S0.netPnlMinor), annualisedReturnBps: money(study.S0.annualisedReturnBps), candidate: study.S0.carryCandidate }, S1: { netPnlMinor: money(study.S1.netPnlMinor), annualisedReturnBps: money(study.S1.annualisedReturnBps), candidate: study.S1.carryCandidate } }, null, 2) + "\n");
