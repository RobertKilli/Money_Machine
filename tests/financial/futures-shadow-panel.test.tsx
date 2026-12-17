import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { FuturesShadowInstrumentView, FuturesShadowScoreboardView, FuturesShadowStatusReadModel } from "@/application/futures/futures-shadow-status";
import { FuturesShadowPanelView, gateProgress, newbieSentence } from "@/components/futures-shadow-panel";

const mocks = vi.hoisted(() => ({ getCurrentUser: vi.fn(), getPerpMarketRepository: vi.fn() }));
vi.mock("@/lib/auth/current-user", () => ({ getCurrentUser: mocks.getCurrentUser }));
vi.mock("@/infrastructure/postgres/perp-market-repository", () => ({ getPerpMarketRepository: mocks.getPerpMarketRepository }));
import { GET } from "@/app/api/dashboard/futures-shadow/route";

const emptyBoard: FuturesShadowScoreboardView = {
  total: 0, pending: 0, scoredDirectional: 0, hits: 0, hitRateBps: null, sumNetBps: "0", netExpectancyBps: null, maxDrawdownBps: "0", gateMinimum: 300, gateCriteriaMet: false,
};

const empty: FuturesShadowStatusReadModel = {
  mode: "SHADOW", generatedAt: "2026-12-10T12:00:00.000Z", lastRun: null, markMonitor: [],
  instruments: ["BTC-USD-PERP", "ETH-USD-PERP"].map((instrumentId) => ({
    instrumentId, latestMark: null, freshness: "NONE", latestPrediction: null, recent: [], scoreboardLive: emptyBoard, scoreboardAll: emptyBoard,
  })),
};

const prediction = {
  decisionBarCloseTime: "2026-12-10T11:00:00.000Z", direction: "LONG" as const, reasonCode: "TREND_UP_CONFIRMED", mode: "LIVE" as const, horizonBars: 4,
  trendBps: "35", momentumBps: "80", meanAbsReturnBps: "12", inputHash: "abc123",
  scoringBasis: "OBSERVED_MINUTE" as const, decisionDelayMs: "492345",
  score: { grossBps: "40", costBps: "26", fundingBps: "1", netBps: "13", hit: true },
};
const btc: FuturesShadowInstrumentView = {
  instrumentId: "BTC-USD-PERP",
  latestMark: { priceAtoms: "9876543", priceScale: 2, openTime: "2026-12-10T10:00:00.000Z", closeTime: "2026-12-10T11:00:00.000Z", fetchedAt: "2026-12-10T11:07:00.000Z" },
  freshness: "FRESH", latestPrediction: prediction, recent: [prediction],
  scoreboardLive: { ...emptyBoard, total: 40, scoredDirectional: 12, hits: 7, hitRateBps: "5833", sumNetBps: "120", netExpectancyBps: "10", maxDrawdownBps: "45" },
  scoreboardAll: { ...emptyBoard, total: 140, scoredDirectional: 60, hits: 31, hitRateBps: "5166", sumNetBps: "200", netExpectancyBps: "3", maxDrawdownBps: "90" },
};
const full: FuturesShadowStatusReadModel = {
  v3: { status: "ACTIVE", activationTime: "2026-12-17T17:00:00.000Z", warmupPlanSha256: "a".repeat(64), warmupRowCount: 2904,
    firstForwardFillTime: null, fixedCapitalAtoms: null, weekly: [{ weekStart: "2026-12-14T00:00:00.000Z", strategy: "T1",
      meanExposurePercentMicro: "100000000", maximumExposurePercentMicro: "110000000", maximumDrawdownScaled: "5000000" }] },
  ...empty,
  lastRun: { startedAt: "2026-12-10T11:07:00.000Z", finishedAt: "2026-12-10T11:07:05.000Z", outcome: "OK" },
  instruments: [btc, empty.instruments[1]],
};

