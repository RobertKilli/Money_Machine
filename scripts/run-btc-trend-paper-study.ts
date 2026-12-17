import { createHash } from "node:crypto";
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { prepareBtcTrendStudyInput } from "../src/application/research/btc-trend-paper-study-input";
import { parseKrakenJsonText } from "../src/application/futures/kraken-json";
import { buildBtcTrendDailyBars, runBtcTrendPaperStudy } from "../src/domain/research/btc-trend-paper-study";
import { buildKrakenStudyRequests, parseKrakenCandleResponse } from "../src/domain/research/kraken-event-study-acquisition";
import { DIRECTIONAL_COST_PARAMS } from "../src/domain/futures/policies";

const ROOT = process.cwd();
const BASE_URL = "https://futures.kraken.com";
const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;
const STAT_SCALE = 1_000_000n;
const REGISTRATION_PATH = "docs/superpowers/specs/2026-12-17-btc-trend-study-design.md";
const AMENDMENT_1_PATH = "docs/superpowers/specs/2026-12-17-btc-trend-study-amendment-1.md";
const AMENDMENT_2_PATH = "docs/superpowers/specs/2026-12-17-btc-trend-study-amendment-2.md";
const SEC_PLAN_PATH = "docs/evidence/sec-8k-kraken-request-plan-2026-12-16.json";
const REGISTRATION_SHA = "1ad816f1f0720da713517569a50f85404e7076bd4fe92502e4fe4fae6d99e2dd";
const AMENDMENT_1_SHA = "62fcd28b218eb7bcbcb600bb79c211b3c9bf5d4c7f1d2c65472c89803b8be706";
const AMENDMENT_2_SHA = "7f2401e3076ae09e0f344fd40034dd6705fa6bab9d927b1548c5e22eb6e67e0d";
const SEC_PLAN_SHA = "aa9aa40ec8fc481369ba6902b54633a38848bcd88b49824b78bd7ea96bcd078c";
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const bytesAt = (path: string) => readFileSync(resolve(ROOT, path));
const assert: (condition: unknown, code: string) => asserts condition = (condition, code) => { if (!condition) throw new Error(code); };
const iso = (time: number) => new Date(time).toISOString();

interface SecPlan {
  readonly acquisitionWindow: { readonly from: string; readonly lastHourlyCandleOpen: string; readonly hourlyEndExclusive: string };
  readonly hardCapToUseForAnySeparatelyApprovedAcquisition: number;
  readonly markPlan: { readonly measurementTimes: readonly number[]; readonly hourlyCandleCount: number; readonly hourlyRequests: number; readonly minuteRequestCount: number };
  readonly fundingRequests: number;
  readonly plannedRequestCount: number;
  readonly requestPlanSha256: string;
}
interface CacheEnvelope { readonly url: string; readonly status: number; readonly body: string; readonly bodySha256: string; readonly fetchedAt: number }

