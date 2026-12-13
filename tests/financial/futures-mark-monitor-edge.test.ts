import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { handleMarkMonitorRequest, type MarkMonitorHandlerDeps } from "../../scripts/edge/perp-mark-monitor-handler";
import { createFetchMinuteMarks } from "../../scripts/edge/perp-mark-monitor-kraken";
// @ts-expect-error plain .mjs build script
import { BUNDLE_PATH, buildMarkMonitorBundle } from "../../scripts/build-perp-mark-monitor.mjs";

const NOW = Date.UTC(2026, 11, 13, 12, 0, 30);
const SECRET = "test-secret-value";

function deps(over: Partial<MarkMonitorHandlerDeps> = {}) {
  const calls = { fetch: 0, insert: 0 };
  const value: MarkMonitorHandlerDeps = {
    readSecret: async () => SECRET,
    fetchMinuteMarks: async () => { calls.fetch += 1; return { status: "FAILED", reason: "HTTP_STATUS" }; },
    insertTicks: async () => { calls.insert += 1; return 0; },
    now: () => NOW,
    ...over,
  };
  return { value, calls };
}
const post = (headers: Record<string, string> = {}) => new Request("https://example.test/perp-mark-monitor", { method: "POST", headers, body: "{}" });

describe("perp-mark-monitor handler", () => {
  it("rejects a missing or wrong secret with 401 and touches nothing", async () => {
    for (const headers of [{} as Record<string, string>, { "x-monitor-secret": "wrong" }, { "x-monitor-secret": SECRET + "x" }, { "x-monitor-secret": "" }]) {
      const d = deps();
      const response = await handleMarkMonitorRequest(post(headers), d.value);
      expect(response.status).toBe(401);
      expect(d.calls).toEqual({ fetch: 0, insert: 0 });
    }
  });

  it("answers 503 when no secret is configured or it cannot be read, even with a header", async () => {
    for (const readSecret of [async () => null, async () => "", async () => { throw new Error("db down password=x"); }]) {
      const d = deps({ readSecret });
      const response = await handleMarkMonitorRequest(post({ "x-monitor-secret": "anything" }), d.value);
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain("password");
      expect(d.calls).toEqual({ fetch: 0, insert: 0 });
    }
  });

  it("rejects non-POST", async () => {
    const d = deps();
    const response = await handleMarkMonitorRequest(new Request("https://example.test/", { method: "GET", headers: { "x-monitor-secret": SECRET } }), d.value);
    expect(response.status).toBe(405);
    expect(d.calls).toEqual({ fetch: 0, insert: 0 });
  });

  it("runs a tick and returns the result for a correct secret", async () => {
    const d = deps();
    const response = await handleMarkMonitorRequest(post({ "x-monitor-secret": SECRET }), d.value);
    expect(response.status).toBe(200);
    const body = await response.json() as { outcome: string; instruments: Record<string, { status: string }> };
    expect(body.outcome).toBe("FAILED");
    expect(Object.keys(body.instruments)).toEqual(["BTC-USD-PERP", "ETH-USD-PERP"]);
    expect(d.calls.fetch).toBe(2);
  });
});

describe("Kraken minute fetcher for the Edge Function", () => {
  const json = (body: string, init: { status?: number; type?: string } = {}) => async () =>
    new Response(body, { status: init.status ?? 200, headers: { "content-type": init.type ?? "application/json; charset=utf-8" } });
  const make = (fetchImpl: typeof fetch) => createFetchMinuteMarks({ fetchImpl, now: () => NOW, sleep: async () => undefined });

  it("calls only the public 1-minute mark endpoint on futures.kraken.com", async () => {
    const urls: string[] = [];
    const fetcher = make((async (url: string | URL | Request) => { urls.push(String(url)); return json('{"candles":[]}')(); }) as typeof fetch);
    const result = await fetcher("BTC-USD-PERP", 1000, 2000);
    expect(urls).toEqual(["https://futures.kraken.com/api/charts/v1/mark/PF_XBTUSD/1m?from=1000&to=2000"]);
    expect(result).toEqual({ status: "OK", json: { candles: [] }, fetchedAt: NOW });
  });

  it("keeps decimal prices as exact source text", async () => {
    const fetcher = make(json('{"candles":[{"time":1,"open":47547.162814597}]}') as unknown as typeof fetch);
    const result = await fetcher("ETH-USD-PERP", 1, 2);
    expect(result).toEqual({ status: "OK", json: { candles: [{ time: 1, open: "47547.162814597" }] }, fetchedAt: NOW });
  });

  it("fails closed on status, content type, size, bad JSON and network errors", async () => {
    expect(await make(json("{}", { status: 503 }) as unknown as typeof fetch)("BTC-USD-PERP", 1, 2)).toEqual({ status: "FAILED", reason: "HTTP_STATUS" });
    expect(await make(json("{}", { type: "text/html" }) as unknown as typeof fetch)("BTC-USD-PERP", 1, 2)).toEqual({ status: "FAILED", reason: "CONTENT_TYPE_INVALID" });
    expect(await make(json("x".repeat(256 * 1024 + 1)) as unknown as typeof fetch)("BTC-USD-PERP", 1, 2)).toEqual({ status: "FAILED", reason: "RESPONSE_TOO_LARGE" });
    expect(await make(json("not json") as unknown as typeof fetch)("BTC-USD-PERP", 1, 2)).toEqual({ status: "FAILED", reason: "JSON_INVALID" });
    expect(await make((async () => { throw new Error("boom"); }) as unknown as typeof fetch)("BTC-USD-PERP", 1, 2)).toEqual({ status: "FAILED", reason: "NETWORK_ERROR" });
    const timeout = Object.assign(new Error("t"), { name: "TimeoutError" });
    expect(await make((async () => { throw timeout; }) as unknown as typeof fetch)("BTC-USD-PERP", 1, 2)).toEqual({ status: "FAILED", reason: "TIMEOUT" });
  });

  it("waits so that calls are at least one second apart", async () => {
    const sleeps: number[] = [];
    let clock = NOW;
    const fetcher = createFetchMinuteMarks({ fetchImpl: json('{"candles":[]}') as unknown as typeof fetch, now: () => clock, sleep: async (ms) => { sleeps.push(ms); clock += ms; } });
    await fetcher("BTC-USD-PERP", 1, 2);
    clock += 200;
    await fetcher("ETH-USD-PERP", 1, 2);
    expect(sleeps).toEqual([800]);
  });
});

describe("generated Edge Function bundle", () => {
  it("has no node: imports, no server-only and no credentials", async () => {
    const text = await buildMarkMonitorBundle() as string;
    expect(text).not.toMatch(/from\s+["']node:/);
    expect(text).not.toMatch(/require\(/);
    expect(text).not.toContain("server-only");
    expect(text).not.toMatch(/Bearer |eyJ[A-Za-z0-9_-]{10,}|sb_secret/);
    expect(text).toMatch(/deno\?\.serve\(/);
  });

  it("the committed bundle equals a fresh build", async () => {
    expect(readFileSync(BUNDLE_PATH as string, "utf8")).toBe(await buildMarkMonitorBundle());
  });
});
