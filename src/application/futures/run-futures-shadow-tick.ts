import { price } from "@/domain/financial/price";
import { observedEntryMinute, observedExitMinute, scoreObservedPrediction, scorePrediction, type MinuteMark } from "@/domain/futures/directional-scoring";
import { predictDirection } from "@/domain/futures/directional-signal";
import { runDirectionalSignalV3 } from "@/domain/futures/directional-signal-v3";
import type { V3ActivationApprovalState } from "@/domain/futures/btc-trend-v3-auto-activation";
import type { MarkBar } from "@/domain/futures/mark-bars";
import { BAR_INTERVAL_MS, DIRECTIONAL_SIGNAL_PARAMS, DIRECTIONAL_SIGNAL_V2, type DirectionalInstrumentId } from "@/domain/futures/policies";
import type { KrakenPerpSource } from "@/infrastructure/futures/kraken-perp-transport";
import { KRAKEN_CANDLE_SETTLE_MS, parseKrakenFundingRates, parseKrakenMarkCandles, parseKrakenMinuteMark, type StoredMarkBar } from "./kraken-perp-parser";
import { runV3AutoActivation } from "./v3-auto-activation";
import { LIVE_FETCH_WINDOW_MS, type PredictionMode, type ShadowRunOutcome, type ShadowStore, type StoredPrediction } from "./shadow-store";

/** How far back each tick asks Kraken for candles. */
export const TICK_FETCH_WINDOW_MS = 72 * BAR_INTERVAL_MS;
/** How far back each tick reads stored bars and funding to predict and score. */
export const TICK_LOOKBACK_MS = 200 * BAR_INTERVAL_MS;
/** Bounds the minute-mark requests per instrument per tick (two each) so a backlog cannot exhaust the job's time. */
export const MAX_OBSERVED_SCORES_PER_TICK = 6;
/** After this long past its exit minute, a prediction whose minute marks Kraken never published is no longer fetched. */
export const OBSERVED_MINUTE_GIVE_UP_MS = 48 * BAR_INTERVAL_MS;
const MINUTE_MS = 60_000;

export interface TickInstrumentReport {
  readonly status: string;
  readonly barsInserted: number;
  readonly predictionsInserted: number;
  readonly scoresInserted: number;
  /** directional-signal/v2 counts; absent when the v2 phase did not run. */
  readonly v2PredictionsInserted?: number;
  readonly v2ScoresInserted?: number;
  /** directional-signal/v3 rows; absent when the owner has not applied its migration. */
  readonly v3AccountingRowsInserted?: number;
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
  /** directional-signal/v3 amendment 2 owner approval, read from the repo's approval file; absent means no automatic activation. */
  readonly v3ActivationApproval?: V3ActivationApprovalState | null;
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
    // directional-signal/v2 runs only after v1 succeeded for this instrument, in its own sessions, and can never change
    // v1's status, outcome or data: its failure is a fixed-code note on the instrument status only.
    if (reports[instrumentId].status.startsWith("OK")) {
      const v1 = reports[instrumentId];
      reports[instrumentId] = await tickInstrumentV2(deps, instrumentId, runId).then(
        (v2) => ({ ...v1, status: `${v1.status}${v2.note}`, v2PredictionsInserted: v2.predictionsInserted, v2ScoresInserted: v2.scoresInserted }),
        (error: unknown) => ({ ...v1, status: `${v1.status}:V2_FAILED_${safeReason(error)}` }),
      );
    }
    if (instrumentId === "BTC-USD-PERP" && reports[instrumentId].status.startsWith("OK")) {
      const current = reports[instrumentId];
      // Amendment 2: only an owner-approved, still-DISABLED phase can be warmed up and activated here; it never throws
      // and only appends a fixed-code note, so v1/v2 results above are already final.
      const activationNote = await runV3AutoActivation({ source: deps.source, store: deps.store, now: deps.now, approval: deps.v3ActivationApproval, runId });
      const withActivation = { ...current, status: `${current.status}${activationNote}` };
      reports[instrumentId] = await tickInstrumentV3(deps).then((v3) => ({ ...withActivation,
        status: `${withActivation.status}${v3 ? `:V3_${v3.status}` : ""}`, ...(v3 ? { v3AccountingRowsInserted: v3.rowsInserted } : {}) }),
      (error: unknown) => ({ ...withActivation, status: `${withActivation.status}:V3_FAILED_${safeReason(error)}` }));
    }
  }

  const okCount = Object.values(reports).filter((report) => report.status.startsWith("OK")).length;
  const outcome: ShadowRunOutcome = okCount === deps.instruments.length ? "OK" : okCount === 0 ? "FAILED" : "PARTIAL";
  const statuses = Object.fromEntries(Object.entries(reports).map(([id, report]) => [id, report.status]));
  await deps.store.runExclusive((session) => session.finishRun(runId, outcome, statuses, deps.now()));
  return Object.freeze({ runId, outcome, instruments: Object.freeze(reports) });
}