function fileHash(path: string): string { return sha(bytesAt(path)); }
function secResponsePath(requestPath: string): string {
  return `.cache/sec-8k-kraken-event-study/responses/${sha(requestPath)}.json`;
}
function formatScaled(value: bigint, scale: bigint, decimals = 2): string {
  const negative = value < 0n;
  const magnitude = negative ? -value : value;
  const factor = 10n ** BigInt(decimals);
  const rounded = (magnitude * factor + scale / 2n) / scale;
  const whole = rounded / factor;
  const fraction = (rounded % factor).toString().padStart(decimals, "0");
  return `${negative ? "-" : ""}${whole}${decimals ? `.${fraction}` : ""}`;
}
function percentFromBpsMicro(value: bigint | null): string {
  return value === null ? "N/A" : `${formatScaled(value, STAT_SCALE * 100n)}%`;
}
function ratio(value: bigint | null): string {
  return value === null ? "N/A" : formatScaled(value, STAT_SCALE, 3);
}
function reportMetricRows(result: ReturnType<typeof runBtcTrendPaperStudy>): string {
  const strategies = [result.T1, result.T2, result.B];
  const headers = ["Measure", "T1", "T2", "B"];
  const rows: [string, string, string, string][] = [
    ["Net return on fixed capital", percentFromBpsMicro(result.T1.netReturnBpsMicro), percentFromBpsMicro(result.T2.netReturnBpsMicro), percentFromBpsMicro(result.B.netReturnBpsMicro)],
    ["Simple annualised return", percentFromBpsMicro(result.T1.annualisedReturnBpsMicro), percentFromBpsMicro(result.T2.annualisedReturnBpsMicro), percentFromBpsMicro(result.B.annualisedReturnBpsMicro)],
    ["Annualised daily volatility", percentFromBpsMicro(result.T1.annualisedVolatilityBpsMicro), percentFromBpsMicro(result.T2.annualisedVolatilityBpsMicro), percentFromBpsMicro(result.B.annualisedVolatilityBpsMicro)],
    ["Annualised return / volatility", ratio(result.T1.returnVolatilityRatioMicro), ratio(result.T2.returnVolatilityRatioMicro), ratio(result.B.returnVolatilityRatioMicro)],
    ["Maximum drawdown", percentFromBpsMicro(result.T1.maxDrawdownBpsMicro), percentFromBpsMicro(result.T2.maxDrawdownBpsMicro), percentFromBpsMicro(result.B.maxDrawdownBpsMicro)],
    ["Worst rolling 24-hour adverse mark P&L", percentFromBpsMicro(result.T1.worst24hAdverseBpsMicro), percentFromBpsMicro(result.T2.worst24hAdverseBpsMicro), percentFromBpsMicro(result.B.worst24hAdverseBpsMicro)],
    ["Position changes (including entry and final close)", String(result.T1.positionChanges), String(result.T2.positionChanges), String(result.B.positionChanges)],
    ["Total directional-cost/v2 costs", percentFromBpsMicro(result.T1.totalCostsBpsMicro), percentFromBpsMicro(result.T2.totalCostsBpsMicro), percentFromBpsMicro(result.B.totalCostsBpsMicro)],
    ["Observed funding paid", percentFromBpsMicro(result.T1.observedFundingPaidBpsMicro), percentFromBpsMicro(result.T2.observedFundingPaidBpsMicro), percentFromBpsMicro(result.B.observedFundingPaidBpsMicro)],
    ["Observed funding received", percentFromBpsMicro(result.T1.observedFundingReceivedBpsMicro), percentFromBpsMicro(result.T2.observedFundingReceivedBpsMicro), percentFromBpsMicro(result.B.observedFundingReceivedBpsMicro)],
    ["Fallback funding paid", percentFromBpsMicro(result.T1.fallbackFundingPaidBpsMicro), percentFromBpsMicro(result.T2.fallbackFundingPaidBpsMicro), percentFromBpsMicro(result.B.fallbackFundingPaidBpsMicro)],
    ["Fallback funding received", percentFromBpsMicro(result.T1.fallbackFundingReceivedBpsMicro), percentFromBpsMicro(result.T2.fallbackFundingReceivedBpsMicro), percentFromBpsMicro(result.B.fallbackFundingReceivedBpsMicro)],
    ["Fallback hourly funding slots", String(result.T1.fallbackFundingSlots), String(result.T2.fallbackFundingSlots), String(result.B.fallbackFundingSlots)],
    ["Maximum effective exposure (information only)", percentFromBpsMicro(result.T1.maximumEffectiveExposurePercentMicro * 100n), percentFromBpsMicro(result.T2.maximumEffectiveExposurePercentMicro * 100n), percentFromBpsMicro(result.B.maximumEffectiveExposurePercentMicro * 100n)],
    ["Mean effective exposure (information only)", percentFromBpsMicro(result.T1.meanEffectiveExposurePercentMicro * 100n), percentFromBpsMicro(result.T2.meanEffectiveExposurePercentMicro * 100n), percentFromBpsMicro(result.B.meanEffectiveExposurePercentMicro * 100n)],
    ["Full daily volatility samples", String(result.T1.dailyVolatilitySamples), String(result.T2.dailyVolatilitySamples), String(result.B.dailyVolatilitySamples)],
    ["Trend candidate", result.T1.carryCandidate ? "YES" : "NO", result.T2.carryCandidate ? "YES" : "NO", result.B.carryCandidate ? "YES" : "NO"],
  ];
  const yearRows = ["2024", "2025", "2026"].map((year) => [
    `${year} net return`,
    ...strategies.map((item) => percentFromBpsMicro(item.yearNetReturnBpsMicro[year] ?? 0n)),
  ] as [string, string, string, string]);
  return [
    `| ${headers.join(" | ")} |`,
    "| --- | ---: | ---: | ---: |",
    ...[...rows, ...yearRows].map((row) => `| ${row.join(" | ")} |`),
  ].join("\n");
}

