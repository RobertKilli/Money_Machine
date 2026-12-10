import { price } from "@/domain/financial/price";
import { scorePrediction } from "@/domain/futures/directional-scoring";
import { predictDirection } from "@/domain/futures/directional-signal";
import type { MarkBar } from "@/domain/futures/mark-bars";
import { BAR_INTERVAL_MS, DIRECTIONAL_SIGNAL_PARAMS, type DirectionalInstrumentId } from "@/domain/futures/policies";
import type { KrakenPerpSource } from "@/infrastructure/futures/kraken-perp-transport";
import { KRAKEN_CANDLE_SETTLE_MS, parseKrakenFundingRates, parseKrakenMarkCandles, type StoredMarkBar } from "./kraken-perp-parser";
import { LIVE_FETCH_WINDOW_MS, type PredictionMode, type ShadowRunOutcome, type ShadowStore } from "./shadow-store";

/** How far back each tick asks Kraken for candles. */
export const TICK_FETCH_WINDOW_MS = 72 * BAR_INTERVAL_MS;
/** How far back each tick reads stored bars and funding to predict and score. */
export const TICK_LOOKBACK_MS = 200 * BAR_INTERVAL_MS;

export interface TickInstrumentReport {
  readonly status: string;
  readonly barsInserted: number;
  readonly predictionsInserted: number;
  readonly scoresInserted: number;
}

export interface TickReport {
  readonly runId: string;
  readonly outcome: ShadowRunOutcome;
  readonly instruments: Readonly<Record<string, TickInstrumentReport>>;
}

export interface ShadowTickDeps {
  readonly source: KrakenPerpSource;
  readonly store: ShadowStore;
  readonly now: () => number;
  readonly instruments: readonly DirectionalInstrumentId[];
}

/** The longest run of hour-contiguous bars that ends at the latest bar (input sorted by openTime). */
function latestContiguousRun(bars: readonly StoredMarkBar[]): readonly StoredMarkBar[] {
  let start = bars.length - 1;
  while (start > 0 && bars[start - 1].closeTime === bars[start].openTime) start -= 1;
  return start < 0 ? [] : bars.slice(start);
}

/** A stored bar as the predictor sees it: available one settle period after it closed, as in live use. */
function toDecisionBar(bar: StoredMarkBar): MarkBar {
  return {
    instrumentId: bar.instrumentId,
    openTime: bar.openTime,
    closeTime: bar.closeTime,
    availableAt: bar.closeTime + KRAKEN_CANDLE_SETTLE_MS,
    close: price("USD", bar.closePriceAtoms, bar.priceScale),
  };
}

/** Only a leading UPPER_CASE code from our own errors; raw database text never reaches logs or the run row. */
function safeReason(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return /^([A-Z][A-Z0-9_]{2,79})(?::|$)/.exec(message)?.[1] ?? "UNKNOWN";
}

class InstrumentFailure extends Error {}

/**
 * One hourly shadow tick: fetch public Kraken mark candles and funding, store them,
 * predict each new closed bar and score predictions whose horizon has passed.
 * Network calls happen outside the store lock; each instrument writes in its own
 * exclusive session, so one instrument's failure leaves the others untouched.
 * Nothing here places, simulates or sizes an order.
 */
export async function runFuturesShadowTick(deps: ShadowTickDeps): Promise<TickReport> {
  const startedAt = deps.now();
  const runId = await deps.store.runExclusive((session) => session.startRun(startedAt));
  const reports: Record<string, TickInstrumentReport> = {};

  for (const instrumentId of deps.instruments) {
    reports[instrumentId] = await tickInstrument(deps, instrumentId, runId).catch((error: unknown) => ({
      status: error instanceof InstrumentFailure ? error.message : `STORE_FAILED:${safeReason(error)}`,
      barsInserted: 0,
      predictionsInserted: 0,
      scoresInserted: 0,
    }));
  }

  const okCount = Object.values(reports).filter((report) => report.status.startsWith("OK")).length;
  const outcome: ShadowRunOutcome = okCount === deps.instruments.length ? "OK" : okCount === 0 ? "FAILED" : "PARTIAL";
  const statuses = Object.fromEntries(Object.entries(reports).map(([id, report]) => [id, report.status]));
  await deps.store.runExclusive((session) => session.finishRun(runId, outcome, statuses, deps.now()));
  return Object.freeze({ runId, outcome, instruments: Object.freeze(reports) });
}

