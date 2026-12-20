import "server-only";
import { request as httpsRequest } from "node:https";
import { parseKrakenJsonText } from "@/application/futures/kraken-json";
import { KRAKEN_PERP_SYMBOLS } from "@/application/futures/kraken-perp-parser";
import type { DirectionalInstrumentId } from "@/domain/futures/policies";

// Read-only access to Kraken Derivatives public market data. GET only, no credentials,
// fixed host and paths, bounded time and size, at most one call per second.
export const KRAKEN_PERP_TRANSPORT_VERSION = "kraken-perp-transport/v1" as const;
export const KRAKEN_PERP_HOST = "futures.kraken.com" as const;
export const KRAKEN_PERP_MAX_BODY_BYTES = 256 * 1024;
/** Kraken returns a year of hourly funding (about 1 MiB) with no range parameter. */
export const KRAKEN_PERP_FUNDING_MAX_BODY_BYTES = 2 * 1024 * 1024;

export { parseKrakenJsonText };
export const KRAKEN_PERP_CONNECT_TIMEOUT_MS = 2_000;
export const KRAKEN_PERP_TOTAL_TIMEOUT_MS = 5_000;
export const KRAKEN_PERP_MIN_INTERVAL_MS = 1_000;
const JSON_CONTENT_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*"?utf-8"?)?$/i;

export interface KrakenPerpHttpRequest {
  readonly method: "GET";
  readonly hostname: typeof KRAKEN_PERP_HOST;
  readonly path: string;
  readonly connectTimeoutMs: number;
  readonly totalTimeoutMs: number;
  readonly maxResponseBytes: number;
}

export interface KrakenPerpHttpResponse {
  readonly statusCode: number;
  readonly contentType: string | undefined;
  readonly body: Uint8Array;
}

export type KrakenPerpRequester = (request: KrakenPerpHttpRequest) => Promise<KrakenPerpHttpResponse>;

export type KrakenPerpFetchResult =
  | { readonly status: "OK"; readonly json: unknown; readonly fetchedAt: number }
  | { readonly status: "FAILED"; readonly reason: "HTTP_STATUS" | "TIMEOUT" | "RESPONSE_TOO_LARGE" | "CONTENT_TYPE_INVALID" | "JSON_INVALID" | "NETWORK_ERROR" };

export interface KrakenPerpSource {
  fetchMarkCandles(instrumentId: DirectionalInstrumentId, fromSeconds: number, toSeconds: number): Promise<KrakenPerpFetchResult>;
  fetchFundingRates(instrumentId: DirectionalInstrumentId): Promise<KrakenPerpFetchResult>;
  /** 1-minute mark candles; time is the minute's open. Used to score from the observed entry minute. */
  fetchMinuteMarks(instrumentId: DirectionalInstrumentId, fromSeconds: number, toSeconds: number): Promise<KrakenPerpFetchResult>;
  /**
   * directional-signal/v3 warm-up: one daily request of the fixed plan form, `PF_XBTUSD` 1h marks with `count=24`.
   * Only that exact path shape is accepted; it shares this source's one-call-per-second limit.
   */
  fetchPlannedBtcMarkDay?(plannedPath: string): Promise<KrakenPerpFetchResult>;
}

const PLANNED_BTC_MARK_DAY_PATH = /^\/api\/charts\/v1\/mark\/PF_XBTUSD\/1h\?from=\d{1,12}&to=\d{1,12}&count=24$/;

function assertWindow(fromSeconds: number, toSeconds: number): void {
  if (!Number.isSafeInteger(fromSeconds) || !Number.isSafeInteger(toSeconds) || fromSeconds < 0 || toSeconds <= fromSeconds) {
    throw new Error("WINDOW_INVALID: from must be before to, in whole epoch seconds");
  }
}

function symbolFor(instrumentId: DirectionalInstrumentId): string {
  const symbol = (KRAKEN_PERP_SYMBOLS as Record<string, string | undefined>)[instrumentId];
  if (!symbol) throw new Error(`UNKNOWN_INSTRUMENT: ${instrumentId}`);
  return symbol;
}