/** Isolated BTC-only T1 shadow replay. It runs after v1/v2 and can only append to v3 tables. */
async function tickInstrumentV3(deps: ShadowTickDeps): Promise<{ status: string; rowsInserted: number } | null> {
  if (!deps.store.runExclusive) return null;
  const asOf = Math.floor(deps.now() / BAR_INTERVAL_MS) * BAR_INTERVAL_MS;
  return deps.store.runExclusive(async (session) => {
    if (!session.directionalSignalV3Phase || !session.loadDirectionalSignalV3WarmupBars ||
        !session.appendDirectionalSignalV3Accounting || !session.setDirectionalSignalV3Verdict) return null;
    const phase = await session.directionalSignalV3Phase();
    if (!phase || phase.status !== "ACTIVE" || phase.activationTime === null || asOf <= phase.activationTime) return null;
    const [warmup, forward, funding] = await Promise.all([
      session.loadDirectionalSignalV3WarmupBars(), session.loadBars("BTC-USD-PERP", phase.activationTime), session.loadFunding("BTC-USD-PERP", phase.activationTime),
    ]);
    const result = runDirectionalSignalV3({
      activationTime: phase.activationTime,
      warmupHours: warmup.map((bar) => ({ openTime: bar.openTime, closeTime: bar.closeTime, closePriceAtoms: bar.closePriceAtoms })),
      forwardHours: forward.map((bar) => ({ openTime: bar.openTime, closeTime: bar.closeTime, closePriceAtoms: bar.closePriceAtoms })),
      funding: funding.map((event) => ({ fundingTime: event.fundingTime, ratePpm: event.ratePpm })), asOf,
    });
    const newPoints = result.hourlyAccounting.filter((point) => phase.lastAccountedCloseTime === null || point.closeTime > phase.lastAccountedCloseTime);
    await session.appendDirectionalSignalV3Accounting(newPoints);
    const status = result.status === "CHECKPOINT_DATA_MISSING" ? "ACTIVE" : result.status;
    await session.setDirectionalSignalV3Verdict(status, result.firstForwardFillTime, result.fixedCapitalMinor, asOf);
    return { status: result.status, rowsInserted: newPoints.length };
  });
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

  const phase = await deps.store.runExclusive(async (session) => {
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
      // and it is the newest bar: an older bar predicted in the same tick is a stale decision no trader would act on.
      const live = index === run.length - 1
        && asOf - bar.closeTime <= LIVE_FETCH_WINDOW_MS
        && bar.availableAt - bar.closeTime <= LIVE_FETCH_WINDOW_MS
        && latestFetchInCut <= bar.availableAt;
      const mode: PredictionMode = live ? "LIVE" : "BACKFILL";
      // Stamped after the prediction exists, so its entry minute can never precede it.
      await session.insertPrediction(prediction, mode, runId, live ? deps.now() : null);
      predictionsInserted += 1;
    }

    const funding = await session.loadFunding(instrumentId, since);
    let scoresInserted = 0;
    const dueObserved: StoredPrediction[] = [];
    let unscorable = 0;
    for (const item of await session.unscoredPredictions(instrumentId)) {
      if (item.observedAt !== null) {
        // directional-scoring/v2: scored later from 1-minute marks, once the exit minute has settled.
        const exitMinute = observedExitMinute(item.prediction, item.observedAt);
        if (asOf > exitMinute + OBSERVED_MINUTE_GIVE_UP_MS) unscorable += 1; // reported, never silently dropped
        else if (asOf >= exitMinute + MINUTE_MS) dueObserved.push(item);
        continue;
      }
      // Bar-close replay (directional-scoring/v1): BACKFILL and LIVE rows made before v2.
      const scored = scorePrediction(item.prediction, decisionBars, funding, asOf);
      if (scored.status !== "SCORED") continue;
      await session.insertScore(scored);
      scoresInserted += 1;
    }

    return { status: `OK${fundingNote}${unscorable > 0 ? `:MINUTE_UNSCORABLE_${unscorable}` : ""}`, barsInserted, predictionsInserted, scoresInserted, dueObserved: dueObserved
      // Newest first, so a minute Kraken never publishes cannot starve newer predictions.
      .sort((a, b) => b.prediction.decisionBarCloseTime! - a.prediction.decisionBarCloseTime!)
      .slice(0, MAX_OBSERVED_SCORES_PER_TICK) };
  });

  // Minute marks are fetched outside the lock, then the v2 scores are written in their own session.
  const observedScores: { readonly item: StoredPrediction; readonly entry: MinuteMark; readonly exit: MinuteMark }[] = [];
  let minuteNote = "";
  let missing = 0;
  for (const item of phase.dueObserved) {
    const entryTime = observedEntryMinute(item.observedAt!);
    const exitTime = observedExitMinute(item.prediction, item.observedAt!);
    const entry = await fetchMinuteMark(deps, instrumentId, entryTime);
    const exit = entry.status === "OK" ? await fetchMinuteMark(deps, instrumentId, exitTime) : entry;
    if (entry.status !== "OK" || exit.status !== "OK") {
      if (entry.status === "FAILED" || exit.status === "FAILED") minuteNote = ":MINUTE_FETCH_FAILED";
      else missing += 1;
      continue;
    }
    observedScores.push({ item, entry: entry.mark, exit: exit.mark });
  }
  let observedInserted = 0;
  if (observedScores.length > 0) {
    observedInserted = await deps.store.runExclusive(async (session) => {
      const asOf = deps.now();
      const funding = await session.loadFunding(instrumentId, asOf - TICK_LOOKBACK_MS);
      let inserted = 0;
      for (const { item, entry, exit } of observedScores) {
        await session.insertScore(scoreObservedPrediction(item.prediction, item.observedAt!, entry, exit, funding));
        inserted += 1;
      }
      return inserted;
    });
  }
  return {
    status: `${phase.status}${minuteNote}${missing > 0 ? `:MINUTE_MISSING_${missing}` : ""}`,
    barsInserted: phase.barsInserted,
    predictionsInserted: phase.predictionsInserted,
    scoresInserted: phase.scoresInserted + observedInserted,
  };
}