async function tickInstrument(deps: ShadowTickDeps, instrumentId: DirectionalInstrumentId, runId: string): Promise<TickInstrumentReport> {
  const fetchNow = deps.now();
  const candles = await deps.source.fetchMarkCandles(
    instrumentId,
    Math.floor((fetchNow - TICK_FETCH_WINDOW_MS) / 1000),
    Math.floor(fetchNow / 1000),
  );
  if (candles.status !== "OK") throw new InstrumentFailure(`FETCH_FAILED:${candles.reason}`);
  const parsedBars = parseKrakenMarkCandles(candles.json, { instrumentId, fetchedAt: candles.fetchedAt });
  if (parsedBars.status !== "OK") throw new InstrumentFailure(`PARSE_INVALID:${parsedBars.reason}`);

  // Funding is optional: without it, scoring charges the policy fallback for each hour.
  let fundingNote = "";
  const fundingFetch = await deps.source.fetchFundingRates(instrumentId);
  const parsedFunding = fundingFetch.status === "OK"
    ? parseKrakenFundingRates(fundingFetch.json, { instrumentId, fetchedAt: fundingFetch.fetchedAt })
    : null;
  if (fundingFetch.status !== "OK") fundingNote = `:FUNDING_FETCH_FAILED_${fundingFetch.reason}`;
  else if (parsedFunding && parsedFunding.status !== "OK") fundingNote = `:FUNDING_${parsedFunding.status}`;

  return deps.store.runExclusive(async (session) => {
    const barsInserted = await session.insertBars(parsedBars.bars, runId);
    if (parsedFunding?.status === "OK" && fundingFetch.status === "OK") {
      await session.insertFunding(parsedFunding.events, fundingFetch.fetchedAt);
    }

    const asOf = deps.now();
    const since = asOf - TICK_LOOKBACK_MS;
    const stored = [...(await session.loadBars(instrumentId, since))].sort((a, b) => a.openTime - b.openTime);
    const run = latestContiguousRun(stored);
    const decisionBars = run.map(toDecisionBar);
    const predicted = await session.predictedCloseTimes(instrumentId, since);

    let predictionsInserted = 0;
    let latestFetchInCut = Number.NEGATIVE_INFINITY;
    for (let index = 0; index < run.length; index += 1) {
      const bar = run[index];
      latestFetchInCut = Math.max(latestFetchInCut, bar.availableAt);
      if (index < DIRECTIONAL_SIGNAL_PARAMS.slowWindowBars || predicted.has(bar.closeTime)) continue;
      const prediction = predictDirection(decisionBars.slice(0, index + 1), bar.closeTime + KRAKEN_CANDLE_SETTLE_MS);
      // LIVE only when the prediction is made close to the bar's close and every bar it uses was
      // already stored when the decision bar arrived; a late-filled gap cannot feed the gate.
      const live = asOf - bar.closeTime <= LIVE_FETCH_WINDOW_MS
        && bar.availableAt - bar.closeTime <= LIVE_FETCH_WINDOW_MS
        && latestFetchInCut <= bar.availableAt;
      const mode: PredictionMode = live ? "LIVE" : "BACKFILL";
      await session.insertPrediction(prediction, mode, runId);
      predictionsInserted += 1;
    }

    const funding = await session.loadFunding(instrumentId, since);
    let scoresInserted = 0;
    for (const { prediction } of await session.unscoredPredictions(instrumentId)) {
      const scored = scorePrediction(prediction, decisionBars, funding, asOf);
      if (scored.status !== "SCORED") continue;
      await session.insertScore(scored);
      scoresInserted += 1;
    }

    return { status: `OK${fundingNote}`, barsInserted, predictionsInserted, scoresInserted };
  });
}
