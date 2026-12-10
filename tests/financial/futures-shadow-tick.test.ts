import { describe, expect, it } from "vitest";
import { runFuturesShadowTick } from "@/application/futures/run-futures-shadow-tick";
import type { StoredMarkBar } from "@/application/futures/kraken-perp-parser";
import type { PredictionMode, ShadowStore, ShadowStoreSession, StoredPrediction } from "@/application/futures/shadow-store";
import type { ScoredPrediction } from "@/domain/futures/directional-scoring";
import type { DirectionalPrediction } from "@/domain/futures/directional-signal";
import type { FundingEvent } from "@/domain/futures/mark-bars";
import type { DirectionalInstrumentId } from "@/domain/futures/policies";
import type { KrakenPerpFetchResult, KrakenPerpSource } from "@/infrastructure/futures/kraken-perp-transport";

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 1);

class MemoryStore implements ShadowStore {
  bars = new Map<string, StoredMarkBar>();
  funding = new Map<string, FundingEvent>();
  predictions = new Map<string, { prediction: DirectionalPrediction; mode: PredictionMode }>();
  scores = new Map<string, ScoredPrediction>();
  runs: { id: string; outcome?: string }[] = [];

  async runExclusive<T>(fn: (session: ShadowStoreSession) => Promise<T>): Promise<T> {
    const snapshot = { bars: new Map(this.bars), funding: new Map(this.funding), predictions: new Map(this.predictions), scores: new Map(this.scores) };
    try {
      return await fn(this.session());
    } catch (error) {
      Object.assign(this, snapshot); // roll back like a transaction
      throw error;
    }
  }

  private session(): ShadowStoreSession {
    const key = (instrumentId: string, time: number) => `${instrumentId}|${time}`;
    return {
      startRun: async () => { const id = `run-${this.runs.length + 1}`; this.runs.push({ id }); return id; },
      finishRun: async (runId, outcome) => { this.runs.find((run) => run.id === runId)!.outcome = outcome; },
      insertBars: async (bars) => {
        let inserted = 0;
        for (const bar of bars) {
          const existing = this.bars.get(key(bar.instrumentId, bar.openTime));
          if (!existing) { this.bars.set(key(bar.instrumentId, bar.openTime), bar); inserted += 1; }
          else if (existing.closePriceAtoms !== bar.closePriceAtoms) throw new Error("MARKET_DATA_REVISION");
        }
        return inserted;
      },
      insertFunding: async (events) => {
        let inserted = 0;
        for (const event of events) {
          const existing = this.funding.get(key(event.instrumentId, event.fundingTime));
          if (!existing) { this.funding.set(key(event.instrumentId, event.fundingTime), event); inserted += 1; }
          else if (existing.ratePpm !== event.ratePpm) throw new Error("MARKET_DATA_REVISION");
        }
        return inserted;
      },
      loadBars: async (instrumentId, since) => [...this.bars.values()].filter((bar) => bar.instrumentId === instrumentId && bar.openTime >= since).sort((a, b) => a.openTime - b.openTime),
      loadFunding: async (instrumentId, since) => [...this.funding.values()].filter((event) => event.instrumentId === instrumentId && event.fundingTime >= since),
      predictedCloseTimes: async (instrumentId, since) => new Set([...this.predictions.values()]
        .filter((item) => item.prediction.instrumentId === instrumentId && item.prediction.decisionBarCloseTime! >= since)
        .map((item) => item.prediction.decisionBarCloseTime!)),
      insertPrediction: async (prediction, mode) => {
        const id = key(prediction.instrumentId, prediction.decisionBarCloseTime!);
        if (this.predictions.has(id)) throw new Error("duplicate key");
        this.predictions.set(id, { prediction, mode });
      },
      unscoredPredictions: async (instrumentId): Promise<readonly StoredPrediction[]> => [...this.predictions.entries()]
        .filter(([id, item]) => item.prediction.instrumentId === instrumentId && !this.scores.has(id)).map(([, item]) => item),
      insertScore: async (scored) => { this.scores.set(key(scored.prediction.instrumentId, scored.prediction.decisionBarCloseTime!), scored); },
    };
  }

  count(instrumentId: string, mode?: PredictionMode) {
    return [...this.predictions.values()].filter((item) => item.prediction.instrumentId === instrumentId && (!mode || item.mode === mode)).length;
  }
}

/** Kraken-shaped candles: one per hour from T0, rising 5 bps per hour; `overrides` replaces closes by hour index. */
function candlesJson(hours: number, options: { skip?: number[]; overrides?: Record<number, string> } = {}) {
  const candles = [];
  let price = 100_000;
  for (let i = 0; i < hours; i += 1) {
    if (!options.skip?.includes(i)) candles.push({ time: T0 + i * H, open: "0", high: "0", low: "0", close: options.overrides?.[i] ?? price.toFixed(2), volume: 1 });
    price *= 1.0005;
  }
  return { candles, more_candles: false };
}

function fakeSource(perInstrument: Partial<Record<DirectionalInstrumentId, { candles?: unknown; candlesFailed?: boolean }>>, now: () => number): KrakenPerpSource {
  const ok = (json: unknown): KrakenPerpFetchResult => ({ status: "OK", json, fetchedAt: now() });
  return {
    fetchMarkCandles: async (instrumentId) => {
      const config = perInstrument[instrumentId];
      if (!config || config.candlesFailed) return { status: "FAILED", reason: "HTTP_STATUS" };
      return ok(config.candles);
    },
    fetchFundingRates: async () => ok({ result: "success", rates: [] }),
  };
}

