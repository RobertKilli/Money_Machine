import { describe, expect, it, vi } from "vitest";
import {
  createKrakenPerpSource,
  KRAKEN_PERP_MAX_BODY_BYTES,
  KRAKEN_PERP_FUNDING_MAX_BODY_BYTES,
  parseKrakenJsonText,
  type KrakenPerpHttpRequest,
  type KrakenPerpHttpResponse,
} from "@/infrastructure/futures/kraken-perp-transport";

const json = (value: unknown, contentType = "application/json"): KrakenPerpHttpResponse => ({
  statusCode: 200, contentType, body: new TextEncoder().encode(JSON.stringify(value)),
});

function source(response: KrakenPerpHttpResponse | Error, now = () => 1_000_000) {
  const requests: KrakenPerpHttpRequest[] = [];
  const sleep = vi.fn(async () => undefined);
  const requester = vi.fn(async (request: KrakenPerpHttpRequest) => {
    requests.push(request);
    if (response instanceof Error) throw response;
    return response;
  });
  return { requests, sleep, source: createKrakenPerpSource({ requester, now, sleep }) };
}

describe("Kraken perp transport", () => {
  it("requests 1h mark candles from the allowlisted host and path", async () => {
    const { requests, source: s } = source(json({ candles: [] }));
    const result = await s.fetchMarkCandles("BTC-USD-PERP", 1_700_000_000, 1_700_259_200);
    expect(result).toEqual({ status: "OK", json: { candles: [] }, fetchedAt: 1_000_000 });
    expect(requests[0]).toEqual({
      method: "GET", hostname: "futures.kraken.com", path: "/api/charts/v1/mark/PF_XBTUSD/1h?from=1700000000&to=1700259200",
      connectTimeoutMs: 2_000, totalTimeoutMs: 5_000, maxResponseBytes: KRAKEN_PERP_MAX_BODY_BYTES,
    });
  });

  it("requests 1-minute mark candles for a short window", async () => {
    const { requests, source: s } = source(json({ candles: [] }));
    expect((await s.fetchMinuteMarks("ETH-USD-PERP", 1_796_940_000, 1_796_940_120)).status).toBe("OK");
    expect(requests[0].path).toBe("/api/charts/v1/mark/PF_ETHUSD/1m?from=1796940000&to=1796940120");
    expect(requests[0].maxResponseBytes).toBe(KRAKEN_PERP_MAX_BODY_BYTES);
  });

  it("requests historical funding for the ETH perpetual", async () => {
    const { requests, source: s } = source(json({ result: "success", rates: [] }, "application/json; charset=utf-8"));
    expect((await s.fetchFundingRates("ETH-USD-PERP")).status).toBe("OK");
    expect(requests[0].path).toBe("/derivatives/api/v3/historical-funding-rates?symbol=PF_ETHUSD");
  });

  it("fails on a non-200 status", async () => {
    const { source: s } = source({ statusCode: 429, contentType: "application/json", body: new Uint8Array() });
    expect(await s.fetchFundingRates("BTC-USD-PERP")).toEqual({ status: "FAILED", reason: "HTTP_STATUS" });
  });

  it("allows a year of funding history (about 1 MiB) but keeps the candle cap", async () => {
    const big = { statusCode: 200, contentType: "application/json", body: new TextEncoder().encode(`{"result":"success","rates":[],"pad":"${"x".repeat(1_100_000)}"}`) };
    const { requests, source: s } = source(big);
    expect((await s.fetchFundingRates("BTC-USD-PERP")).status).toBe("OK");
    expect(requests[0].maxResponseBytes).toBe(KRAKEN_PERP_FUNDING_MAX_BODY_BYTES);
    expect((await s.fetchMarkCandles("BTC-USD-PERP", 1, 2))).toEqual({ status: "FAILED", reason: "RESPONSE_TOO_LARGE" });
  });

  it("keeps decimal JSON numbers as their exact source text and integers as numbers", () => {
    expect(parseKrakenJsonText('{"time":1796940000000,"rate":0.000016418604166667,"neg":-1.5e-7}')).toEqual({ time: 1796940000000, rate: "0.000016418604166667", neg: "-1.5e-7" });
  });

  it("fails on a body over the cap", async () => {
    const { source: s } = source({ statusCode: 200, contentType: "application/json", body: new Uint8Array(KRAKEN_PERP_FUNDING_MAX_BODY_BYTES + 1) });
    expect(await s.fetchFundingRates("BTC-USD-PERP")).toEqual({ status: "FAILED", reason: "RESPONSE_TOO_LARGE" });
  });

  it("fails on a non-JSON content type", async () => {
    const { source: s } = source(json({}, "text/html"));
    expect(await s.fetchFundingRates("BTC-USD-PERP")).toEqual({ status: "FAILED", reason: "CONTENT_TYPE_INVALID" });
  });

  it("fails on invalid JSON", async () => {
    const { source: s } = source({ statusCode: 200, contentType: "application/json", body: new TextEncoder().encode("{oops") });
    expect(await s.fetchFundingRates("BTC-USD-PERP")).toEqual({ status: "FAILED", reason: "JSON_INVALID" });
  });

  it("maps timeouts and network errors", async () => {
    expect(await source(Object.assign(new Error("t"), { code: "TIMEOUT" })).source.fetchFundingRates("BTC-USD-PERP")).toEqual({ status: "FAILED", reason: "TIMEOUT" });
    expect(await source(new Error("boom")).source.fetchFundingRates("BTC-USD-PERP")).toEqual({ status: "FAILED", reason: "NETWORK_ERROR" });
  });

  it("waits at least one second between calls", async () => {
    let clock = 5_000;
    const { sleep, source: s } = source(json({ candles: [] }), () => clock);
    await s.fetchFundingRates("BTC-USD-PERP");
    clock += 200;
    await s.fetchFundingRates("ETH-USD-PERP");
    expect(sleep).toHaveBeenCalledWith(800);
  });

  it("refuses unknown instruments and bad windows", async () => {
    const { source: s } = source(json({}));
    await expect(s.fetchFundingRates("XRP-USD-PERP" as never)).rejects.toThrow(/UNKNOWN_INSTRUMENT/);
    await expect(s.fetchMarkCandles("BTC-USD-PERP", 10, 5)).rejects.toThrow(/WINDOW_INVALID/);
  });
});