/** Default requester: Node HTTPS with certificate checks, deadlines and a body cap. */
export const nodeKrakenPerpRequester: KrakenPerpRequester = (request) => new Promise((resolve, reject) => {
  const req = httpsRequest({
    protocol: "https:", method: request.method, hostname: request.hostname, path: request.path, rejectUnauthorized: true,
    headers: { Accept: "application/json", "User-Agent": "MoneyMachine-PaperShadow/1 (+read-only public market data)" },
  }, (res) => {
    const chunks: Buffer[] = [];
    let size = 0;
    res.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > request.maxResponseBytes) {
        req.destroy(Object.assign(new Error("RESPONSE_TOO_LARGE"), { code: "RESPONSE_TOO_LARGE" }));
        return;
      }
      chunks.push(chunk);
    });
    res.on("end", () => resolve({ statusCode: res.statusCode ?? 0, contentType: res.headers["content-type"], body: new Uint8Array(Buffer.concat(chunks)) }));
    res.on("error", reject);
  });
  const total = setTimeout(() => req.destroy(Object.assign(new Error("TIMEOUT"), { code: "TIMEOUT" })), request.totalTimeoutMs);
  req.setTimeout(request.connectTimeoutMs, () => req.destroy(Object.assign(new Error("TIMEOUT"), { code: "TIMEOUT" })));
  req.on("error", (error) => { clearTimeout(total); reject(error); });
  req.on("close", () => clearTimeout(total));
  req.end();
});

export function createKrakenPerpSource(deps: {
  readonly requester?: KrakenPerpRequester;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
} = {}): KrakenPerpSource {
  const requester = deps.requester ?? nodeKrakenPerpRequester;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastCallAt = Number.NEGATIVE_INFINITY;

  async function get(path: string, maxResponseBytes: number): Promise<KrakenPerpFetchResult> {
    const waitMs = lastCallAt + KRAKEN_PERP_MIN_INTERVAL_MS - now();
    if (waitMs > 0) await sleep(waitMs);
    lastCallAt = now();
    let response: KrakenPerpHttpResponse;
    try {
      response = await requester({
        method: "GET", hostname: KRAKEN_PERP_HOST, path,
        connectTimeoutMs: KRAKEN_PERP_CONNECT_TIMEOUT_MS, totalTimeoutMs: KRAKEN_PERP_TOTAL_TIMEOUT_MS, maxResponseBytes,
      });
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "TIMEOUT") return { status: "FAILED", reason: "TIMEOUT" };
      if (code === "RESPONSE_TOO_LARGE") return { status: "FAILED", reason: "RESPONSE_TOO_LARGE" };
      return { status: "FAILED", reason: "NETWORK_ERROR" };
    }
    const fetchedAt = now();
    if (response.statusCode !== 200) return { status: "FAILED", reason: "HTTP_STATUS" };
    if (response.body.byteLength > maxResponseBytes) return { status: "FAILED", reason: "RESPONSE_TOO_LARGE" };
    if (!response.contentType || !JSON_CONTENT_TYPE.test(response.contentType)) return { status: "FAILED", reason: "CONTENT_TYPE_INVALID" };
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(response.body);
      return { status: "OK", json: parseKrakenJsonText(text), fetchedAt };
    } catch {
      return { status: "FAILED", reason: "JSON_INVALID" };
    }
  }

  return {
    async fetchMarkCandles(instrumentId, fromSeconds, toSeconds) {
      const symbol = symbolFor(instrumentId);
      assertWindow(fromSeconds, toSeconds);
      return get(`/api/charts/v1/mark/${symbol}/1h?from=${fromSeconds}&to=${toSeconds}`, KRAKEN_PERP_MAX_BODY_BYTES);
    },
    async fetchFundingRates(instrumentId) {
      return get(`/derivatives/api/v3/historical-funding-rates?symbol=${symbolFor(instrumentId)}`, KRAKEN_PERP_FUNDING_MAX_BODY_BYTES);
    },
    async fetchPlannedBtcMarkDay(plannedPath) {
      if (!PLANNED_BTC_MARK_DAY_PATH.test(plannedPath)) throw new Error("PLANNED_PATH_INVALID");
      return get(plannedPath, KRAKEN_PERP_MAX_BODY_BYTES);
    },
    async fetchMinuteMarks(instrumentId, fromSeconds, toSeconds) {
      const symbol = symbolFor(instrumentId);
      assertWindow(fromSeconds, toSeconds);
      return get(`/api/charts/v1/mark/${symbol}/1m?from=${fromSeconds}&to=${toSeconds}`, KRAKEN_PERP_MAX_BODY_BYTES);
    },
  };
}
