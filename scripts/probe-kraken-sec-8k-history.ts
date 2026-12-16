import { createHash } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { closeSync, existsSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import approvalConfig from "../config/intelligence/kraken-sec-8k-probe-approval.json";
import { KRAKEN_PROBE_PLANNED_REQUESTS, parseKrakenProbeApproval } from "../src/domain/research/kraken-probe-approval";

type Candle = Readonly<{ time: number; open?: string; close?: string }>;
type ResponseMeta = Readonly<{ requestNumber: number; path: string; statusCode: number; contentType: string | null; responseBytes: number; responseSha256: string; requestStartedAt: string; fetchedAt: string }>;
type RequestOutput = Readonly<{ json: unknown; metadata: ResponseMeta }>;
const root = process.cwd();
const approval = parseKrakenProbeApproval(approvalConfig);
const qualificationPath = resolve(root, "docs/SEC_8K_BTC_EVENT_STUDY_SOURCE_QUALIFICATION.md");
const evidencePath = resolve(root, "docs/evidence/kraken-sec-8k-probe-2026-12-16.json");
const lockPath = resolve(root, "docs/evidence/.kraken-sec-8k-probe-2026-12-16.run-lock.json");
const HOUR_SECONDS = 3_600;
const DAY_MS = 86_400_000;
const anchors = [
  { label: "2020-01-01", seconds: Date.UTC(2020, 0, 1) / 1000 },
  { label: "2022-01-01", seconds: Date.UTC(2022, 0, 1) / 1000 },
  { label: "2024-01-01", seconds: Date.UTC(2024, 0, 1) / 1000 },
] as const;

function authorize(args: readonly string[]): void {
  if (!approval) throw new Error("PROBE_APPROVAL_CONFIG_INVALID");
  if (args.length !== 3 || args[0] !== "--run-approved-probe" || args[1] !== "--approval-id" || args[2] !== approval.approvalId) {
    throw new Error("RUN_EXACT_COMMAND: npm exec -- tsx --tsconfig scripts/tsconfig.json scripts/probe-kraken-sec-8k-history.ts --run-approved-probe --approval-id " + (approval?.approvalId ?? "INVALID"));
  }
  if (approval.status !== "APPROVED_ONE_TIME" || approval.scope !== "PUBLIC_KRAKEN_FUTURES_BTC_PERP_MARK_AND_FUNDING_PROBE_ONLY" ||
      approval.symbol !== "PF_XBTUSD" || approval.maxRequests !== 20 || approval.minimumIntervalMs !== 1000 ||
      approval.rawSeriesPersistence !== "FORBIDDEN" || approval.bulkAcquisition !== "BLOCKED" || approval.commercialUse !== "NOT_APPROVED") {
    throw new Error("PROBE_APPROVAL_SCOPE_INVALID");
  }
  if (KRAKEN_PROBE_PLANNED_REQUESTS > approval.maxRequests) throw new Error("PROBE_PLAN_EXCEEDS_REQUEST_CAP");
  if (existsSync(evidencePath) || existsSync(lockPath)) throw new Error("PROBE_ALREADY_STARTED_OR_COMPLETED");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function saveLock(state: "RUNNING" | "COMPLETED", startedAt: string, requests: readonly ResponseMeta[]): void {
  writeFileSync(lockPath, JSON.stringify({ contractVersion: "kraken-btc-history-probe-run-lock/v1", approvalId: approval!.approvalId, state, startedAt, requestCount: requests.length, requestMetadata: requests, rawSeriesStored: false }, null, 2) + "\n", "utf8");
}

function get(path: string, requestNumber: number, requestStartedAt: string): Promise<RequestOutput> {
  const pathOnly = path.split("?")[0]!;
  if (!approval!.allowedPathPrefixes.includes(pathOnly)) return Promise.reject(new Error("PROBE_PATH_NOT_ALLOWED"));
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const req = httpsRequest({ protocol: "https:", hostname: approval!.host, method: "GET", path, rejectUnauthorized: true, headers: { Accept: "application/json", "User-Agent": approval!.userAgent } }, response => {
      response.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > approval!.maxResponseBytes) { req.destroy(new Error("PROBE_RESPONSE_TOO_LARGE")); return; }
        chunks.push(chunk);
      });
      response.on("end", () => {
        const body = Buffer.concat(chunks);
        const metadata: ResponseMeta = Object.freeze({
          requestNumber, path, statusCode: response.statusCode ?? 0,
          contentType: typeof response.headers["content-type"] === "string" ? response.headers["content-type"] : null,
          responseBytes: body.byteLength, responseSha256: createHash("sha256").update(body).digest("hex"),
          requestStartedAt, fetchedAt: new Date().toISOString(),
        });
        if (metadata.statusCode !== 200) { rejectPromise(Object.assign(new Error("PROBE_HTTP_STATUS_" + metadata.statusCode), { metadata })); return; }
        if (!metadata.contentType || !/^application\/json(?:\s*;|$)/i.test(metadata.contentType)) { rejectPromise(Object.assign(new Error("PROBE_CONTENT_TYPE_INVALID"), { metadata })); return; }
        try { resolvePromise({ json: JSON.parse(body.toString("utf8")) as unknown, metadata }); }
        catch { rejectPromise(Object.assign(new Error("PROBE_JSON_INVALID"), { metadata })); }
      });
      response.on("error", rejectPromise);
    });
    const timer = setTimeout(() => req.destroy(new Error("PROBE_TIMEOUT")), 15_000);
    req.setTimeout(10_000, () => req.destroy(new Error("PROBE_TIMEOUT")));
    req.on("close", () => clearTimeout(timer));
    req.on("error", rejectPromise);
    req.end();
  });
}

