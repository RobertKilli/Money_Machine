import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { parseKrakenJsonText } from "../src/application/futures/kraken-json";
import { assertBtcTrendV3WarmupPlanApproved, buildBtcTrendV3WarmupPlan, type BtcTrendV3WarmupPlan, type BtcTrendV3WarmupRequest } from "../src/domain/futures/btc-trend-v3-warmup-plan";
import { parseKrakenCandleResponse } from "../src/domain/research/kraken-event-study-acquisition";

const BASE_URL = "https://futures.kraken.com";
const MIN_INTERVAL_MS = 1_000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== "--approved-plan-sha256") {
  throw new Error("USAGE: npm run futures:shadow:v3:warmup:acquire -- --approved-plan-sha256 <ROBERT-APPROVED-SHA256>");
}
const approvedPlanSha256 = args[1]!;
if (!/^[0-9a-f]{64}$/.test(approvedPlanSha256)) throw new Error("APPROVED_PLAN_HASH_INVALID");

// Approval and immutable plan checks all run before a network request is possible.
const root = process.cwd();
const cacheRoot = resolve(root, ".cache/btc-trend-v3-warmup", approvedPlanSha256);
const planPath = resolve(cacheRoot, "plan.json");
if (!existsSync(planPath)) throw new Error("WARMUP_PLAN_FILE_MISSING_RUN_PLAN_COMMAND_FIRST");
const plan = JSON.parse(readFileSync(planPath, "utf8")) as BtcTrendV3WarmupPlan;
assertBtcTrendV3WarmupPlanApproved(plan, approvedPlanSha256);
const rebuilt = buildBtcTrendV3WarmupPlan(new Date(plan.activationHourUtc).toISOString());
if (JSON.stringify(rebuilt) !== JSON.stringify(plan)) throw new Error("WARMUP_PLAN_CONTENT_TAMPERED");

interface CacheEnvelope { readonly url: string; readonly status: number; readonly body: string; readonly bodySha256: string; readonly fetchedAt: number }
interface Progress {
  readonly contractVersion: "btc-trend-v3-warmup-progress/v1";
  readonly planSha256: string;
  readonly plannedUniqueRequestCount: number;
  readonly initialUniqueRequestsStarted: number;
  readonly retryAllowance: number;
  readonly retryAttemptsUsed: number;
  readonly totalNetworkAttempts: number;
  readonly startedUrls: readonly string[];
  readonly lastRequestStartedAt: number | null;
  readonly pendingRetryUrl: string | null;
  readonly lastStopReason: string | null;
}

const responseDir = resolve(cacheRoot, "responses");
const progressPath = resolve(cacheRoot, "progress.json");
mkdirSync(responseDir, { recursive: true });
const requests = plan.requests;
const plannedUrls = new Set(requests.map((request) => `${BASE_URL}${request.url}`));
const cachePath = (request: BtcTrendV3WarmupRequest) => resolve(responseDir, `${sha(request.url)}.json`);
const requestForUrl = new Map(requests.map((request) => [`${BASE_URL}${request.url}`, request]));

function parseCandleEnvelope(request: BtcTrendV3WarmupRequest, bytes: Uint8Array): CacheEnvelope {
  const envelope = JSON.parse(Buffer.from(bytes).toString("utf8")) as CacheEnvelope;
  if (envelope.url !== `${BASE_URL}${request.url}` || envelope.status !== 200 || typeof envelope.body !== "string" ||
      envelope.bodySha256 !== sha(envelope.body)) throw new Error(`WARMUP_CACHE_ENVELOPE_INVALID:${request.url}`);
  const parsed = parseKrakenCandleResponse(parseKrakenJsonText(envelope.body), { ...request, kind: "HOURLY_MARKS" } as Extract<Parameters<typeof parseKrakenCandleResponse>[1], { kind: "HOURLY_MARKS" }>);
  if (parsed.candles.length !== 24 || parsed.candles.some((candle, index) => candle.time !== request.fromSeconds * 1000 + index * 3_600_000)) {
    throw new Error(`WARMUP_REQUEST_NOT_24_COMPLETE_HOURS:${request.url}`);
  }
  return envelope;
}

const cached = new Map<string, CacheEnvelope>();
if (existsSync(responseDir)) {
  for (const name of readdirSync(responseDir)) {
    if (!name.endsWith(".json")) throw new Error(`WARMUP_CACHE_UNEXPECTED_FILE:${name}`);
    const bytes = readFileSync(resolve(responseDir, name));
    const envelope = JSON.parse(bytes.toString("utf8")) as CacheEnvelope;
    const request = requestForUrl.get(envelope.url);
    if (!request) throw new Error(`WARMUP_CACHE_URL_OUTSIDE_PLAN:${name}`);
    const validated = parseCandleEnvelope(request, bytes);
    cached.set(request.url, validated);
  }
}

