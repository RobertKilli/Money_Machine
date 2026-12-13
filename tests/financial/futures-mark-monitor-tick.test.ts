import { describe, expect, it } from "vitest";
import { runMarkMonitorTick, type MarkFetchResult, type MarkMonitorDeps, type MarkTick } from "@/application/futures/run-mark-monitor-tick";

const MIN = 60_000;
const NOW = Date.UTC(2026, 11, 13, 12, 0, 30);
const open = (h: number, m: number) => Date.UTC(2026, 11, 13, h, m);
const candle = (time: number, price = "47547.162814597") => ({ time, open: price, high: price, low: price, close: price, volume: "0" });
/** The ten closed minutes 11:50..11:59 plus the still-open 12:00 minute. */
const fullWindow = () => [...Array.from({ length: 10 }, (_, i) => candle(open(11, 50) + i * MIN)), candle(open(12, 0))];

interface Harness { deps: MarkMonitorDeps; fetchCalls: { id: string; from: number; to: number }[]; inserted: MarkTick[][] }
function harness(responses: Record<string, MarkFetchResult>, opts: { failInsertFor?: string } = {}): Harness {
  const fetchCalls: Harness["fetchCalls"] = [];
  const inserted: MarkTick[][] = [];
  return {
    fetchCalls, inserted,
    deps: {
      now: () => NOW,
      async fetchMinuteMarks(id, from, to) { fetchCalls.push({ id, from, to }); return responses[id]; },
      async insertTicks(ticks) {
        if (opts.failInsertFor && ticks.some((t) => t.instrumentId === opts.failInsertFor)) throw new Error("password=secret host=db.internal");
        inserted.push([...ticks]);
        return ticks.length;
      },
    },
  };
}
const ok = (candles: unknown[]): MarkFetchResult => ({ status: "OK", json: { candles, more_candles: false }, fetchedAt: NOW });
const bothOk = () => ({ "BTC-USD-PERP": ok(fullWindow()), "ETH-USD-PERP": ok(fullWindow()) });

describe("runMarkMonitorTick", () => {
  it("stores closed minutes exactly and never the open minute", async () => {
    const h = harness(bothOk());
    const result = await runMarkMonitorTick(h.deps);
    expect(result.outcome).toBe("OK");
    const btc = h.inserted.find((ticks) => ticks[0].instrumentId === "BTC-USD-PERP")!;
    expect(btc).toHaveLength(10);
    expect(btc[0]).toEqual({ instrumentId: "BTC-USD-PERP", minuteOpenTime: open(11, 50), priceAtoms: 4754716n, priceScale: 2 });
    expect(btc.some((t) => t.minuteOpenTime === open(12, 0))).toBe(false);
    expect(result.instruments["BTC-USD-PERP"]).toEqual({ status: "OK", fetched: 10, inserted: 10, invalid: [], missingMinutes: 0 });
  });

  it("skips the open minute and absent minutes", async () => {
    const candles = fullWindow().filter((c) => c.time !== open(11, 55) && c.time !== open(11, 56));
    const h = harness({ ...bothOk(), "BTC-USD-PERP": ok(candles) });
    const result = await runMarkMonitorTick(h.deps);
    const btc = h.inserted.find((ticks) => ticks[0].instrumentId === "BTC-USD-PERP")!;
    expect(btc.map((t) => t.minuteOpenTime)).not.toContain(open(11, 55));
    expect(btc).toHaveLength(8);
    expect(result.instruments["BTC-USD-PERP"]).toMatchObject({ status: "OK", fetched: 8, missingMinutes: 2 });
  });

  it("reports invalid minutes without storing them", async () => {
    const candles = [...fullWindow().filter((c) => c.time !== open(11, 58)), candle(open(11, 57)), candle(open(11, 58), "0")];
    const h = harness({ ...bothOk(), "BTC-USD-PERP": ok(candles) });
    const result = await runMarkMonitorTick(h.deps);
    const btc = h.inserted.find((ticks) => ticks[0].instrumentId === "BTC-USD-PERP")!;
    expect(btc.map((t) => t.minuteOpenTime)).not.toContain(open(11, 57));
    expect(btc.map((t) => t.minuteOpenTime)).not.toContain(open(11, 58));
    expect(result.instruments["BTC-USD-PERP"].invalid).toEqual(["MINUTE_DUPLICATE", "MINUTE_PRICE_INVALID"]);
    expect(result.instruments["BTC-USD-PERP"].fetched).toBe(8);
  });

  it("one failing instrument does not stop the other", async () => {
    const h = harness({ ...bothOk(), "ETH-USD-PERP": { status: "FAILED", reason: "HTTP_STATUS" } });
    const result = await runMarkMonitorTick(h.deps);
    expect(result.outcome).toBe("PARTIAL");
    expect(result.instruments["ETH-USD-PERP"]).toEqual({ status: "FAILED", fetched: 0, inserted: 0, invalid: [], missingMinutes: 10, reason: "HTTP_STATUS" });
    expect(result.instruments["BTC-USD-PERP"].inserted).toBe(10);
  });

  it("all instruments failing is FAILED", async () => {
    const failed: MarkFetchResult = { status: "FAILED", reason: "TIMEOUT" };
    const result = await runMarkMonitorTick(harness({ "BTC-USD-PERP": failed, "ETH-USD-PERP": failed }).deps);
    expect(result.outcome).toBe("FAILED");
  });

  it("asks Kraken for one window of the ten closed minutes per instrument", async () => {
    const h = harness(bothOk());
    await runMarkMonitorTick(h.deps);
    expect(h.fetchCalls).toEqual([
      { id: "BTC-USD-PERP", from: open(11, 50) / 1000, to: Math.floor(NOW / 1000) },
      { id: "ETH-USD-PERP", from: open(11, 50) / 1000, to: Math.floor(NOW / 1000) },
    ]);
  });

  it("a storage error fails that instrument with a fixed code and no raw text", async () => {
    const h = harness(bothOk(), { failInsertFor: "ETH-USD-PERP" });
    const result = await runMarkMonitorTick(h.deps);
    expect(result.outcome).toBe("PARTIAL");
    expect(result.instruments["ETH-USD-PERP"]).toMatchObject({ status: "FAILED", inserted: 0, reason: "STORE_ERROR" });
    expect(JSON.stringify(result)).not.toContain("secret");
  });
});