async function fetchMinuteMark(deps: ShadowTickDeps, instrumentId: DirectionalInstrumentId, minuteTime: number):
  Promise<{ status: "OK"; mark: MinuteMark } | { status: "MISSING" | "FAILED" }> {
  const from = minuteTime / 1000;
  const result = await deps.source.fetchMinuteMarks(instrumentId, from, from + 60);
  if (result.status !== "OK") return { status: "FAILED" };
  const parsed = parseKrakenMinuteMark(result.json, { instrumentId, minuteTime, fetchedAt: result.fetchedAt });
  return parsed.status === "OK" ? parsed : { status: parsed.status === "MISSING" ? "MISSING" : "FAILED" };
}

/**
 * directional-signal/v2 (24-hour hold), pre-registered in docs/superpowers/specs/2026-12-14-directional-signal-v2-design.md.
 * LIVE predictions only (newest bar, same freshness rules as v1) and scored only from observed 1-minute marks.
 */
async function tickInstrumentV2(deps: ShadowTickDeps, instrumentId: DirectionalInstrumentId, runId: string):
  Promise<{ predictionsInserted: number; scoresInserted: number; note: string }> {
  const config = DIRECTIONAL_SIGNAL_V2;
  const phase = await deps.store.runExclusive(async (session) => {
    const asOf = deps.now();
    const since = asOf - TICK_LOOKBACK_MS;
    const stored = [...(await session.loadBars(instrumentId, since))].sort((a, b) => a.openTime - b.openTime);
    const run = latestContiguousRun(stored);
    const newest = run.at(-1);
    let predictionsInserted = 0;
    if (newest && run.length > config.params.slowWindowBars) {
      const predicted = await session.predictedCloseTimesV2(instrumentId, since);
      const live = asOf - newest.closeTime <= LIVE_FETCH_WINDOW_MS
        && newest.availableAt - newest.closeTime <= LIVE_FETCH_WINDOW_MS
        && Math.max(...run.map((bar) => bar.availableAt)) <= newest.availableAt;
      if (live && !predicted.has(newest.closeTime)) {
        const prediction = predictDirection(run.map(toDecisionBar), newest.closeTime + KRAKEN_CANDLE_SETTLE_MS, config);
        await session.insertPredictionV2(prediction, runId, deps.now());
        predictionsInserted = 1;
      }
    }
    const due: StoredPrediction[] = [];
    let unscorable = 0;
    for (const item of await session.unscoredPredictionsV2(instrumentId)) {
      const exitMinute = observedExitMinute(item.prediction, item.observedAt!);
      if (asOf > exitMinute + OBSERVED_MINUTE_GIVE_UP_MS) unscorable += 1; // reported, never silently dropped
      else if (asOf >= exitMinute + MINUTE_MS) due.push(item);
    }
    return {
      predictionsInserted,
      unscorable,
      due: due.sort((a, b) => b.prediction.decisionBarCloseTime! - a.prediction.decisionBarCloseTime!).slice(0, MAX_OBSERVED_SCORES_PER_TICK),
    };
  });

  const scores: { readonly item: StoredPrediction; readonly entry: MinuteMark; readonly exit: MinuteMark }[] = [];
  let minuteNote = "";
  let missing = 0;
  for (const item of phase.due) {
    const entry = await fetchMinuteMark(deps, instrumentId, observedEntryMinute(item.observedAt!));
    const exit = entry.status === "OK" ? await fetchMinuteMark(deps, instrumentId, observedExitMinute(item.prediction, item.observedAt!)) : entry;
    if (entry.status !== "OK" || exit.status !== "OK") {
      if (entry.status === "FAILED" || exit.status === "FAILED") minuteNote = ":V2_MINUTE_FETCH_FAILED";
      else missing += 1;
      continue;
    }
    scores.push({ item, entry: entry.mark, exit: exit.mark });
  }
  let scoresInserted = 0;
  if (scores.length > 0) {
    scoresInserted = await deps.store.runExclusive(async (session) => {
      const funding = await session.loadFunding(instrumentId, deps.now() - TICK_LOOKBACK_MS);
      for (const { item, entry, exit } of scores) {
        await session.insertScoreV2(scoreObservedPrediction(item.prediction, item.observedAt!, entry, exit, funding));
      }
      return scores.length;
    });
  }
  const note = `${phase.unscorable > 0 ? `:V2_MINUTE_UNSCORABLE_${phase.unscorable}` : ""}${minuteNote}${missing > 0 ? `:V2_MINUTE_MISSING_${missing}` : ""}`;
  return { predictionsInserted: phase.predictionsInserted, scoresInserted, note };
}
