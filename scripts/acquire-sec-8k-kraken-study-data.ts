import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseKrakenJsonText } from "../src/application/futures/kraken-json";
import { parseKrakenFundingRates } from "../src/application/futures/kraken-perp-parser";
import { createAcquisitionProgress, migrateLegacyAcquisitionProgress, recordInitialAttempt, recordRetryAttempt, runWithSingleRetry, KrakenHttpStatusError, type AcquisitionProgressV2, type LegacyAcquisitionProgress } from "../src/domain/research/kraken-acquisition-retry-state";
import { isSec8kConfoundedLabel, parseSec8kBtcLabels } from "../src/domain/research/sec-8k-btc-labels";
import { runSec8kEventStudy, type AvailableFunding, type BaselineSamplePlan, type StudyEvent, type StudyMark } from "../src/domain/research/event-study";
import { buildKrakenStudyRequests, krakenCloseToPriceAtoms, parseKrakenCandleResponse, type KrakenStudyRequest } from "../src/domain/research/kraken-event-study-acquisition";
import { formatNetReturnComparison } from "../src/domain/research/sec-8k-event-study-report";

const root = process.cwd();
const planPath = resolve(root, "docs/evidence/sec-8k-kraken-request-plan-2026-12-16.json");
const registrationPath = resolve(root, "docs/superpowers/specs/2026-12-16-sec-8k-btc-event-study-design.md");
const approvalPath = resolve(root, "config/intelligence/kraken-sec-8k-event-study-acquisition-approval.json");
const metadataPath = resolve(root, "docs/evidence/sec-8k-btc-filings-2026-12-16.json");
const labelsPath = resolve(root, "config/intelligence/sec-8k-btc-labels.json");
type JsonRecord = Record<string, unknown>;
interface ApprovedPlan {
  readonly requestPlanSha256: string;
  readonly planAsOf: string;
  readonly registrationHash: string;
  readonly plannedRequestCount: number;
  readonly noDatabaseWrites: boolean;
  readonly noPriceDataFetched: boolean;
  readonly acquisitionWindow: { readonly from: string; readonly lastHourlyCandleOpen: string; readonly hourlyEndExclusive: string };
  readonly labelCounts: { readonly primaryPurchaseEvents: number; readonly sensitivityEventsFrom2025_12_10WithObservedFundingAndNotConfounded: number };
  readonly baseline: { readonly seed: string; readonly primarySamples: PlanSample[]; readonly sensitivitySamples: PlanSample[] };
}
interface PlanSample {
  readonly eventAccession: string;
  readonly sampleIndex: number;
  readonly matchedEventTime: string;
  readonly entryTime: string;
  readonly reusedCandidate: boolean;
}
const mode = process.argv.slice(2);
if (mode.length !== 1 || !["--cache-only", "--report-from-cache", "--run-approved-acquisition"].includes(mode[0]!)) throw new Error("USAGE: npm run sec:8k:kraken:acquire -- --cache-only | --report-from-cache | --run-approved-acquisition");
const cacheOnly = mode[0] === "--cache-only";
const reportFromCache = mode[0] === "--report-from-cache";
const planBytes = readFileSync(planPath);
const approval = JSON.parse(readFileSync(approvalPath, "utf8")) as Record<string, unknown>;
const actualPlanFileHash = createHash("sha256").update(planBytes).digest("hex");
const actualRegistrationHash = createHash("sha256").update(readFileSync(registrationPath)).digest("hex");
if (approval.status !== "APPROVED_PHASE_B" || approval.approvalId !== "kraken-sec-8k-event-study-phase-b-2026-12-16" ||
    approval.approvedRequestPlanSha256 !== "ec610d892d0219864aa792c91969e9113d9d5a6f46ba53408e1391ba45953b6b" ||
    approval.approvedPlanFileSha256 !== "aa9aa40ec8fc481369ba6902b54633a38848bcd88b49824b78bd7ea96bcd078c" ||
    approval.hardRequestCap !== 3890 || approval.retryAllowance !== 100 || approval.totalAttemptCap !== 3990 || approval.minimumIntervalMs !== 1000 ||
    !["PENDING_OWNER_APPROVAL", "OWNER_APPROVED"].includes(String(approval.retryAllowanceApprovalStatus)) || actualPlanFileHash !== approval.approvedPlanFileSha256) throw new Error("APPROVED_PLAN_HASH_OR_SCOPE_MISMATCH_STOP_AND_REQUEST_NEW_OWNER_APPROVAL");