const rawProgress = existsSync(progressPath) ? JSON.parse(readFileSync(progressPath, "utf8")) as Progress : null;
let progress: Progress = rawProgress ?? Object.freeze({
  contractVersion: "btc-trend-v3-warmup-progress/v1", planSha256: approvedPlanSha256,
  plannedUniqueRequestCount: plan.plannedRequestCount, initialUniqueRequestsStarted: 0, retryAllowance: plan.retryAllowance,
  retryAttemptsUsed: 0, totalNetworkAttempts: 0, startedUrls: Object.freeze([]), lastRequestStartedAt: null,
  pendingRetryUrl: null, lastStopReason: null,
});
if (progress.contractVersion !== "btc-trend-v3-warmup-progress/v1" || progress.planSha256 !== approvedPlanSha256 ||
    progress.plannedUniqueRequestCount !== 121 || progress.retryAllowance !== 100 ||
    progress.totalNetworkAttempts !== progress.initialUniqueRequestsStarted + progress.retryAttemptsUsed ||
    progress.totalNetworkAttempts > 221 || progress.initialUniqueRequestsStarted > 121 || progress.retryAttemptsUsed > 100 ||
    progress.startedUrls.some((url) => !plannedUrls.has(url))) throw new Error("WARMUP_PROGRESS_SCOPE_INVALID");

function saveProgress(next: Progress): void {
  const temp = `${progressPath}.tmp`;
  writeFileSync(temp, `${JSON.stringify(next, null, 2)}\n`, "utf8");
  renameSync(temp, progressPath);
}
function saveEnvelope(request: BtcTrendV3WarmupRequest, envelope: CacheEnvelope): void {
  const path = cachePath(request);
  const temp = `${path}.tmp`;
  writeFileSync(temp, `${JSON.stringify(envelope)}\n`, "utf8");
  renameSync(temp, path);
}
async function waitForRateLimit(): Promise<void> {
  if (progress.lastRequestStartedAt === null) return;
  const waitMs = progress.lastRequestStartedAt + MIN_INTERVAL_MS - Date.now();
  if (waitMs > 0) await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, waitMs));
}
async function fetchRequest(request: BtcTrendV3WarmupRequest): Promise<CacheEnvelope> {
  await waitForRateLimit();
  const response = await fetch(`${BASE_URL}${request.url}`, {
    method: "GET", redirect: "error", headers: { accept: "application/json", "user-agent": "MoneyMachine-PaperShadow/1 (+read-only public market data)" },
    signal: AbortSignal.timeout(5_000),
  });
  if (response.status !== 200) throw new Error(`WARMUP_HTTP_STATUS_${response.status}`);
  const contentType = response.headers.get("content-type");
  if (!contentType || !/^application\/json(?:\s*;\s*charset\s*=\s*"?utf-8"?)?$/i.test(contentType)) throw new Error("WARMUP_CONTENT_TYPE_INVALID");
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength > MAX_RESPONSE_BYTES) throw new Error("WARMUP_RESPONSE_TOO_LARGE");
  const body = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const envelope = Object.freeze({ url: `${BASE_URL}${request.url}`, status: 200, body, bodySha256: sha(body), fetchedAt: Date.now() });
  parseCandleEnvelope(request, new TextEncoder().encode(JSON.stringify(envelope)));
  return envelope;
}

for (const request of requests) {
  if (cached.has(request.url)) continue;
  let succeeded = false;
  while (!succeeded) {
    const url = `${BASE_URL}${request.url}`;
    const started = new Set(progress.startedUrls);
    const isRetry = started.has(url);
    if (isRetry && progress.retryAttemptsUsed >= plan.retryAllowance) throw new Error("WARMUP_RETRY_ALLOWANCE_EXHAUSTED");
    if (progress.totalNetworkAttempts >= plan.totalAttemptCap) throw new Error("WARMUP_TOTAL_ATTEMPT_CAP_REACHED");
    started.add(url);
    progress = Object.freeze({
      ...progress,
      initialUniqueRequestsStarted: progress.initialUniqueRequestsStarted + (isRetry ? 0 : 1),
      retryAttemptsUsed: progress.retryAttemptsUsed + (isRetry ? 1 : 0),
      totalNetworkAttempts: progress.totalNetworkAttempts + 1,
      startedUrls: Object.freeze([...started]), lastRequestStartedAt: Date.now(), pendingRetryUrl: url,
    });
    saveProgress(progress);
    try {
      const envelope = await fetchRequest(request);
      saveEnvelope(request, envelope);
      parseCandleEnvelope(request, new TextEncoder().encode(JSON.stringify(envelope)));
      cached.set(request.url, envelope);
      progress = Object.freeze({ ...progress, pendingRetryUrl: null, lastStopReason: null });
      saveProgress(progress);
      succeeded = true;
    } catch (error) {
      const reason = error instanceof Error ? error.message.slice(0, 120) : "WARMUP_UNKNOWN_ERROR";
      progress = Object.freeze({ ...progress, lastStopReason: reason });
      saveProgress(progress);
      if (progress.retryAttemptsUsed >= plan.retryAllowance || progress.totalNetworkAttempts >= plan.totalAttemptCap) {
        throw new Error(`WARMUP_STOP_RETRY_BUDGET_EXHAUSTED:${reason}`);
      }
      await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, 1_000));
    }
  }
}

if (cached.size !== 121) throw new Error(`WARMUP_CACHE_INCOMPLETE:${cached.size}/121`);
process.stdout.write(`${JSON.stringify({
  mode: "OWNER_RUN_APPROVED_PLAN_ONLY",
  requestPlanSha256: approvedPlanSha256,
  plannedUniqueRequests: 121,
  cachedValidResponses: cached.size,
  hourlyRows: cached.size * 24,
  retryAllowance: 100,
  retriesUsed: progress.retryAttemptsUsed,
  totalNetworkAttempts: progress.totalNetworkAttempts,
  totalAttemptCap: 221,
  rawSeriesCommitted: false,
}, null, 2)}\n`);
