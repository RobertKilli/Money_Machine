import { describe, expect, it } from "vitest";
import { runFuturesShadowTick } from "@/application/futures/run-futures-shadow-tick";
import type { StoredMarkBar } from "@/application/futures/kraken-perp-parser";
import type { PredictionMode, ShadowStore, ShadowStoreSession, StoredPrediction } from "@/application/futures/shadow-store";
import type { ScoredPrediction } from "@/domain/futures/directional-scoring";
import type { FundingEvent } from "@/domain/futures/mark-bars";
import type { DirectionalInstrumentId } from "@/domain/futures/policies";
import type { KrakenPerpFetchResult, KrakenPerpSource } from "@/infrastructure/futures/kraken-perp-transport";

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 1);

class MemoryStore implements ShadowStore {
  bars = new Map<string, StoredMarkBar>();
  funding = new Map<string, FundingEvent>();
  predictions = new Map<string, StoredPrediction>();
  scores = new Map<string, ScoredPrediction>();
  predictionsV2 = new Map<string, StoredPrediction>();
  scoresV2 = new Map<string, ScoredPrediction>();
  runs: { id: string; outcome?: string }[] = [];
  failV2 = false;
  failV3 = false;

  async runExclusive<T>(fn: (session: ShadowStoreSession) => Promise<T>): Promise<T> {
    const snapshot = { bars: new Map(this.bars), funding: new Map(this.funding), predictions: new Map(this.predictions), scores: new Map(this.scores), predictionsV2: new Map(this.predictionsV2), scoresV2: new Map(this.scoresV2) };
    try {
      return await fn(this.session());
    } catch (error) {
      Object.assign(this, snapshot); // roll back like a transaction
      throw error;
    }
  }