if (!cacheOnly && !reportFromCache && (approval.retryAllowanceApprovalStatus !== "OWNER_APPROVED" || typeof approval.retryAllowanceApprovedAt !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(approval.retryAllowanceApprovedAt) || !Number.isFinite(Date.parse(`${approval.retryAllowanceApprovedAt}T00:00:00.000Z`)))) throw new Error("RETRY_ALLOWANCE_REQUIRES_EXPLICIT_OWNER_APPROVAL; set retryAllowanceApprovalStatus=OWNER_APPROVED and retryAllowanceApprovedAt=YYYY-MM-DD");
const plan = JSON.parse(planBytes.toString("utf8")) as ApprovedPlan & { readonly hardCapToUseForAnySeparatelyApprovedAcquisition: number; readonly fundingRequests: number; readonly markPlan: { readonly measurementTimes: number[]; readonly hourlyCandleCount: number; readonly hourlyRequests: number; readonly minuteRequestCount: number } };
if (plan.requestPlanSha256 !== approval.approvedRequestPlanSha256 || plan.plannedRequestCount !== approval.hardRequestCap || plan.noDatabaseWrites !== true || plan.noPriceDataFetched !== true || plan.registrationHash !== actualRegistrationHash) throw new Error("PLAN_EMBEDDED_APPROVAL_OR_REGISTRATION_MISMATCH_STOP_AND_REVIEW");
const requests = buildKrakenStudyRequests(plan as Parameters<typeof buildKrakenStudyRequests>[0]);
if (requests.length !== 3890 || new Set(requests.map(request => request.url)).size !== requests.length) throw new Error("APPROVED_UNIQUE_REQUEST_SET_MISMATCH");
const cacheRoot = resolve(root, String(approval.cacheDirectory));
const responseDir = resolve(cacheRoot, "responses");
const attemptDir = resolve(cacheRoot, "attempts");
const progressPath = resolve(root, String(approval.progressFile));
const summaryPath = resolve(root, String(approval.summaryOutput));
const reportPath = resolve(root, String(approval.reportOutput));
const baseUrl = "https://futures.kraken.com";
const sha = (text: string | Uint8Array) => createHash("sha256").update(text).digest("hex");
const cachePath = (url: string) => resolve(responseDir, `${sha(url)}.json`);
const rawProgress = existsSync(progressPath) ? JSON.parse(readFileSync(progressPath, "utf8")) as JsonRecord : null;
let progress = createAcquisitionProgress(requests.length, Number(approval.retryAllowance), actualPlanFileHash, String(plan.requestPlanSha256));
function saveProgress(): void {
  mkdirSync(dirname(progressPath), { recursive: true });
  const temp = `${progressPath}.tmp`;
  writeFileSync(temp, JSON.stringify(progress, null, 2) + "\n", "utf8");
  renameSync(temp, progressPath);
}
function validateCached(request: KrakenStudyRequest): { envelope: JsonRecord; hash: string } | null {
  const path = cachePath(request.url);
  if (!existsSync(path)) return null;
  const bytes = readFileSync(path);
  const envelope = JSON.parse(bytes.toString("utf8")) as JsonRecord;
  if (envelope.url !== `${baseUrl}${request.url}` || envelope.status !== 200 || typeof envelope.body !== "string" || typeof envelope.bodySha256 !== "string" || sha(envelope.body) !== envelope.bodySha256) throw new Error(`CACHE_ENVELOPE_INVALID:${request.url}`);
  if (request.kind === "FUNDING") {
    const parsed = parseKrakenFundingRates(parseKrakenJsonText(envelope.body as string), { instrumentId: "BTC-USD-PERP", fetchedAt: Number(envelope.fetchedAt), includeHistorical: true });
    if (parsed.status !== "OK") throw new Error(`CACHE_FUNDING_INVALID:${parsed.reason}`);
  }
  else parseKrakenCandleResponse(parseKrakenJsonText(envelope.body as string), request);
  return { envelope, hash: sha(bytes) };
}
const plannedUrls = new Set(requests.map(request => `${baseUrl}${request.url}`));
if (existsSync(responseDir)) for (const name of readdirSync(responseDir)) {
  if (!name.endsWith(".json")) throw new Error(`UNEXPECTED_CACHE_FILE:${name}`);
  const envelope = JSON.parse(readFileSync(resolve(responseDir, name), "utf8")) as { url?: string };
  if (!envelope.url || !plannedUrls.has(envelope.url)) throw new Error(`CACHE_URL_NOT_IN_APPROVED_PLAN:${name}`);
}
const cached = new Map<string, { envelope: JsonRecord; hash: string }>();
for (const request of requests) {
  const hit = validateCached(request);
  if (hit) cached.set(request.url, hit);
}
const plannedUrlsInOrder = requests.map(request => `${baseUrl}${request.url}`);
const cachedUrlsInOrder = new Set(requests.filter(request => cached.has(request.url)).map(request => `${baseUrl}${request.url}`));
if (rawProgress === null) {
  progress = createAcquisitionProgress(requests.length, Number(approval.retryAllowance), actualPlanFileHash, String(plan.requestPlanSha256));
  saveProgress();
} else if (rawProgress.contractVersion === "kraken-sec-8k-acquisition-progress/v2") {
  progress = rawProgress as unknown as AcquisitionProgressV2;
  if (progress.plannedUniqueRequestCount !== requests.length || progress.retryAllowance !== approval.retryAllowance || progress.planFileSha256 !== actualPlanFileHash ||
      progress.requestPlanSha256 !== plan.requestPlanSha256 || progress.initialUniqueRequestsStarted < 0 || progress.initialUniqueRequestsStarted > requests.length ||
      progress.retryAttemptsUsed < 0 || progress.retryAttemptsUsed > Number(approval.retryAllowance) ||
      progress.totalNetworkAttempts !== progress.initialUniqueRequestsStarted + progress.retryAttemptsUsed || progress.totalNetworkAttempts > Number(approval.totalAttemptCap) ||
      progress.successfulUniqueResponses > cached.size) throw new Error("PROGRESS_V2_SCOPE_OR_ACCOUNTING_INVALID");
  const prefix = plannedUrlsInOrder.slice(0, progress.initialUniqueRequestsStarted);
  const expectedCached = prefix.filter(url => cachedUrlsInOrder.has(url));
  const missingStarted = prefix.filter(url => !cachedUrlsInOrder.has(url));
  if (expectedCached.length !== cached.size || [...cachedUrlsInOrder].some((url, index) => url !== expectedCached[index]) || missingStarted.length > 1 ||
      (progress.pendingRetryUrl && progress.pendingRetryUrl !== missingStarted[0] && !cachedUrlsInOrder.has(progress.pendingRetryUrl))) throw new Error("PROGRESS_V2_CACHE_RECONCILIATION_FAILED");
  if (progress.pendingRetryUrl && cachedUrlsInOrder.has(progress.pendingRetryUrl)) progress = Object.freeze({ ...progress, successfulUniqueResponses: cached.size, pendingRetryUrl: missingStarted[0] ?? null, lastStopReason: null });
  else if (!progress.pendingRetryUrl && missingStarted.length === 1) progress = Object.freeze({ ...progress, successfulUniqueResponses: cached.size, failedAttemptCount: progress.failedAttemptCount + 1, pendingRetryUrl: missingStarted[0]!, lastStopReason: "RECOVERED_INCOMPLETE_PREVIOUS_ATTEMPT" });
  else if (progress.successfulUniqueResponses !== cached.size) progress = Object.freeze({ ...progress, successfulUniqueResponses: cached.size });
  saveProgress();
} else {
  const legacy = rawProgress as unknown as LegacyAcquisitionProgress;
  progress = migrateLegacyAcquisitionProgress(legacy, plannedUrlsInOrder, cachedUrlsInOrder, Number(approval.retryAllowance), "NETWORK_READ_ERROR_ECONNRESET", actualPlanFileHash, String(plan.requestPlanSha256));
  saveProgress();
}
if (cacheOnly) {
  const missing = requests.filter(request => !cached.has(request.url));
  process.stdout.write(JSON.stringify({ mode: "CACHE_ONLY", plannedUniqueRequests: requests.length, cachedValidResponses: cached.size, missingRequests: missing.length, priorTotalNetworkAttempts: progress.totalNetworkAttempts, failedAttempts: progress.failedAttemptCount, retryAllowance: progress.retryAllowance, retriesUsed: progress.retryAttemptsUsed, totalAttemptCap: Number(approval.totalAttemptCap), pendingRetry: progress.pendingRetryUrl !== null, pendingRetryUrlSha256: progress.pendingRetryUrl ? sha(progress.pendingRetryUrl) : null, networkRequestsMade: 0, complete: missing.length === 0 }, null, 2) + "\n");
  process.exitCode = 0;
} else if (reportFromCache) {
  if (cached.size !== requests.length) throw new Error(`REPORT_CACHE_INCOMPLETE:${cached.size}/${requests.length}`);
  const verdict = writeOutputs(requests, cached, plan, labelsPath, metadataPath, summaryPath, reportPath, plan.registrationHash);
  process.stdout.write(JSON.stringify({ mode: "REPORT_FROM_CACHE", plannedUniqueRequests: requests.length, cachedValidResponses: cached.size, networkRequestsMade: 0, registeredVerdict: verdict }, null, 2) + "\n");
} else {
  if (progress.retryAfter !== null && Date.now() < progress.retryAfter) throw new Error(`COOLDOWN_ACTIVE_UNTIL:${new Date(progress.retryAfter).toISOString()}`);
  const minimumIntervalMs = Number(approval.minimumIntervalMs);
  async function waitUntilAllowed(): Promise<void> {
    const delay = progress.lastRequestStartedAt === null ? 0 : Math.max(0, minimumIntervalMs - (Date.now() - progress.lastRequestStartedAt));
    if (delay) await new Promise(resolveDelay => setTimeout(resolveDelay, delay));
  }
  let stopped = false;
  for (const [requestIndex, request] of requests.entries()) {
    if (cached.has(request.url)) continue;
    const fullUrl = `${baseUrl}${request.url}`;
    const previouslyStarted = requestIndex < progress.initialUniqueRequestsStarted;
    if (previouslyStarted && progress.pendingRetryUrl !== fullUrl) throw new Error("PROGRESS_PENDING_RETRY_URL_MISMATCH");
    if (!previouslyStarted && requestIndex !== progress.initialUniqueRequestsStarted) throw new Error("PROGRESS_INITIAL_REQUEST_SEQUENCE_GAP");
    if (progress.totalNetworkAttempts >= Number(approval.totalAttemptCap) || (previouslyStarted && progress.retryAttemptsUsed >= progress.retryAllowance)) {
      process.stderr.write(`Kraken acquisition paused before request ${requestIndex + 1}: retry allowance or total attempt cap is exhausted. Progress remains resumable.\n`);
      process.exitCode = 1;
      stopped = true;
      break;
    }
    const result = await runWithSingleRetry(async (attempt) => {
      await waitUntilAllowed();
      progress = attempt === 1 && !previouslyStarted ? recordInitialAttempt(progress) : recordRetryAttempt(progress);
      progress = Object.freeze({ ...progress, lastRequestStartedAt: Date.now(), pendingRetryUrl: fullUrl });
      saveProgress();
      let response: Response;
      let bytes: Uint8Array;
      try {
        response = await fetch(fullUrl, { method: "GET", headers: { "User-Agent": String(approval.userAgent), "Accept": "application/json" }, redirect: "error", signal: AbortSignal.timeout(30_000) });
        bytes = new Uint8Array(await response.arrayBuffer());
      } catch (error) {
        throw error;
      }
      if (bytes.byteLength > Number(approval.maxResponseBytes)) throw new Error("RESPONSE_SIZE_LIMIT");
      const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      if (!response.ok) {
        mkdirSync(attemptDir, { recursive: true });
        writeFileSync(resolve(attemptDir, `${String(progress.totalNetworkAttempts).padStart(5, "0")}-${sha(request.url).slice(0, 16)}.json`), JSON.stringify({ url: fullUrl, status: response.status, attempt, fetchedAt: Date.now(), body }), "utf8");
        throw new KrakenHttpStatusError(response.status);
      }
      return { status: response.status, contentType: response.headers.get("content-type"), fetchedAt: Date.now(), body };
    }, {
      backoffMs: Number((approval.retryBackoffMs as number[])[0]),
      retryableStatusCodes: approval.retryableStatusCodes as number[],
      canRetry: () => progress.retryAttemptsUsed < progress.retryAllowance && progress.totalNetworkAttempts < Number(approval.totalAttemptCap),
      sleep: milliseconds => new Promise(resolveDelay => setTimeout(resolveDelay, milliseconds)),
      onFailure: (failure, attempt) => {
        progress = Object.freeze({ ...progress, failedAttemptCount: progress.failedAttemptCount + 1, pendingRetryUrl: fullUrl, lastStopReason: `${failure.kind}:${failure.message}`, ...(failure.statusCode ? { retryAfter: Date.now() + Number(approval.repeatedFailureCooldownMs) } : {}) });
        mkdirSync(attemptDir, { recursive: true });
        writeFileSync(resolve(attemptDir, `${String(progress.totalNetworkAttempts).padStart(5, "0")}-${sha(request.url).slice(0, 16)}-failure.json`), JSON.stringify({ url: fullUrl, attempt, kind: failure.kind, statusCode: failure.statusCode ?? null, message: failure.message, recordedAt: Date.now() }), "utf8");
        saveProgress();
      },
    });
    if (result.status !== "SUCCEEDED") {
      process.stderr.write(`Kraken acquisition paused cleanly after ${result.attempts} attempt(s): ${result.failure.kind} ${result.failure.message}. The response cache and progress are resumable; no uncaught fetch error escaped.\n`);
      process.exitCode = 1;
      stopped = true;
      break;
    }
    const { status, contentType, fetchedAt, body } = result.value;
    const envelope = { url: fullUrl, status, contentType, fetchedAt, bodySha256: sha(body), body };
    mkdirSync(responseDir, { recursive: true });
    writeFileSync(cachePath(request.url), JSON.stringify(envelope), "utf8");
    validateCached(request);
    cached.set(request.url, { envelope, hash: sha(readFileSync(cachePath(request.url))) });
    progress = Object.freeze({ ...progress, successfulUniqueResponses: cached.size, pendingRetryUrl: null, retryAfter: null, lastStopReason: null });
    saveProgress();
  }
  if (!stopped && cached.size === requests.length) writeOutputs(requests, cached, plan, labelsPath, metadataPath, summaryPath, reportPath, plan.registrationHash);
  else if (!stopped) throw new Error("ACQUISITION_INCOMPLETE");
}