function candles(json: unknown): readonly Candle[] {
  if (!isRecord(json) || !Array.isArray(json.candles)) throw new Error("PROBE_CANDLES_INVALID");
  return json.candles.map((value: unknown) => {
    if (!isRecord(value) || typeof value.time !== "number" || !Number.isSafeInteger(value.time)) throw new Error("PROBE_CANDLE_TIME_INVALID");
    return { time: value.time, open: typeof value.open === "string" ? value.open : undefined, close: typeof value.close === "string" ? value.close : undefined };
  }).sort((a: Candle, b: Candle) => a.time - b.time);
}

function candleSummary(anchor: string, resolution: "1h" | "1m", values: readonly Candle[], json: unknown): unknown {
  return {
    anchor, resolution, countReturned: values.length,
    firstReturnedTimestamp: values.length ? new Date(values[0]!.time).toISOString() : null,
    lastReturnedTimestamp: values.length ? new Date(values[values.length - 1]!.time).toISOString() : null,
    moreCandles: isRecord(json) && typeof json.more_candles === "boolean" ? json.more_candles : null,
  };
}

function normalizeDecimal(value: string | undefined): string | null {
  if (value === undefined || !/^-?\d+(?:\.\d+)?$/.test(value)) return null;
  const negative = value.startsWith("-");
  const unsigned = negative ? value.slice(1) : value;
  const pieces = unsigned.split(".");
  const integer = pieces[0]!.replace(/^0+(?=\d)/, "");
  const fraction = (pieces[1] ?? "").replace(/0+$/, "");
  const result = integer + (fraction ? "." + fraction : "");
  return negative && result !== "0" ? "-" + result : result;
}

