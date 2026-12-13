import { parseKrakenJsonText } from "../../src/application/futures/kraken-json";
import { KRAKEN_PERP_SYMBOLS } from "../../src/application/futures/kraken-perp-parser";
import type { MarkMonitorDeps } from "../../src/application/futures/run-mark-monitor-tick";

// Public, read-only Kraken Derivatives data over fetch (the Edge runtime has no node:https). Fixed host and path, a 5 s
// deadline, a 256 KiB body cap, at most one call per second. No credentials.
const HOST = "futures.kraken.com";
const TOTAL_TIMEOUT_MS = 5_000;
const MAX_BODY_BYTES = 256 * 1024;
const MIN_INTERVAL_MS = 1_000;
const JSON_CONTENT_TYPE = /^application\/json(?:\s*;\s*charset\s*=\s*"?utf-8"?)?$/i;

export function createFetchMinuteMarks(deps: {
  readonly fetchImpl?: typeof fetch;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
} = {}): MarkMonitorDeps["fetchMinuteMarks"] {
  const fetchImpl = deps.fetchImpl ?? fetch;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastCallAt = Number.NEGATIVE_INFINITY;

  return async (instrumentId, fromSeconds, toSeconds) => {
    const symbol = KRAKEN_PERP_SYMBOLS[instrumentId];
    const waitMs = lastCallAt + MIN_INTERVAL_MS - now();
    if (waitMs > 0) await sleep(waitMs);
    lastCallAt = now();
    let response: Response;
    let body: ArrayBuffer;
    try {
      response = await fetchImpl(`https://${HOST}/api/charts/v1/mark/${symbol}/1m?from=${fromSeconds}&to=${toSeconds}`, {
        method: "GET",
        headers: { Accept: "application/json", "User-Agent": "MoneyMachine-PaperShadow/1 (+read-only public market data)" },
        signal: AbortSignal.timeout(TOTAL_TIMEOUT_MS),
        redirect: "error",
      });
      if (response.status !== 200) return { status: "FAILED", reason: "HTTP_STATUS" };
      const type = response.headers.get("content-type");
      if (!type || !JSON_CONTENT_TYPE.test(type)) return { status: "FAILED", reason: "CONTENT_TYPE_INVALID" };
      const declared = Number(response.headers.get("content-length"));
      if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) return { status: "FAILED", reason: "RESPONSE_TOO_LARGE" };
      body = await response.arrayBuffer();
    } catch (error) {
      return { status: "FAILED", reason: (error as { name?: string }).name === "TimeoutError" ? "TIMEOUT" : "NETWORK_ERROR" };
    }
    const fetchedAt = now();
    if (body.byteLength > MAX_BODY_BYTES) return { status: "FAILED", reason: "RESPONSE_TOO_LARGE" };
    try {
      return { status: "OK", json: parseKrakenJsonText(new TextDecoder("utf-8", { fatal: true }).decode(body)), fetchedAt };
    } catch {
      return { status: "FAILED", reason: "JSON_INVALID" };
    }
  };
}