function writeOutputs(requests: readonly KrakenStudyRequest[], cache: Map<string, { envelope: JsonRecord; hash: string }>, approvedPlan: ApprovedPlan, labelsFile: string, metadataFile: string, outputSummary: string, outputReport: string, registrationHash: string): string {
  const labels = parseSec8kBtcLabels(JSON.parse(readFileSync(labelsFile, "utf8")));
  if (!labels) throw new Error("APPROVED_LABELS_INVALID");
  const metadata = JSON.parse(readFileSync(metadataFile, "utf8")) as { filings: Array<{ accession: string; issuer: string; cik: string; form: "8-K" | "8-K/A"; acceptanceDateTime: string | null }> };
  const filingByAccession = new Map(metadata.filings.map(row => [row.accession, row]));
  const purchaseLabels = labels.labels.filter(label => label.label === "BTC_PURCHASE");
  const events: StudyEvent[] = purchaseLabels.flatMap(label => {
    const filing = filingByAccession.get(label.accession);
    if (!filing?.acceptanceDateTime) return [];
    if (filing.issuer !== label.issuer || filing.cik !== label.cik) throw new Error(`LABEL_FILING_IDENTITY_MISMATCH:${label.accession}`);
    return [{ accession: label.accession, issuer: label.issuer, eventTime: Date.parse(filing.acceptanceDateTime), form: filing.form, label: "BTC_PURCHASE" as const, reviewerNote: label.note }];
  }).sort((a, b) => a.eventTime - b.eventTime || a.accession.localeCompare(b.accession));
  const minimumSensitivityTime = Date.parse("2025-12-10T00:00:00.000Z");
  const sensitivityEvents = events.filter(event => event.eventTime >= minimumSensitivityTime && !isSec8kConfoundedLabel(purchaseLabels.find(label => label.accession === event.accession)!));
  const primaryIds = new Set(events.map(event => event.accession));
  const primarySamples = approvedPlan.baseline.primarySamples;
  const sensitivitySamples = approvedPlan.baseline.sensitivitySamples;
  const toSamples = (rows: readonly PlanSample[], selected: readonly StudyEvent[]): BaselineSamplePlan[] => {
    const ids = new Set(selected.map(event => event.accession));
    return rows.filter(row => ids.has(row.eventAccession)).map(row => ({ eventAccession: row.eventAccession, sampleIndex: row.sampleIndex, matchedEventTime: Date.parse(row.matchedEventTime), entryTime: Date.parse(row.entryTime), reusedCandidate: row.reusedCandidate }));
  };
  if (events.some(event => !primaryIds.has(event.accession)) || events.length !== approvedPlan.labelCounts.primaryPurchaseEvents || sensitivityEvents.length !== approvedPlan.labelCounts.sensitivityEventsFrom2025_12_10WithObservedFundingAndNotConfounded) throw new Error("APPROVED_PLAN_EVENT_SET_MISMATCH");
  const marksByTime = new Map<number, StudyMark>();
  const hourlyRequests = requests.filter((request): request is Extract<KrakenStudyRequest, { kind: "HOURLY_MARKS" }> => request.kind === "HOURLY_MARKS");
  const minuteRequests = requests.filter((request): request is Extract<KrakenStudyRequest, { kind: "MINUTE_MARK" }> => request.kind === "MINUTE_MARK");
  const missingHourlyOpens = new Set<number>();
  let hourlyCandleCount = 0;
  for (const request of hourlyRequests) {
    const result = parseKrakenCandleResponse(parseKrakenJsonText(cache.get(request.url)!.envelope.body as string), request);
    for (const candle of result.candles) {
      hourlyCandleCount++;
      const time = candle.time + 3_600_000;
      marksByTime.set(time, { instrumentId: "BTC-USD-PERP", time, priceAtoms: krakenCloseToPriceAtoms(candle.close), availableAt: time, priceScale: 2 });
    }
  }
  for (let time = Date.parse(approvedPlan.acquisitionWindow.from) + 3_600_000; time < Date.parse(approvedPlan.acquisitionWindow.hourlyEndExclusive) + 3_600_000; time += 3_600_000) if (!marksByTime.has(time)) missingHourlyOpens.add(time);
  let missingMinuteCount = 0;
  for (const request of minuteRequests) {
    const result = parseKrakenCandleResponse(parseKrakenJsonText(cache.get(request.url)!.envelope.body as string), request);
    const candle = result.candles[0];
    if (!candle) { missingMinuteCount++; continue; }
    marksByTime.set(request.measurementTime, { instrumentId: "BTC-USD-PERP", time: request.measurementTime, priceAtoms: krakenCloseToPriceAtoms(candle.close), availableAt: request.measurementTime, priceScale: 2 });
  }
  const fundingRequest = requests.find((request): request is Extract<KrakenStudyRequest, { kind: "FUNDING" }> => request.kind === "FUNDING")!;
  const fundingBody = parseKrakenJsonText(cache.get(fundingRequest.url)!.envelope.body as string) as { rates?: Array<{ timestamp?: unknown }> };
  const fundingTimestamps = (fundingBody.rates ?? []).map(rate => typeof rate.timestamp === "string" ? Date.parse(rate.timestamp) : NaN).filter(Number.isSafeInteger).sort((a, b) => a - b);
  const fundingIntervalsMs = fundingTimestamps.slice(1).map((time, index) => time - fundingTimestamps[index]!);
  const fundingParsed = parseKrakenFundingRates(fundingBody, { instrumentId: "BTC-USD-PERP", fetchedAt: Date.parse(approvedPlan.planAsOf), includeHistorical: true });
  const funding: AvailableFunding[] = fundingParsed.status === "OK" ? fundingParsed.events.map(item => ({ ...item, availableAt: item.fundingTime })) : [];
  const marks = [...marksByTime.values()].sort((a, b) => a.time - b.time);
  const common = { registrationHash, seed: approvedPlan.baseline.seed, baselineSamplesPerEvent: 20, minimumEvents: 10, baselineMarginBps: 5n, marks, funding };
  const primary = runSec8kEventStudy(events, { ...common, baselineSamples: toSamples(primarySamples, events) });
  const sensitivity = runSec8kEventStudy(sensitivityEvents, { ...common, fundingDataPolicy: "OBSERVED_ONLY", baselineSamples: toSamples(sensitivitySamples, sensitivityEvents) });
  const strategyAccession = "0000950170-25-063168";
  const semlerAccession = "0001104659-25-044361";
  const strategyEvent = events.find(event => event.accession === strategyAccession);
  const semlerEvent = events.find(event => event.accession === semlerAccession);
  if (!strategyEvent || !semlerEvent || new Date(strategyEvent.eventTime).toISOString().slice(0, 10) !== "2025-05-05" || new Date(semlerEvent.eventTime).toISOString().slice(0, 10) !== "2025-05-05" || new Date(strategyEvent.eventTime).toISOString().slice(0, 16) !== new Date(semlerEvent.eventTime).toISOString().slice(0, 16)) throw new Error("EXPECTED_SAME_MINUTE_DUPLICATE_EVENTS_NOT_FOUND");
  const duplicateCollapsedEvents = events.filter(event => event.accession !== semlerAccession);
  const duplicateCollapsed = runSec8kEventStudy(duplicateCollapsedEvents, { ...common, baselineSamples: toSamples(primarySamples, duplicateCollapsedEvents) });
  const edgePassed = ([1, 4, 24] as const).some(h => primary.decisions[h] === "EDGE_CANDIDATE" && sensitivity.decisions[h] === "EDGE_CANDIDATE");
  const eventTable = primary.rows.map(row => `| ${row.accession} | ${row.issuer} | ${new Date(row.eventTime).toISOString()} | ${new Date(row.reactionTime).toISOString()} | ${row.preEventDriftBps?.toString() ?? "GAP"} | ${row.horizons[1].netBps?.toString() ?? "GAP"} | ${row.horizons[4].netBps?.toString() ?? "GAP"} | ${row.horizons[24].netBps?.toString() ?? "GAP"} | ${row.horizons[1].fundingCoverage} |`).join("\n");
  const allHashes = requests.map(request => ({ urlSha256: sha(request.url), responseSha256: cache.get(request.url)!.hash }));
  const fundingCadenceCounts = Object.fromEntries([...new Set(fundingIntervalsMs)].sort((a, b) => a - b).map(interval => [String(interval), fundingIntervalsMs.filter(value => value === interval).length]));
  const fundingGapList = fundingIntervalsMs.flatMap((interval, index) => interval > 3_600_000 ? [{ from: new Date(fundingTimestamps[index]!).toISOString(), to: new Date(fundingTimestamps[index + 1]!).toISOString(), intervalHours: interval / 3_600_000 }] : []);
  const summary = { contractVersion: "sec-8k-kraken-event-study-data/v1", planFileSha256: approval.approvedPlanFileSha256, requestPlanSha256: approvedPlan.requestPlanSha256, plannedUniqueRequests: requests.length, initialUniqueRequestsStarted: progress.initialUniqueRequestsStarted, successfulCachedResponses: cache.size, failedAttempts: progress.failedAttemptCount, retryAllowance: progress.retryAllowance, retryAttemptsUsed: progress.retryAttemptsUsed, totalNetworkAttempts: progress.totalNetworkAttempts, totalAttemptCap: Number(approval.totalAttemptCap), hourlyRequests: hourlyRequests.length, minuteRequests: minuteRequests.length, fundingRequests: 1, hourlyCandles: hourlyCandleCount, missingHourlySlots: missingHourlyOpens.size, missingHourlyCloseTimes: [...missingHourlyOpens].sort((a, b) => a - b).map(time => new Date(time).toISOString()), minuteCandlesMissing: missingMinuteCount, fundingEvents: funding.length, fundingRawFirst: fundingTimestamps.length ? new Date(fundingTimestamps[0]!).toISOString() : null, fundingRawLast: fundingTimestamps.length ? new Date(fundingTimestamps.at(-1)!).toISOString() : null, fundingIntervalMillisecondsCounts: fundingCadenceCounts, fundingGapList, cacheHashes: allHashes, databaseWrites: false, rawSeriesCommitted: false, personalResearchOnly: true };
  const table = formatNetReturnComparison(([1, 4, 24] as const).map(h => ({
    horizonHours: h,
    primary: { count: primary.aggregates[h].count, meanNetBps: primary.aggregates[h].meanBps, baselineCount: primary.baselineAggregates[h].count, baselineMeanNetBps: primary.baselineAggregates[h].meanBps, decision: primary.decisions[h] },
    sensitivity: { count: sensitivity.aggregates[h].count, meanNetBps: sensitivity.aggregates[h].meanBps, baselineCount: sensitivity.baselineAggregates[h].count, baselineMeanNetBps: sensitivity.baselineAggregates[h].meanBps, decision: sensitivity.decisions[h] },
  })));
  const duplicateCollapsedLine = ([1, 4, 24] as const).map(h => `+${h}h n=${duplicateCollapsed.aggregates[h].count}, mean net=${duplicateCollapsed.aggregates[h].meanBps?.toString() ?? "N/A"} bps, matched baseline n=${duplicateCollapsed.baselineAggregates[h].count}, mean=${duplicateCollapsed.baselineAggregates[h].meanBps?.toString() ?? "N/A"} bps (${duplicateCollapsed.decisions[h]})`).join("; ");
  const report = `# SEC 8-K BTC purchase event study\n\n**Research only. No profit claims, forecasts, signals, predictions, positions, orders, or trades.**\n\n- Pre-registration: SHA-256 \`${registrationHash}\`; amendment SHA-256 recorded in the design document.\n- Approved request plan SHA-256: \`${approvedPlan.requestPlanSha256}\`; file SHA-256: \`${approval.approvedPlanFileSha256}\`.\n- Sample: ${events.length} primary owner-labeled purchase filings; ${sensitivityEvents.length} sensitivity filings from 2025-12-10 onward, excluding confounded labels.\n- Missing accepted timestamps excluded: ${purchaseLabels.length - events.length}.\n- Primary funding: observed funding where available; earlier periods use the existing directional-cost/v2 fallback and are identified in the event rows. Sensitivity requires observed funding only.\n- Costs: existing directional-cost/v2 implementation (26 bps round trip); no duplicated cost logic.\n- Kraken personal research only. Commercial use requires prior permission from marketdata@kraken.com.\n\n## Event rows\n\n| Accession | Issuer | Filing UTC | Reaction UTC | Pre-event drift bps | +1h net bps | +4h net bps | +24h net bps | +1h funding coverage |\n|---|---|---|---|---:|---:|---:|---:|---|\n${eventTable}\n\n## Net results versus matched baseline\n\n${table}\n\n**Registered verdict:** ${edgePassed ? "edge candidate" : "no tradable edge demonstrated"}. An edge candidate requires a passing horizon in both the primary and sensitivity analyses.\n\n**Duplicate-event note:** Strategy ${strategyAccession} and Semler ${semlerAccession} were accepted within the same minute on 2025-05-05 and share one price path; both remain in the registered primary analysis.\n\n**Duplicate-collapsed sensitivity (retaining the earlier Strategy event):** ${duplicateCollapsedLine}.\n\n## Data completeness\n\n- Missing hourly candles: ${missingHourlyOpens.size}; missing required minute candles: ${missingMinuteCount}.\n- Funding observations: ${funding.length}; hourly gaps greater than one hour: ${summary.fundingGapList.length}.\n- Evidence summary with response hashes: [JSON](sec-8k-kraken-event-study-data-2026-12-16.json). Raw series remain in the local gitignored cache and are not committed. No database writes occurred.\n\n## Limitations\n\nFew BTC-purchase filings per year mean low statistical power. Missing marks create per-row gaps and reduce aggregate counts. The sensitivity sample is smaller and has no power to support a stable conclusion. Funding gaps invoke the pre-existing fallback in the primary study; sensitivity excludes periods without observed hourly funding.\n`;
  mkdirSync(dirname(outputSummary), { recursive: true });
  writeFileSync(outputSummary, JSON.stringify(summary, null, 2) + "\n", "utf8");
  writeFileSync(outputReport, report, "utf8");
  return edgePassed ? "edge candidate" : "no tradable edge demonstrated";
}