for (const [path, expected] of [
  [REGISTRATION_PATH, REGISTRATION_SHA],
  [AMENDMENT_1_PATH, AMENDMENT_1_SHA],
  [AMENDMENT_2_PATH, AMENDMENT_2_SHA],
  [SEC_PLAN_PATH, SEC_PLAN_SHA],
] as const) assert(fileHash(path) === expected, `PINNED_SHA256_MISMATCH:${path}`);

const approval = JSON.parse(bytesAt("config/intelligence/kraken-sec-8k-event-study-acquisition-approval.json").toString("utf8")) as Record<string, unknown>;
assert(approval.status === "APPROVED_PHASE_B" && approval.approvedPlanFileSha256 === SEC_PLAN_SHA &&
  approval.cacheDirectory === ".cache/sec-8k-kraken-event-study", "SEC_CACHE_APPROVAL_INVALID");
const secPlan = JSON.parse(bytesAt(SEC_PLAN_PATH).toString("utf8")) as SecPlan;
assert(secPlan.plannedRequestCount === 3890 && secPlan.hardCapToUseForAnySeparatelyApprovedAcquisition === 3890 &&
  secPlan.fundingRequests === 1, "SEC_PLAN_SCOPE_INVALID");
const requests = buildKrakenStudyRequests(secPlan);
assert(requests.length === 3890, "SEC_REQUEST_COUNT_INVALID");
const cacheDirectory = resolve(ROOT, ".cache/sec-8k-kraken-event-study/responses");
const cacheNames = readdirSync(cacheDirectory).filter((name) => name.endsWith(".json"));
assert(cacheNames.length === 3890, "SEC_CACHE_RESPONSE_COUNT_INVALID");
const expectedUrls = new Set(requests.map((request) => `${BASE_URL}${request.url}`));
for (const name of cacheNames) {
  const envelope = JSON.parse(readFileSync(resolve(cacheDirectory, name), "utf8")) as CacheEnvelope;
  assert(expectedUrls.has(envelope.url), `CACHE_URL_OUTSIDE_SEC_PLAN:${name}`);
}

const markResponses: unknown[] = [];
const markEnvelopeHashes: string[] = [];
let fetchedAt = 0;
let hourlyMarkRequests = 0;
for (const request of requests) {
  if (request.kind !== "HOURLY_MARKS") continue;
  const path = secResponsePath(request.url);
  const fileBytes = bytesAt(path);
  const envelope = JSON.parse(fileBytes.toString("utf8")) as CacheEnvelope;
  assert(envelope.url === `${BASE_URL}${request.url}` && envelope.status === 200 && sha(envelope.body) === envelope.bodySha256,
    `MARK_CACHE_ENVELOPE_INVALID:${request.url}`);
  const body = parseKrakenJsonText(envelope.body);
  parseKrakenCandleResponse(body, request);
  markResponses.push(body);
  markEnvelopeHashes.push(sha(fileBytes));
  fetchedAt = Math.max(fetchedAt, envelope.fetchedAt);
  hourlyMarkRequests += 1;
}
const fundingRequest = requests.find((request) => request.kind === "FUNDING");
assert(fundingRequest?.kind === "FUNDING", "FUNDING_REQUEST_MISSING");
const fundingPath = secResponsePath(fundingRequest.url);
const fundingBytes = bytesAt(fundingPath);
const fundingEnvelope = JSON.parse(fundingBytes.toString("utf8")) as CacheEnvelope;
assert(fundingEnvelope.url === `${BASE_URL}${fundingRequest.url}` && fundingEnvelope.status === 200 &&
  sha(fundingEnvelope.body) === fundingEnvelope.bodySha256, "FUNDING_CACHE_ENVELOPE_INVALID");