async function tick(store: MemoryStore, now: number, perInstrument: Parameters<typeof fakeSource>[0], instruments: DirectionalInstrumentId[] = ["BTC-USD-PERP"]) {
  return runFuturesShadowTick({ source: fakeSource(perInstrument, () => now), store, now: () => now, instruments });
}

describe("runFuturesShadowTick", () => {
  // 73 candles: hours 0..71 are closed at 72h + 30 min, hour 72 is still open.
  const firstNow = T0 + 72 * H + 30 * 60_000;

  it("backfills the first run, marks only recently closed bars LIVE and never stores the open candle", async () => {
    const store = new MemoryStore();
    const report = await tick(store, firstNow, { "BTC-USD-PERP": { candles: candlesJson(73) } });
    expect(report.outcome).toBe("OK");
    expect(store.bars.size).toBe(72);
    expect(store.count("BTC-USD-PERP")).toBe(24); // bars 48..71
    expect(store.count("BTC-USD-PERP", "LIVE")).toBe(2); // closed within 2 hours of the fetch
    expect(store.scores.size).toBe(20); // exits available for bars 48..67
  });

  it("adds exactly one LIVE prediction an hour later and nothing on a repeat", async () => {
    const store = new MemoryStore();
    await tick(store, firstNow, { "BTC-USD-PERP": { candles: candlesJson(73) } });
    await tick(store, firstNow + H, { "BTC-USD-PERP": { candles: candlesJson(74) } });
    expect(store.count("BTC-USD-PERP")).toBe(25);
    expect(store.count("BTC-USD-PERP", "LIVE")).toBe(3);
    const before = { bars: store.bars.size, predictions: store.predictions.size, scores: store.scores.size };
    await tick(store, firstNow + H, { "BTC-USD-PERP": { candles: candlesJson(74) } });
    expect({ bars: store.bars.size, predictions: store.predictions.size, scores: store.scores.size }).toEqual(before);
  });

  it("makes no prediction across a missing hour", async () => {
    const store = new MemoryStore();
    await tick(store, firstNow, { "BTC-USD-PERP": { candles: candlesJson(73, { skip: [60] }) } });
    expect(store.count("BTC-USD-PERP")).toBe(0); // only 11 contiguous bars after the gap
  });

  it("stops an instrument on a revised bar and keeps the other one", async () => {
    const store = new MemoryStore();
    const both: DirectionalInstrumentId[] = ["BTC-USD-PERP", "ETH-USD-PERP"];
    await tick(store, firstNow, { "BTC-USD-PERP": { candles: candlesJson(73) }, "ETH-USD-PERP": { candles: candlesJson(73) } }, both);
    const btcBefore = store.count("BTC-USD-PERP");
    const report = await tick(store, firstNow + H, {
      "BTC-USD-PERP": { candles: candlesJson(74, { overrides: { 10: "1.00" } }) },
      "ETH-USD-PERP": { candles: candlesJson(74) },
    }, both);
    expect(report.outcome).toBe("PARTIAL");
    expect(report.instruments["BTC-USD-PERP"].status).toMatch(/MARKET_DATA_REVISION/);
    expect(store.count("BTC-USD-PERP")).toBe(btcBefore);
    expect(store.count("ETH-USD-PERP")).toBe(25);
  });

  it("does not count predictions as LIVE when a missing hour arrives late and reconnects the series", async () => {
    const store = new MemoryStore();
    await tick(store, firstNow, { "BTC-USD-PERP": { candles: candlesJson(73, { skip: [60] }) } });
    expect(store.count("BTC-USD-PERP")).toBe(0);
    await tick(store, firstNow + H, { "BTC-USD-PERP": { candles: candlesJson(74) } });
    expect(store.count("BTC-USD-PERP")).toBe(25);
    expect(store.count("BTC-USD-PERP", "LIVE")).toBe(1); // only the bar that closed just now
  });

  it("keeps raw store error text out of the run status", async () => {
    const store = new MemoryStore();
    const original = store.runExclusive.bind(store);
    let calls = 0;
    store.runExclusive = (async (fn: never) => {
      calls += 1;
      if (calls === 2) throw new Error("connect ECONNREFUSED db.internal-host user=secret");
      return original(fn);
    }) as typeof store.runExclusive;
    const report = await tick(store, firstNow, { "BTC-USD-PERP": { candles: candlesJson(73) } });
    expect(report.instruments["BTC-USD-PERP"].status).toBe("STORE_FAILED:UNKNOWN");
  });

  it("reports a failed fetch without writing for that instrument", async () => {
    const store = new MemoryStore();
    const report = await tick(store, firstNow, { "BTC-USD-PERP": { candlesFailed: true } });
    expect(report.outcome).toBe("FAILED");
    expect(report.instruments["BTC-USD-PERP"].status).toBe("FETCH_FAILED:HTTP_STATUS");
    expect(store.bars.size).toBe(0);
    expect(store.runs.at(-1)?.outcome).toBe("FAILED");
  });
});