function fundingSummary(json: unknown): unknown {
  if (!isRecord(json) || json.result !== "success" || !Array.isArray(json.rates)) throw new Error("PROBE_FUNDING_RESPONSE_INVALID");
  const times = json.rates.map((value: unknown) => {
    if (!isRecord(value) || typeof value.timestamp !== "string" || !(typeof value.relativeFundingRate === "number" || typeof value.relativeFundingRate === "string")) throw new Error("PROBE_FUNDING_ROW_INVALID");
    const time = Date.parse(value.timestamp);
    if (!Number.isFinite(time)) throw new Error("PROBE_FUNDING_TIMESTAMP_INVALID");
    return time;
  }).sort((a: number, b: number) => a - b);
  const deltas: number[] = [];
  for (let i = 1; i < times.length; i++) if (times[i]! > times[i - 1]!) deltas.push(times[i]! - times[i - 1]!);
  const counts = new Map<number, number>();
  for (const delta of deltas) counts.set(delta, (counts.get(delta) ?? 0) + 1);
  const intervalCounts = [...counts.entries()].sort((a, b) => a[0] - b[0]).map(([milliseconds, count]) => ({ milliseconds, hours: milliseconds / 3_600_000, count }));
  const dominant = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]?.[0] ?? null;
  const cadence = deltas.length && deltas.every(delta => delta === 3_600_000) ? "1H" : deltas.length && deltas.every(delta => delta === 14_400_000) ? "4H" : "MIXED_OR_IRREGULAR";
  const sample = times.filter(time => times.length && time >= times[times.length - 1]! - 30 * DAY_MS);
  const gaps: Array<{ from: string; to: string; missingSlots: number | null; irregular: boolean }> = [];
  let gapCount = 0;
  if (dominant !== null) for (let i = 1; i < sample.length; i++) {
    const delta = sample[i]! - sample[i - 1]!;
    if (delta <= dominant) continue;
    gapCount += 1;
    const exactMultiple = delta % dominant === 0;
    if (gaps.length < 100) gaps.push({
      from: new Date(sample[i - 1]!).toISOString(), to: new Date(sample[i]!).toISOString(),
      missingSlots: exactMultiple ? Math.max(0, delta / dominant - 1) : null, irregular: !exactMultiple,
    });
  }
  return {
    count: times.length, firstTimestamp: times.length ? new Date(times[0]!).toISOString() : null,
    lastTimestamp: times.length ? new Date(times[times.length - 1]!).toISOString() : null,
    cadence, intervalCounts, sampleWindowDays: 30, sampleWindowCount: sample.length,
    sampleWindowGapCount: gapCount, sampleWindowGapsTruncated: gapCount > gaps.length, sampleWindowGaps: gaps,
  };
}