fetchedAt = Math.max(fetchedAt, fundingEnvelope.fetchedAt);
const studyInput = prepareBtcTrendStudyInput({
  markResponses,
  fundingResponse: parseKrakenJsonText(fundingEnvelope.body),
  fetchedAt,
});
const hours = studyInput.hours;
assert(hours.length === secPlan.markPlan.hourlyCandleCount && hourlyMarkRequests === secPlan.markPlan.hourlyRequests,
  "HOURLY_MARK_COVERAGE_COUNT_MISMATCH");
for (let index = 1; index < hours.length; index += 1) {
  assert(hours[index]!.openTime === hours[index - 1]!.closeTime, `HOURLY_MARK_GAP:${hours[index]!.openTime}`);
}
assert(hours[0]!.openTime === Date.parse(secPlan.acquisitionWindow.from) &&
  hours.at(-1)!.openTime === Date.parse(secPlan.acquisitionWindow.lastHourlyCandleOpen) &&
  hours.at(-1)!.closeTime === Date.parse(secPlan.acquisitionWindow.hourlyEndExclusive), "MARK_WINDOW_MISMATCH");
const dailyBars = buildBtcTrendDailyBars(hours);
const result = runBtcTrendPaperStudy(studyInput);
assert(result.endTime === hours.at(-1)!.closeTime, "STUDY_END_NOT_LAST_CACHED_MARK");
assert(result.T1.dailyVolatilitySamples === Math.floor((new Date(hours.at(-1)!.openTime).setUTCHours(0, 0, 0, 0) - new Date(hours.find((hour) => hour.openTime === result.startSignalTime)!.openTime).setUTCHours(0, 0, 0, 0)) / DAY_MS) - 1, "FULL_UTC_DAILY_VOLATILITY_SAMPLE_COUNT_MISMATCH");