describe("futures shadow panel", () => {
  it("renders the empty state in both views", () => {
    for (const view of ["NYBEGYNNER", "AVANSERT"] as const) {
      const html = renderToStaticMarkup(<FuturesShadowPanelView model={empty} view={view} />);
      expect(html).toContain("Ingen markedsdata ennå");
    }
  });

  it("explains the newbie view in plain words, says it is a simulation and that futures can lose fast, without bps", () => {
    const html = renderToStaticMarkup(<FuturesShadowPanelView model={full} view="NYBEGYNNER" />);
    expect(html).toContain("simulering");
    expect(html).toContain("Futures med giring kan tape penger svært raskt");
    expect(html).toContain("opp");
    expect(html).not.toContain("bps");
    expect(html).not.toContain("TREND_UP_CONFIRMED");
    expect(html).toContain("$98,765.43");
    expect(html).toContain("prisen da spådommen faktisk ble laget");
  });

  it("shows reason codes, bps and gate progress in the advanced view", () => {
    const html = renderToStaticMarkup(<FuturesShadowPanelView model={full} view="AVANSERT" />);
    expect(html).toContain("TREND_UP_CONFIRMED");
    expect(html).toContain("bps");
    expect(html).toContain("12 / 300");
    expect(html).toContain("8.2 min");
    expect(html).toContain("observed");
    expect(html).toContain("simulering");
    expect(html).toContain("BTC trend v3 · paper only");
    expect(html).toContain("Warm-up plan SHA-256");
    expect(html).toContain("Mean exposure");
  });

  it("keeps the helpers honest", () => {
    expect(gateProgress(btc.scoreboardLive)).toEqual({ scored: 12, minimum: 300, percent: 4 });
    expect(newbieSentence(btc)).toMatch(/opp/);
    expect(newbieSentence(empty.instruments[0])).toMatch(/ingen/i);
    expect(() => JSON.stringify(full)).not.toThrow();
  });

  it("does not present a stale prediction as current in the newbie view", () => {
    const stale = { ...full, instruments: [{ ...btc, freshness: "STALE" as const }, empty.instruments[1]] };
    const html = renderToStaticMarkup(<FuturesShadowPanelView model={stale} view="NYBEGYNNER" />);
    expect(html).toContain("Ingen fersk vurdering");
    expect(html).not.toContain("går opp");
    expect(html).toContain("Sist oppdatert");
  });

  it("refuses the API without a signed-in user", async () => {
    mocks.getCurrentUser.mockResolvedValueOnce(null);
    const response = await GET();
    expect(response.status).toBe(401);
    expect(response.headers.get("cache-control")).toContain("no-store");
    expect(mocks.getPerpMarketRepository).not.toHaveBeenCalled();
  });

  it("returns the status model to a signed-in user", async () => {
    mocks.getCurrentUser.mockResolvedValueOnce({ id: "u1" });
    mocks.getPerpMarketRepository.mockReturnValueOnce({ loadShadowStatus: async () => full });
    const response = await GET();
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(full);
  });
});

describe("mark monitor health line", () => {
  const withHealth = (markMonitor: FuturesShadowStatusReadModel["markMonitor"]): FuturesShadowStatusReadModel => ({ ...full, markMonitor });

  it("shows a FRESH instrument with its age and missing minutes in the advanced view", () => {
    const html = renderToStaticMarkup(<FuturesShadowPanelView model={withHealth([{ instrumentId: "BTC-USD-PERP", status: "FRESH", ageSeconds: 74, missingMinutesLastHour: 0 }])} view="AVANSERT" />);
    expect(html).toContain("BTC-USD-PERP");
    expect(html).toContain("Minuttpris: FRESH, 74 s gammel, 0 minutter mangler siste time");
  });

  it("shows STALE plainly", () => {
    const html = renderToStaticMarkup(<FuturesShadowPanelView model={withHealth([{ instrumentId: "ETH-USD-PERP", status: "STALE", ageSeconds: 312, missingMinutesLastHour: 5 }])} view="AVANSERT" />);
    expect(html).toContain("Minuttpris: STALE, 312 s gammel, 5 minutter mangler siste time");
  });

  it("says there is no minute price yet, never FRESH, when there is no data", () => {
    const html = renderToStaticMarkup(<FuturesShadowPanelView model={withHealth([{ instrumentId: "BTC-USD-PERP", status: "NO_DATA", ageSeconds: null, missingMinutesLastHour: 60 }])} view="AVANSERT" />);
    expect(html).toContain("Ingen minuttpris ennå");
    expect(html).not.toContain("Minuttpris: FRESH");
  });

  it("does not show the line in the newbie view", () => {
    const html = renderToStaticMarkup(<FuturesShadowPanelView model={withHealth([{ instrumentId: "BTC-USD-PERP", status: "FRESH", ageSeconds: 10, missingMinutesLastHour: 0 }])} view="NYBEGYNNER" />);
    expect(html).not.toContain("Minuttpris");
    expect(html).not.toContain("Ingen minuttpris");
  });

  it("shows the v2 (24-hour) scoreboard with independent windows in the advanced view only, and renders without it", () => {
    const withV2: FuturesShadowStatusReadModel = {
      ...full,
      instruments: [{ ...btc, v2: { scoreboard: { ...emptyBoard, total: 9, pending: 4, scoredDirectional: 5, hits: 2, hitRateBps: "4000", sumNetBps: "-35", netExpectancyBps: "-7", maxDrawdownBps: "80" }, independentWindows: 2, horizonBars: 24, latestDirection: "SHORT", latestDecisionBarCloseTime: "2026-12-14T10:00:00.000Z" } }, empty.instruments[1]],
    };
    const advanced = renderToStaticMarkup(<FuturesShadowPanelView model={withV2} view="AVANSERT" />);
    expect(advanced).toContain("v2 (24 t hold)");
    expect(advanced).toContain("Uavhengige 24-timers vinduer");
    expect(advanced).toContain("2 uavhengige");
    expect(advanced).toContain("5 / 300");
    expect(advanced).toContain("ikke avkreftet");
    const newbie = renderToStaticMarkup(<FuturesShadowPanelView model={withV2} view="NYBEGYNNER" />);
    expect(newbie).not.toContain("v2 (24 t hold)");
    expect(renderToStaticMarkup(<FuturesShadowPanelView model={full} view="AVANSERT" />)).not.toContain("v2 (24 t hold)");
    const missingTables = { ...full, instruments: [{ ...btc, v2: null }, empty.instruments[1]] };
    expect(renderToStaticMarkup(<FuturesShadowPanelView model={missingTables} view="AVANSERT" />)).not.toContain("v2 (24 t hold)");
  });
});