  private session(): ShadowStoreSession {
    const key = (instrumentId: string, time: number) => `${instrumentId}|${time}`;
    const session: ShadowStoreSession = {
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
      insertPrediction: async (prediction, mode, _runId, observedAt) => {
        const id = key(prediction.instrumentId, prediction.decisionBarCloseTime!);
        if (this.predictions.has(id)) throw new Error("duplicate key");
        this.predictions.set(id, { prediction, mode, observedAt });
      },
      unscoredPredictions: async (instrumentId): Promise<readonly StoredPrediction[]> => [...this.predictions.entries()]
        .filter(([id, item]) => item.prediction.instrumentId === instrumentId && !this.scores.has(id)).map(([, item]) => item),
      insertScore: async (scored) => { this.scores.set(key(scored.prediction.instrumentId, scored.prediction.decisionBarCloseTime!), scored); },
      predictedCloseTimesV2: async (instrumentId, since) => new Set([...this.predictionsV2.values()]
        .filter((item) => item.prediction.instrumentId === instrumentId && item.prediction.decisionBarCloseTime! >= since)
        .map((item) => item.prediction.decisionBarCloseTime!)),
      insertPredictionV2: async (prediction, _runId, observedAt) => {
        if (this.failV2) throw new Error("V2_STORE_DOWN: connect secret-host");
        const id = key(prediction.instrumentId, prediction.decisionBarCloseTime!);
        if (this.predictionsV2.has(id)) throw new Error("duplicate key");
        this.predictionsV2.set(id, { prediction, mode: "LIVE", observedAt });
      },
      unscoredPredictionsV2: async (instrumentId): Promise<readonly StoredPrediction[]> => [...this.predictionsV2.entries()]
        .filter(([id, item]) => item.prediction.instrumentId === instrumentId && !this.scoresV2.has(id)).map(([, item]) => item),
      insertScoreV2: async (scored) => { this.scoresV2.set(key(scored.prediction.instrumentId, scored.prediction.decisionBarCloseTime!), scored); },
    };
    return this.failV3 ? Object.assign(session, {
      directionalSignalV3Phase: async () => { throw new Error("V3_STORE_DOWN"); },
      loadDirectionalSignalV3WarmupBars: async () => [],
      appendDirectionalSignalV3Accounting: async () => undefined,
      setDirectionalSignalV3Verdict: async () => undefined,
    }) : session;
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

/** Minute mark opens: $50,000.00 plus one cent per minute since T0, unless `missing`. */
const minuteOpenAtoms = (time: number) => 5_000_000n + BigInt((time - T0) / 60_000);
function minuteJson(fromSeconds: number, toSeconds: number, missing: (time: number) => boolean) {
  const candles = [];
  for (let t = fromSeconds * 1000; t < toSeconds * 1000; t += 60_000) {
    if (!missing(t)) candles.push({ time: t, open: (Number(minuteOpenAtoms(t)) / 100).toFixed(2), high: "0", low: "0", close: "0", volume: "0" });
  }
  return { candles, more_candles: false };
}

function fakeSource(perInstrument: Partial<Record<DirectionalInstrumentId, { candles?: unknown; candlesFailed?: boolean; missingMinute?: (time: number) => boolean }>>, now: () => number): KrakenPerpSource {
  const ok = (json: unknown): KrakenPerpFetchResult => ({ status: "OK", json, fetchedAt: now() });
  return {
    fetchMarkCandles: async (instrumentId) => {
      const config = perInstrument[instrumentId];
      if (!config || config.candlesFailed) return { status: "FAILED", reason: "HTTP_STATUS" };
      return ok(config.candles);
    },
    fetchFundingRates: async () => ok({ result: "success", rates: [] }),
    fetchMinuteMarks: async (instrumentId, from, to) => ok(minuteJson(from, to, perInstrument[instrumentId]?.missingMinute ?? (() => false))),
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
    expect(store.count("BTC-USD-PERP", "LIVE")).toBe(1); // only the newest bar is a live decision
    expect(store.scores.size).toBe(20); // exits available for bars 48..67
  });

  it("adds exactly one LIVE prediction an hour later and nothing on a repeat", async () => {
    const store = new MemoryStore();
    await tick(store, firstNow, { "BTC-USD-PERP": { candles: candlesJson(73) } });
    await tick(store, firstNow + H, { "BTC-USD-PERP": { candles: candlesJson(74) } });
    expect(store.count("BTC-USD-PERP")).toBe(25);
    expect(store.count("BTC-USD-PERP", "LIVE")).toBe(2);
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

  it("stamps LIVE predictions with the time they were made and BACKFILL ones with none", async () => {
    const store = new MemoryStore();
    await tick(store, firstNow, { "BTC-USD-PERP": { candles: candlesJson(73) } });
    const items = [...store.predictions.values()];
    expect(items.filter((item) => item.mode === "LIVE").every((item) => item.observedAt === firstNow)).toBe(true);
    expect(items.filter((item) => item.mode === "BACKFILL").every((item) => item.observedAt === null)).toBe(true);
    expect([...store.scores.values()].every((scored) => scored.observed === undefined)).toBe(true); // backfill = bar-close replay
  });

  it("scores LIVE predictions from the observed entry minute to the mark 4 hours later", async () => {
    const store = new MemoryStore();
    await tick(store, firstNow, { "BTC-USD-PERP": { candles: candlesJson(73) } });
    const later = firstNow + 4 * H + 2 * 60_000;
    await tick(store, later - 2 * 60_000, { "BTC-USD-PERP": { candles: candlesJson(77) } }); // exit minute not settled yet
    expect([...store.scores.values()].filter((scored) => scored.observed).length).toBe(0);
    await tick(store, later, { "BTC-USD-PERP": { candles: candlesJson(77) } });
    const observed = [...store.scores.values()].filter((scored) => scored.observed);
    expect(observed.length).toBe(1);
    for (const scored of observed) {
      expect(scored.observed).toMatchObject({ observedAt: firstNow, entryTime: firstNow, entryPriceAtoms: minuteOpenAtoms(firstNow), exitTime: firstNow + 4 * H, exitPriceAtoms: minuteOpenAtoms(firstNow + 4 * H) });
    }
  });

  it("leaves a LIVE prediction pending when Kraken has no candle for its minute", async () => {
    const store = new MemoryStore();
    await tick(store, firstNow, { "BTC-USD-PERP": { candles: candlesJson(73) } });
    const report = await tick(store, firstNow + 5 * H, { "BTC-USD-PERP": { candles: candlesJson(78), missingMinute: (t) => t === firstNow } });
    expect([...store.scores.values()].filter((scored) => scored.observed).length).toBe(0);
    expect(report.instruments["BTC-USD-PERP"].status).toContain(":MINUTE_MISSING_1");
  });

  it("stops asking for a missing minute two days after the exit and reports it as unscorable", async () => {
    const store = new MemoryStore();
    await tick(store, firstNow, { "BTC-USD-PERP": { candles: candlesJson(73) } });
    const fetched: number[] = [];
    const now = firstNow + 4 * H + 49 * H;
    const source = fakeSource({ "BTC-USD-PERP": { candles: candlesJson(126), missingMinute: () => true } }, () => now);
    const counting = { ...source, fetchMinuteMarks: async (...args: Parameters<typeof source.fetchMinuteMarks>) => { fetched.push(args[1]); return source.fetchMinuteMarks(...args); } };
    const report = await runFuturesShadowTick({ source: counting, store, now: () => now, instruments: ["BTC-USD-PERP"] });
    expect(fetched).not.toContain(firstNow / 1000);
    expect(report.instruments["BTC-USD-PERP"].status).toContain(":MINUTE_UNSCORABLE_1");
  });

  it("reports a failed fetch without writing for that instrument", async () => {
    const store = new MemoryStore();
    const report = await tick(store, firstNow, { "BTC-USD-PERP": { candlesFailed: true } });
    expect(report.outcome).toBe("FAILED");
    expect(report.instruments["BTC-USD-PERP"].status).toBe("FETCH_FAILED:HTTP_STATUS");
    expect(store.bars.size).toBe(0);
    expect(store.runs.at(-1)?.outcome).toBe("FAILED");
  });

  describe("directional-signal/v2 phase", () => {
    // 110 candles: bars 0..108 are closed at T0 + 108 h + 30 min + 1 h; hour 109 is still open.
    const v2Now = T0 + 109 * H + 30 * 60_000;

    it("predicts the newest live bar with a 24-hour horizon next to v1, and only with 97 contiguous bars", async () => {
      const store = new MemoryStore();
      const report = await tick(store, v2Now, { "BTC-USD-PERP": { candles: candlesJson(110) } });
      expect(report.outcome).toBe("OK");
      expect(store.predictionsV2.size).toBe(1);
      const [item] = [...store.predictionsV2.values()];
      expect(item.prediction.version).toBe("directional-signal/v2");
      expect(item.prediction.horizonBars).toBe(24);
      expect(item.observedAt).toBe(v2Now);
      expect(store.count("BTC-USD-PERP", "LIVE")).toBe(1); // v1 unchanged
      const thin = new MemoryStore();
      await tick(thin, firstNow, { "BTC-USD-PERP": { candles: candlesJson(73) } });
      expect(thin.predictionsV2.size).toBe(0);
      expect(thin.count("BTC-USD-PERP")).toBe(24);
    });

    it("adds nothing on a repeat tick and one more an hour later", async () => {
      const store = new MemoryStore();
      await tick(store, v2Now, { "BTC-USD-PERP": { candles: candlesJson(110) } });
      await tick(store, v2Now, { "BTC-USD-PERP": { candles: candlesJson(110) } });
      expect(store.predictionsV2.size).toBe(1);
      await tick(store, v2Now + H, { "BTC-USD-PERP": { candles: candlesJson(111) } });
      expect(store.predictionsV2.size).toBe(2);
    });

    it("scores a v2 prediction from observed minute marks only after its 24-hour exit minute has settled", async () => {
      const store = new MemoryStore();
      await tick(store, v2Now, { "BTC-USD-PERP": { candles: candlesJson(110) } });
      await tick(store, v2Now + 23 * H, { "BTC-USD-PERP": { candles: candlesJson(133) } });
      expect(store.scoresV2.size).toBe(0);
      await tick(store, v2Now + 25 * H, { "BTC-USD-PERP": { candles: candlesJson(135) } });
      expect(store.scoresV2.size).toBe(1);
      const [scored] = [...store.scoresV2.values()];
      expect(scored.observed?.exitTime).toBe(scored.observed!.entryTime + 24 * H);
      expect(scored.netBps).toBe(scored.grossBps! - scored.costBps! - scored.fundingBps!);
    });

    it("never lets a v2 failure change v1's outcome or data, and keeps raw error text out of the status", async () => {
      const store = new MemoryStore();
      store.failV2 = true;
      const report = await tick(store, v2Now, { "BTC-USD-PERP": { candles: candlesJson(110) } });
      expect(report.outcome).toBe("OK");
      expect(store.count("BTC-USD-PERP", "LIVE")).toBe(1);
      expect(report.instruments["BTC-USD-PERP"].status).toMatch(/^OK.*:V2_FAILED_V2_STORE_DOWN$/);
      expect(report.instruments["BTC-USD-PERP"].status).not.toMatch(/secret-host/);
      expect(store.predictionsV2.size).toBe(0);
    });

    it("keeps v1 and v2 successful when v3 storage fails", async () => {
      const store = new MemoryStore();
      store.failV3 = true;
      const report = await tick(store, v2Now, { "BTC-USD-PERP": { candles: candlesJson(110) } });
      expect(report.outcome).toBe("OK");
      expect(store.count("BTC-USD-PERP", "LIVE")).toBe(1);
      expect(store.predictionsV2.size).toBeGreaterThan(0);
      expect(report.instruments["BTC-USD-PERP"].status).toContain(":V3_FAILED_V3_STORE_DOWN");
    });
  });
});