async function main(): Promise<void> {
  authorize(process.argv.slice(2));
  const startedAt = new Date().toISOString();
  closeSync(openSync(lockPath, "wx"));
  const requestMetadata: ResponseMeta[] = [];
  saveLock("RUNNING", startedAt, requestMetadata);
  let lastRequestAt = Number.NEGATIVE_INFINITY;
  async function request(path: string): Promise<unknown> {
    if (requestMetadata.length >= approval!.maxRequests) throw new Error("PROBE_REQUEST_CAP_REACHED");
    const delay = approval!.minimumIntervalMs - (performance.now() - lastRequestAt);
    if (delay > 0) await new Promise(resolvePromise => setTimeout(resolvePromise, delay));
    lastRequestAt = performance.now();
    try {
      const response = await get(path, requestMetadata.length + 1, new Date().toISOString());
      requestMetadata.push(response.metadata);
      saveLock("RUNNING", startedAt, requestMetadata);
      return response.json;
    } catch (error) {
      const metadata = (error as { metadata?: ResponseMeta }).metadata;
      if (metadata) requestMetadata.push(metadata);
      saveLock("RUNNING", startedAt, requestMetadata);
      throw error;
    }
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  const markHistory: unknown[] = [];
  for (const anchor of anchors) for (const resolution of ["1h", "1m"] as const) {
    const json = await request("/api/charts/v1/mark/PF_XBTUSD/" + resolution + "?from=" + anchor.seconds + "&to=" + nowSeconds + "&count=1000");
    markHistory.push(candleSummary(anchor.label, resolution, candles(json), json));
  }
  const comparisonHour = Math.floor((nowSeconds - 7_200) / HOUR_SECONDS) * HOUR_SECONDS;
  const h1Json = await request("/api/charts/v1/mark/PF_XBTUSD/1h?from=" + comparisonHour + "&to=" + (comparisonHour + HOUR_SECONDS) + "&count=10");
  const m1Json = await request("/api/charts/v1/mark/PF_XBTUSD/1m?from=" + comparisonHour + "&to=" + (comparisonHour + HOUR_SECONDS) + "&count=60");
  const h1 = candles(h1Json).find(candle => candle.time === comparisonHour * 1000 || candle.time === (comparisonHour + HOUR_SECONDS) * 1000) ?? null;
  const m1 = candles(m1Json).filter(candle => candle.time >= comparisonHour * 1000 && candle.time < (comparisonHour + HOUR_SECONDS) * 1000);
  const firstMinute = m1[0] ?? null;
  const lastMinute = m1.at(-1) ?? null;
  const openMatch = h1 !== null && firstMinute !== null && normalizeDecimal(h1.open) === normalizeDecimal(firstMinute.open);
  const closeMatch = h1 !== null && lastMinute !== null && normalizeDecimal(h1.close) === normalizeDecimal(lastMinute.close);
  const timeMeaning = h1 && firstMinute && lastMinute && h1.time === comparisonHour * 1000 &&
    firstMinute.time === comparisonHour * 1000 && lastMinute.time === (comparisonHour + HOUR_SECONDS - 60) * 1000 && openMatch && closeMatch
    ? "INTERVAL_OPEN_CONFIRMED_BY_1M_ALIGNMENT"
    : h1 && firstMinute && lastMinute && h1.time === (comparisonHour + HOUR_SECONDS) * 1000 && openMatch && closeMatch
      ? "INTERVAL_CLOSE_CONFIRMED_BY_1M_ALIGNMENT" : "INCONCLUSIVE";
  const candleSemantics = {
    comparisonHourStart: new Date(comparisonHour * 1000).toISOString(),
    hourlyCandleTime: h1 ? new Date(h1.time).toISOString() : null,
    firstMinuteTime: firstMinute ? new Date(firstMinute.time).toISOString() : null,
    lastMinuteTime: lastMinute ? new Date(lastMinute.time).toISOString() : null,
    minuteCount: m1.length, hourlyOpenMatchesFirstMinuteOpen: openMatch,
    hourlyCloseMatchesLastMinuteClose: closeMatch, inferredTimeMeaning: timeMeaning,
  };
  const funding = fundingSummary(await request("/derivatives/api/v3/historical-funding-rates?symbol=PF_XBTUSD")) as { cadence: string };
  const evidence = {
    contractVersion: "kraken-btc-history-probe-evidence/v1",
    approvalId: approval!.approvalId, completedAt: new Date().toISOString(), scope: approval!.scope,
    symbol: approval!.symbol, totalRequests: requestMetadata.length, requestCap: approval!.maxRequests,
    minimumIntervalMs: approval!.minimumIntervalMs, userAgent: approval!.userAgent, rawSeriesStored: false,
    responseMetadata: requestMetadata, markHistory, candleSemantics, funding,
    fundingCadenceWarning: funding.cadence === "4H" || funding.cadence === "MIXED_OR_IRREGULAR"
      ? "A 4-hour or irregular series may cause directional-scoring/v2 to charge its missing-hour fallback for unobserved hourly slots, overstating funding cost. Do not change scoring."
      : null,
  };
  writeFileSync(evidencePath, JSON.stringify(evidence, null, 2) + "\n", "utf8");
  const markdown = [
    "Probe status: **COMPLETED** at " + evidence.completedAt + ". One-time public BTC perpetual probe only; " + evidence.totalRequests + "/" + approval!.maxRequests + " requests used. No raw series was persisted.",
    "",
    "Owner approval: " + approval!.approvalId + " (" + approval!.approvedAt + "); User-Agent: " + approval!.userAgent + ".",
    "",
    "Historical mark summaries: " + JSON.stringify(markHistory),
    "",
    "Timestamp semantics: " + JSON.stringify(candleSemantics),
    "",
    "Funding summary (counts, first/last timestamps, intervals, and capped 30-day gap list only): " + JSON.stringify(evidence.funding),
    "",
    evidence.fundingCadenceWarning ? "Funding warning: " + evidence.fundingCadenceWarning : "No 4-hour/irregular cadence warning was found in the returned sample.",
    "",
    "Evidence JSON: docs/evidence/kraken-sec-8k-probe-2026-12-16.json.",
  ].join("\n");
  const doc = readFileSync(qualificationPath, "utf8");
  const begin = "<!-- BEGIN: KRAKEN BTC PROBE FINDINGS -->";
  const end = "<!-- END: KRAKEN BTC PROBE FINDINGS -->";
  const beginAt = doc.indexOf(begin);
  const endAt = doc.indexOf(end);
  if (beginAt < 0 || endAt <= beginAt) throw new Error("PROBE_DOC_MARKERS_INVALID");
  writeFileSync(qualificationPath, doc.slice(0, beginAt + begin.length) + "\n" + markdown + "\n" + doc.slice(endAt), "utf8");
  saveLock("COMPLETED", startedAt, requestMetadata);
  process.stdout.write(JSON.stringify(evidence, null, 2) + "\n");
}

main().catch(error => {
  process.stderr.write("Kraken history probe stopped: " + (error instanceof Error ? error.message : "UNKNOWN_ERROR") + "\n");
  process.exitCode = 1;
});