const singleRows = [
  ["T1-20", result.singleLookbacks["20"]],
  ["T1-60", result.singleLookbacks["60"]],
  ["T1-120", result.singleLookbacks["120"]],
].map(([name, item]) => `| ${name} | ${percentFromBpsMicro((item as typeof result.T1).netReturnBpsMicro)} | ${percentFromBpsMicro((item as typeof result.T1).annualisedReturnBpsMicro)} | ${String((item as typeof result.T1).positionChanges)} |`).join("\n");
const report = `# BTC trend-following paper study — offline results

**Status:** completed from the approved SEC 8-K cached Kraken responses; offline only.  
**No new acquisition:** zero network requests. PAPER_ONLY remains on.

## Preregistration and coverage

- Approved preregistration SHA-256: \`${REGISTRATION_SHA}\`
- Amendment 1 SHA-256: \`${AMENDMENT_1_SHA}\`
- Amendment 2 SHA-256: \`${AMENDMENT_2_SHA}\`
- Reused SEC request plan file SHA-256: \`${SEC_PLAN_SHA}\`
- Cached coverage: ${hours.length.toLocaleString("en-US")} hourly marks from ${iso(hours[0]!.openTime)} to ${iso(result.endTime)} exclusive; ${dailyBars.length.toLocaleString("en-US")} complete UTC daily bars; no hourly mark gaps.
- Historical funding parser output: ${studyInput.funding.length.toLocaleString("en-US")} events; missing hourly slots use the existing directional-cost/v2 fallback (13 ppm per hour) and are counted separately.
- Effective position unit: one fixed BTC, with fixed initial capital equal to its USD mark notional at the first T1 fill. No price-driven rebalancing occurs while the target is unchanged. The same quantity is used by B.
- The partial opening and terminal UTC days are excluded from daily volatility. Their P&L remains in total and calendar-year returns and hourly drawdown.
- Daily close: the 23:00 UTC candle close, available at 00:00. Signals use only that available daily close and exact calendar-day anchors. Changes fill at the close of the 00:00–01:00 UTC candle.
- Costs: ${DIRECTIONAL_COST_PARAMS.takerFeeBpsPerSide + DIRECTIONAL_COST_PARAMS.halfSpreadBpsPerSide + DIRECTIONAL_COST_PARAMS.slippageBpsPerSide} bps per side from directional-cost/v2, charged on the absolute position-size change, including the final close.
- Annual return uses fixed-capital simple annualisation over exact elapsed hours on a 365-day year. Annual volatility is sample SD of full UTC daily returns times √365. Return/vol is their quotient.
- Exposure information summaries are sampled hourly using the position held during each hourly interval at that interval's closing mark; mean exposure is the arithmetic mean over study-hour intervals.

## Registered results

| Measure | T1 | T2 | B |
| --- | ---: | ---: | ---: |
${reportMetricRows(result).split("\n").slice(2).join("\n")}

## Single-lookback robustness runs (information only)

| T1 single lookback | Net return | Annualised return | Position changes |
| --- | ---: | ---: | ---: |
${singleRows}

## Decision rule

- T1 candidate: **${result.T1.carryCandidate ? "YES" : "NO"}**.
- T2 candidate: **${result.T2.carryCandidate ? "YES" : "NO"}**.
- Each candidate requires annualised return above 4%, a higher annual return/volatility ratio than B, lower maximum drawdown than B, positive net returns in at least two of 2024/2025/2026, and at least two positive T1 single-lookback net returns.

## Limitations

The preregistered caveats remain: one asset, less than three years after warm-up, Kraken mark prices as fill proxies, and fallback funding before observed history or in missing slots. No forward shadow phase was started. These results are a research replay, not real or paper-trading performance, a forecast, or investment advice.

Raw hourly marks and funding series were not copied to the repository. The evidence summary contains only aggregate metrics, coverage counts, and SHA-256 digests of the cached response envelopes used.
`;
const evidence = {
  contractVersion: "btc-trend-study-offline-evidence/v1",
  runDate: "2026-12-17",
  mode: "OFFLINE_CACHE_ONLY",
  networkRequestsMade: 0,
  rawSeriesCommitted: false,
  databaseWrites: 0,
  hashes: {
    registrationSha256: REGISTRATION_SHA,
    amendment1Sha256: AMENDMENT_1_SHA,
    amendment2Sha256: AMENDMENT_2_SHA,
    reusedSecRequestPlanFileSha256: SEC_PLAN_SHA,
  },
  cache: {
    plannedSecRequests: requests.length,
    cachedResponseFiles: cacheNames.length,
    validatedHourlyMarkResponses: hourlyMarkRequests,
    hourlyMarkEnvelopeSha256: [...markEnvelopeHashes].sort(),
    validatedFundingResponses: 1,
    fundingEnvelopeSha256: sha(fundingBytes),
    hourlyMarks: hours.length,
    completeDailyBars: dailyBars.length,
    hourlyMarkGapCount: 0,
    fundingEventsParsed: studyInput.funding.length,
    firstFundingTime: studyInput.funding.length ? iso(studyInput.funding[0]!.fundingTime) : null,
    lastFundingTime: studyInput.funding.length ? iso(studyInput.funding.at(-1)!.fundingTime) : null,
  },
  studyWindow: {
    startSignalTime: iso(result.startSignalTime),
    firstFillTime: iso(result.firstFillTime),
    firstFillPriceAtoms: result.firstFillPriceAtoms.toString(),
    endExclusive: iso(result.endTime),
    initialCapitalMinor: result.initialCapitalMinor.toString(),
    dailyVolatilitySamples: result.T1.dailyVolatilitySamples,
  },
  results: result,
};
writeFileSync(resolve(ROOT, "docs/evidence/btc-trend-paper-study-2026-12-17.md"), report, "utf8");
writeFileSync(resolve(ROOT, "docs/evidence/btc-trend-paper-study-data-2026-12-17.json"), `${JSON.stringify(evidence, (_key, value) => typeof value === "bigint" ? value.toString() : value, 2)}\n`, "utf8");
process.stdout.write(JSON.stringify({
  mode: "OFFLINE_CACHE_ONLY",
  networkRequestsMade: 0,
  hourlyMarks: hours.length,
  dailyBars: dailyBars.length,
  startSignalTime: iso(result.startSignalTime),
  firstFillTime: iso(result.firstFillTime),
  endTime: iso(result.endTime),
  T1AnnualReturnBpsMicro: result.T1.annualisedReturnBpsMicro.toString(),
  T2AnnualReturnBpsMicro: result.T2.annualisedReturnBpsMicro.toString(),
  benchmarkAnnualReturnBpsMicro: result.B.annualisedReturnBpsMicro.toString(),
  T1Candidate: result.T1.carryCandidate,
  T2Candidate: result.T2.carryCandidate,
}, null, 2) + "\n");
