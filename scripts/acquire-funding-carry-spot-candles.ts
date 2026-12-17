import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseKrakenMarkCandles, type StoredMarkBar } from "../src/application/futures/kraken-perp-parser";
import { createFundingCarryAcquisitionProgress, recordFundingCarryInitialAttempt, recordFundingCarryRetryAttempt, runFundingCarryWithSingleRetry, FundingCarryHttpStatusError, type FundingCarryAcquisitionProgress } from "../src/domain/research/funding-carry-acquisition-progress";

interface SpotPlanRequest {
  readonly method: "GET";
  readonly host: "futures.kraken.com";
  readonly pathAndQuery: string;
  readonly from: string;
  readonly toExclusive: string;
  readonly expectedHourlyCandles: number;
}

interface SpotPlan {
  readonly contractVersion: "kraken-funding-carry-spot-plan/v1";
  readonly planAsOf: string;
  readonly preregistrationSha256: string;
  readonly product: "spot";
  readonly symbol: "PF_XBTUSD";
  readonly resolution: "1h";
  readonly window: { readonly from: string; readonly lastCandleOpen: string; readonly lastCandleClose: string; readonly endExclusive: string };
  readonly requestRules: { readonly requestsPerSecond: number; readonly resumableCache: boolean; readonly rawSeriesCommitted: boolean; readonly retryAllowance: number; readonly hardUniqueRequestCap: number; readonly totalAttemptCap: number; readonly responseSizeLimitBytes: number };
  readonly requestCount: number;
  readonly requests: readonly SpotPlanRequest[];
}

interface Approval {
  readonly status: string;
  readonly approvalId: string;
  readonly approvedPlanSha256: string;
  readonly hardRequestCap: number;
  readonly retryAllowance: number;
  readonly totalAttemptCap: number;
  readonly minimumIntervalMs: number;
  readonly retryableStatusCodes: readonly number[];
  readonly retryBackoffMs: number;
  readonly repeatedFailureCooldownMs: number;
  readonly maxResponseBytes: number;
  readonly userAgent: string;
  readonly cacheDirectory: string;
  readonly rawSeriesCommitted: string;
  readonly databaseWrites: string;
  readonly commercialUse: string;
}

interface CacheEnvelope {
  readonly url: string;
  readonly status: number;
  readonly contentType: string | null;
  readonly fetchedAt: number;
  readonly bodySha256: string;
  readonly body: string;
}

const ROOT = process.cwd();
const PLAN_PATH = resolve(ROOT, "docs/evidence/funding-carry-spot-request-plan-2026-12-17.json");
const APPROVAL_PATH = resolve(ROOT, "config/intelligence/kraken-funding-carry-spot-acquisition-approval.json");
const PROGRESS_PATH = resolve(ROOT, ".cache/funding-carry-spot-study/progress.json");
const BASE_URL = "https://futures.kraken.com";
const PLAN_BYTES = readFileSync(PLAN_PATH);
const APPROVAL = JSON.parse(readFileSync(APPROVAL_PATH, "utf8")) as Approval;
const PLAN_FILE_SHA = sha(PLAN_BYTES);
const PLAN = JSON.parse(PLAN_BYTES.toString("utf8")) as SpotPlan;

function sha(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function fail(message: string): never {
  throw new Error(message);
}

function validatePlanAndApproval(): readonly SpotPlanRequest[] {
  if (PLAN.contractVersion !== "kraken-funding-carry-spot-plan/v1" || PLAN.product !== "spot" || PLAN.symbol !== "PF_XBTUSD" || PLAN.resolution !== "1h" ||
      PLAN.requestCount !== 373 || PLAN.requests.length !== 373 || PLAN.requestRules.hardUniqueRequestCap !== 373 || PLAN.requestRules.retryAllowance !== 100 || PLAN.requestRules.totalAttemptCap !== 473 ||
      PLAN.requestRules.requestsPerSecond !== 1 || PLAN.requestRules.resumableCache !== true || PLAN.requestRules.rawSeriesCommitted !== false || PLAN.requestRules.responseSizeLimitBytes !== 2_097_152) fail("FUNDING_CARRY_PLAN_SCOPE_INVALID");
  if (APPROVAL.status !== "APPROVED_PLAN_ONLY" || APPROVAL.approvalId !== "kraken-funding-carry-spot-2026-12-17" || APPROVAL.approvedPlanSha256 !== PLAN_FILE_SHA ||
      APPROVAL.hardRequestCap !== PLAN.requests.length || APPROVAL.retryAllowance !== 100 || APPROVAL.totalAttemptCap !== 473 || APPROVAL.minimumIntervalMs !== 1000 ||
      APPROVAL.rawSeriesCommitted !== "FORBIDDEN" || APPROVAL.databaseWrites !== "FORBIDDEN" || APPROVAL.commercialUse !== "NOT_APPROVED") fail("APPROVED_PLAN_HASH_OR_SCOPE_MISMATCH_STOP");
  const seen = new Set<string>();
  for (const request of PLAN.requests) {
    const url = new URL(request.pathAndQuery, BASE_URL);
    const from = Date.parse(request.from);
    const to = Date.parse(request.toExclusive);
    const fromSeconds = url.searchParams.get("from");
    const toSeconds = url.searchParams.get("to");
    const count = url.searchParams.get("count");
    if (request.method !== "GET" || request.host !== "futures.kraken.com" || url.origin !== BASE_URL || url.pathname !== "/api/charts/v1/spot/PF_XBTUSD/1h" ||
        !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || to <= from || (to - from) / 3_600_000 !== request.expectedHourlyCandles ||
        fromSeconds !== String(from / 1000) || toSeconds !== String(to / 1000) || count !== String(request.expectedHourlyCandles) || seen.has(request.pathAndQuery)) fail("FUNDING_CARRY_REQUEST_SCOPE_INVALID");
    seen.add(request.pathAndQuery);
  }
  return PLAN.requests;
}

const REQUESTS = validatePlanAndApproval();
const RESPONSE_DIR = resolve(ROOT, APPROVAL.cacheDirectory, "responses");

function requestUrl(request: SpotPlanRequest): string {
  return `${BASE_URL}${request.pathAndQuery}`;
}

function responsePath(request: SpotPlanRequest): string {
  return resolve(RESPONSE_DIR, `${sha(request.pathAndQuery)}.json`);
}

function parseCached(request: SpotPlanRequest): { envelope: CacheEnvelope; hash: string; bars: readonly StoredMarkBar[] } | null {
  const path = responsePath(request);
  if (!existsSync(path)) return null;
  const bytes = readFileSync(path);
  const envelope = JSON.parse(bytes.toString("utf8")) as CacheEnvelope;
  if (envelope.url !== requestUrl(request) || envelope.status !== 200 || typeof envelope.body !== "string" || sha(envelope.body) !== envelope.bodySha256) fail(`CACHE_ENVELOPE_INVALID:${request.pathAndQuery}`);
  const parsed = parseKrakenMarkCandles(JSON.parse(envelope.body), { instrumentId: "BTC-USD-PERP", fetchedAt: Math.max(envelope.fetchedAt, Date.parse(request.toExclusive) + 60_000) });
  if (parsed.status !== "OK" || parsed.bars.length > request.expectedHourlyCandles || parsed.bars.some((bar) => bar.openTime < Date.parse(request.from) || bar.openTime >= Date.parse(request.toExclusive))) fail(`CACHE_CANDLE_RESPONSE_INVALID:${request.pathAndQuery}`);
  return { envelope, hash: sha(bytes), bars: parsed.bars };
}

function saveProgress(progress: FundingCarryAcquisitionProgress): void {
  mkdirSync(dirname(PROGRESS_PATH), { recursive: true });
  const temporary = `${PROGRESS_PATH}.tmp`;
  writeFileSync(temporary, `${JSON.stringify(progress, null, 2)}\n`, "utf8");
  renameSync(temporary, PROGRESS_PATH);
}

function loadAndValidateCache(): Map<string, { envelope: CacheEnvelope; hash: string; bars: readonly StoredMarkBar[] }> {
  const byPath = new Map(REQUESTS.map((request) => [request.pathAndQuery, request]));
  const cache = new Map<string, { envelope: CacheEnvelope; hash: string; bars: readonly StoredMarkBar[] }>();
  if (!existsSync(RESPONSE_DIR)) return cache;
  for (const name of readdirSync(RESPONSE_DIR)) {
    if (!name.endsWith(".json")) fail(`UNEXPECTED_CACHE_FILE:${name}`);
    const envelope = JSON.parse(readFileSync(resolve(RESPONSE_DIR, name), "utf8")) as CacheEnvelope;
    const url = new URL(envelope.url);
    const request = byPath.get(`${url.pathname}${url.search}`);
    if (!request || envelope.url !== requestUrl(request)) fail(`CACHE_URL_NOT_IN_APPROVED_PLAN:${name}`);
  }
  for (const request of REQUESTS) {
    const hit = parseCached(request);
    if (hit) cache.set(request.pathAndQuery, hit);
  }
  return cache;
}

function loadProgress(cached: ReadonlyMap<string, unknown>): FundingCarryAcquisitionProgress {
  const fresh = createFundingCarryAcquisitionProgress(REQUESTS.length, APPROVAL.retryAllowance, PLAN_FILE_SHA, APPROVAL.approvedPlanSha256);
  if (!existsSync(PROGRESS_PATH)) {
    if (cached.size !== 0) fail("CACHE_EXISTS_WITHOUT_PROGRESS_RECORD");
    return fresh;
  }
  const progress = JSON.parse(readFileSync(PROGRESS_PATH, "utf8")) as FundingCarryAcquisitionProgress;
  const counters = [progress.plannedUniqueRequestCount, progress.initialUniqueRequestsStarted, progress.successfulUniqueResponses, progress.failedAttemptCount, progress.retryAllowance, progress.retryAttemptsUsed, progress.totalNetworkAttempts];
  if (progress.contractVersion !== "kraken-funding-carry-acquisition-progress/v1" || progress.plannedUniqueRequestCount !== REQUESTS.length || progress.retryAllowance !== APPROVAL.retryAllowance ||
      counters.some((value) => !Number.isSafeInteger(value) || value < 0) ||
      progress.planFileSha256 !== PLAN_FILE_SHA || progress.requestPlanSha256 !== APPROVAL.approvedPlanSha256 || progress.initialUniqueRequestsStarted < 0 || progress.initialUniqueRequestsStarted > REQUESTS.length ||
      progress.retryAttemptsUsed < 0 || progress.retryAttemptsUsed > APPROVAL.retryAllowance || progress.totalNetworkAttempts !== progress.initialUniqueRequestsStarted + progress.retryAttemptsUsed ||
      progress.totalNetworkAttempts > APPROVAL.totalAttemptCap || progress.successfulUniqueResponses > cached.size) fail("PROGRESS_SCOPE_OR_ACCOUNTING_INVALID");
  const expected = REQUESTS.slice(0, progress.initialUniqueRequestsStarted).filter((request) => cached.has(request.pathAndQuery));
  const missing = REQUESTS.slice(0, progress.initialUniqueRequestsStarted).filter((request) => !cached.has(request.pathAndQuery));
  const actual = REQUESTS.filter((request) => cached.has(request.pathAndQuery));
  if (expected.length !== cached.size || actual.some((request, index) => request.pathAndQuery !== expected[index]?.pathAndQuery) || missing.length > 1) fail("PROGRESS_CACHE_RECONCILIATION_FAILED");
  const pendingIsCached = progress.pendingRetryUrl !== null && cached.has(new URL(progress.pendingRetryUrl).pathname + new URL(progress.pendingRetryUrl).search);
  if (progress.pendingRetryUrl !== null && !pendingIsCached && (missing.length === 0 || progress.pendingRetryUrl !== requestUrl(missing[0]!))) fail("PROGRESS_PENDING_RETRY_URL_MISMATCH");
  if ((missing.length === 1 && progress.pendingRetryUrl === null) || pendingIsCached || progress.successfulUniqueResponses !== cached.size) {
    return Object.freeze({ ...progress, successfulUniqueResponses: cached.size,
      pendingRetryUrl: missing.length === 1 ? requestUrl(missing[0]!) : null,
      lastStopReason: missing.length === 1 && progress.pendingRetryUrl === null ? "RECOVERED_INCOMPLETE_PREVIOUS_ATTEMPT" : progress.lastStopReason });
  }
  return progress;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  if (args.length !== 1 || !["--run-approved-acquisition", "--cache-only"].includes(args[0]!)) fail("USAGE: npm run funding-carry:spot:acquire -- --run-approved-acquisition | --cache-only");
  const cache = loadAndValidateCache();
  let progress = loadProgress(cache);
  if (args[0] === "--cache-only") {
    process.stdout.write(`${JSON.stringify({ mode: "CACHE_ONLY", plannedUniqueRequests: REQUESTS.length, cachedValidResponses: cache.size, missingRequests: REQUESTS.length - cache.size, priorTotalNetworkAttempts: progress.totalNetworkAttempts, retryAllowance: APPROVAL.retryAllowance, totalAttemptCap: APPROVAL.totalAttemptCap, networkRequestsMade: 0 }, null, 2)}\n`);
    return;
  }
  if (progress.retryAfter !== null && Date.now() < progress.retryAfter) fail(`COOLDOWN_ACTIVE_UNTIL:${new Date(progress.retryAfter).toISOString()}`);
  async function waitUntilAllowed(): Promise<void> {
    if (progress.retryAfter !== null && Date.now() < progress.retryAfter) await new Promise((resolveDelay) => setTimeout(resolveDelay, progress.retryAfter! - Date.now()));
    const delay = progress.lastRequestStartedAt === null ? 0 : Math.max(0, APPROVAL.minimumIntervalMs - (Date.now() - progress.lastRequestStartedAt));
    if (delay > 0) await new Promise((resolveDelay) => setTimeout(resolveDelay, delay));
  }

  for (const [index, request] of REQUESTS.entries()) {
    if (cache.has(request.pathAndQuery)) continue;
    const previouslyStarted = index < progress.initialUniqueRequestsStarted;
    if (previouslyStarted && progress.pendingRetryUrl !== requestUrl(request)) fail("PROGRESS_PENDING_RETRY_URL_MISMATCH");
    if (!previouslyStarted && index !== progress.initialUniqueRequestsStarted) fail("PROGRESS_INITIAL_REQUEST_SEQUENCE_GAP");
    if (progress.totalNetworkAttempts >= APPROVAL.totalAttemptCap || (previouslyStarted && progress.retryAttemptsUsed >= progress.retryAllowance)) fail("REQUEST_OR_RETRY_CAP_REACHED");

    let operationAttempt = 0;
    const result = await runFundingCarryWithSingleRetry(async () => {
      operationAttempt += 1;
      await waitUntilAllowed();
      progress = previouslyStarted || operationAttempt > 1 ? recordFundingCarryRetryAttempt(progress) : recordFundingCarryInitialAttempt(progress);
      progress = Object.freeze({ ...progress, lastRequestStartedAt: Date.now(), pendingRetryUrl: requestUrl(request) });
      saveProgress(progress);
      const response = await fetch(requestUrl(request), {
        method: "GET",
        headers: { "User-Agent": APPROVAL.userAgent, Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(30_000),
      });
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (bytes.byteLength > APPROVAL.maxResponseBytes) throw new Error("RESPONSE_SIZE_LIMIT");
      if (!response.ok) throw new FundingCarryHttpStatusError(response.status);
      const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
      return { status: response.status, contentType: response.headers.get("content-type"), fetchedAt: Date.now(), body };
    }, {
      backoffMs: APPROVAL.retryBackoffMs,
      retryableStatusCodes: APPROVAL.retryableStatusCodes,
      canRetry: () => progress.retryAttemptsUsed < APPROVAL.retryAllowance && progress.totalNetworkAttempts < APPROVAL.totalAttemptCap,
      sleep: (milliseconds) => new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds)),
      onFailure: (failure) => {
        progress = Object.freeze({ ...progress, failedAttemptCount: progress.failedAttemptCount + 1, pendingRetryUrl: requestUrl(request),
          retryAfter: failure.statusCode ? Date.now() + APPROVAL.repeatedFailureCooldownMs : null,
          lastStopReason: `${failure.kind}:${failure.message}` });
        saveProgress(progress);
      },
    });

    if (result.status !== "SUCCEEDED") {
      process.stderr.write(`Acquisition paused safely: ${result.failure.kind} ${result.failure.message}. Cache and progress are resumable; no response body was printed.\n`);
      process.exitCode = 1;
      return;
    }
    const value = result.value;
    const envelope: CacheEnvelope = { url: requestUrl(request), status: value.status, contentType: value.contentType, fetchedAt: value.fetchedAt, bodySha256: sha(value.body), body: value.body };
    const parsed = parseKrakenMarkCandles(JSON.parse(value.body), { instrumentId: "BTC-USD-PERP", fetchedAt: Math.max(value.fetchedAt, Date.parse(request.toExclusive) + 60_000) });
    if (parsed.status !== "OK" || parsed.bars.length > request.expectedHourlyCandles || parsed.bars.some((bar) => bar.openTime < Date.parse(request.from) || bar.openTime >= Date.parse(request.toExclusive))) fail(`KRAKEN_SPOT_CANDLE_PARSE_FAILED:${index + 1}`);
    mkdirSync(RESPONSE_DIR, { recursive: true });
    writeFileSync(responsePath(request), `${JSON.stringify(envelope)}\n`, "utf8");
    progress = Object.freeze({ ...progress, successfulUniqueResponses: cache.size + 1, pendingRetryUrl: null, retryAfter: null, lastStopReason: null });
    cache.set(request.pathAndQuery, { envelope, hash: sha(readFileSync(responsePath(request))), bars: parsed.bars });
    saveProgress(progress);
  }
  process.stdout.write(`${JSON.stringify({ mode: "ACQUISITION_COMPLETE", plannedUniqueRequests: REQUESTS.length, cachedValidResponses: cache.size, missingRequests: REQUESTS.length - cache.size, networkAttempts: progress.totalNetworkAttempts, retryAttempts: progress.retryAttemptsUsed, totalAttemptCap: APPROVAL.totalAttemptCap, rawSeriesCommitted: false, databaseWrites: false }, null, 2)}\n`);
}

main().catch((error: unknown) => {
  process.stderr.write(`${error instanceof Error ? error.message : "UNEXPECTED_ERROR"}\n`);
  process.exitCode = 1;
});
