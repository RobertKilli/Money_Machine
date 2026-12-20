import postgres, { type Sql, type TransactionSql } from "postgres";
import { FUTURES_SHADOW_FRESH_MS, FUTURES_SHADOW_RECENT_LIMIT, type FuturesShadowV2View, type FuturesShadowV3View, type FuturesShadowPredictionView, type FuturesShadowScoreboardView, type FuturesShadowStatusReadModel } from "@/application/futures/futures-shadow-status";
import { KRAKEN_PERP_PARSER_VERSION, type StoredMarkBar } from "@/application/futures/kraken-perp-parser";
import type { DirectionalSignalV3ActivationInput, DirectionalSignalV3PhaseState, PredictionMode, ShadowRunOutcome, ShadowStore, ShadowStoreSession, StoredPrediction } from "@/application/futures/shadow-store";
import type { DirectionalSignalV3AccountingPoint } from "@/domain/futures/directional-signal-v3";
import { loadMarkHealth } from "@/infrastructure/postgres/perp-mark-tick-repository";
import { buildScoreboard, countIndependentWindows, F1_GATE_MIN_SCORED_DIRECTIONAL, type DirectionalScoreboard } from "@/domain/futures/directional-scoreboard";
import type { ScoredPrediction } from "@/domain/futures/directional-scoring";
import type { DirectionalPrediction } from "@/domain/futures/directional-signal";
import type { FundingEvent } from "@/domain/futures/mark-bars";
import { DIRECTIONAL_COST_VERSION, DIRECTIONAL_INSTRUMENTS, DIRECTIONAL_SCORING_VERSIONS, DIRECTIONAL_SIGNAL_V2, type DirectionalInstrumentId } from "@/domain/futures/policies";

const LOCK_KEY = "perp-shadow-tick";
function formatPriceAtoms(atoms: bigint): string {
  const whole = atoms / 100n;
  const fraction = (atoms % 100n).toString().padStart(2, "0");
  return `${whole}.${fraction}`;
}

type PredictionJson = Omit<DirectionalPrediction, "trendBps" | "momentumBps" | "meanAbsReturnBps"> & {
  trendBps: string | null; momentumBps: string | null; meanAbsReturnBps: string | null;
};

function encodePrediction(prediction: DirectionalPrediction): PredictionJson {
  return {
    ...prediction,
    trendBps: prediction.trendBps?.toString() ?? null,
    momentumBps: prediction.momentumBps?.toString() ?? null,
    meanAbsReturnBps: prediction.meanAbsReturnBps?.toString() ?? null,
  };
}

function decodePrediction(raw: PredictionJson): DirectionalPrediction {
  const big = (value: string | null) => (value === null ? null : BigInt(value));
  return Object.freeze({ ...raw, trendBps: big(raw.trendBps), momentumBps: big(raw.momentumBps), meanAbsReturnBps: big(raw.meanAbsReturnBps) });
}

class PostgresShadowSession implements ShadowStoreSession {
  constructor(private readonly tx: TransactionSql) {}

  async startRun(at: number): Promise<string> {
    const [row] = await this.tx<{ id: string }[]>`insert into public.perp_shadow_runs (started_at) values (${new Date(at)}) returning id`;
    return row.id;
  }

  async finishRun(runId: string, outcome: ShadowRunOutcome, instrumentStatus: Readonly<Record<string, string>>, at: number): Promise<void> {
    await this.tx`update public.perp_shadow_runs set finished_at = ${new Date(at)}, outcome = ${outcome}, instrument_status = ${this.tx.json({ ...instrumentStatus })} where id = ${runId}`;
  }

  async insertBars(bars: readonly StoredMarkBar[], runId: string): Promise<number> {
    let inserted = 0;
    for (const bar of bars) {
      const rows = await this.tx<{ open_time: Date }[]>`
        insert into public.perp_market_bars (instrument_id, open_time, close_time, close_price_atoms, price_scale, close_original, source, available_at, fetched_run_id)
        values (${bar.instrumentId}, ${new Date(bar.openTime)}, ${new Date(bar.closeTime)}, ${bar.closePriceAtoms.toString()}::numeric, ${bar.priceScale},
          ${bar.closeOriginal}, ${KRAKEN_PERP_PARSER_VERSION}, ${new Date(bar.availableAt)}, ${runId})
        on conflict (instrument_id, open_time) do nothing returning open_time`;
      if (rows.length) { inserted += 1; continue; }
      const [existing] = await this.tx<{ close_price_atoms: string }[]>`
        select close_price_atoms::text from public.perp_market_bars where instrument_id = ${bar.instrumentId} and open_time = ${new Date(bar.openTime)}`;
      if (!existing || BigInt(existing.close_price_atoms) !== bar.closePriceAtoms) {
        throw new Error(`MARKET_DATA_REVISION: ${bar.instrumentId} bar ${new Date(bar.openTime).toISOString()} changed`);
      }
    }
    return inserted;
  }

  async insertFunding(events: readonly FundingEvent[], availableAt: number): Promise<number> {
    let inserted = 0;
    for (const event of events) {
      const rows = await this.tx<{ funding_time: Date }[]>`
        insert into public.perp_funding_rates (instrument_id, funding_time, rate_ppm, source, available_at)
        values (${event.instrumentId}, ${new Date(event.fundingTime)}, ${event.ratePpm.toString()}::numeric, ${KRAKEN_PERP_PARSER_VERSION}, ${new Date(availableAt)})
        on conflict (instrument_id, funding_time) do nothing returning funding_time`;
      if (rows.length) { inserted += 1; continue; }
      const [existing] = await this.tx<{ rate_ppm: string }[]>`
        select rate_ppm::text from public.perp_funding_rates where instrument_id = ${event.instrumentId} and funding_time = ${new Date(event.fundingTime)}`;
      if (!existing || BigInt(existing.rate_ppm) !== event.ratePpm) {
        throw new Error(`MARKET_DATA_REVISION: ${event.instrumentId} funding ${new Date(event.fundingTime).toISOString()} changed`);
      }
    }
    return inserted;
  }

  async loadBars(instrumentId: DirectionalInstrumentId, sinceOpenTime: number): Promise<readonly StoredMarkBar[]> {
    const rows = await this.tx<{ open_time: Date; close_time: Date; close_price_atoms: string; close_original: string; available_at: Date }[]>`
      select open_time, close_time, close_price_atoms::text, close_original, available_at from public.perp_market_bars
      where instrument_id = ${instrumentId} and open_time >= ${new Date(sinceOpenTime)} order by open_time`;
    return rows.map((row) => Object.freeze({
      instrumentId, openTime: row.open_time.getTime(), closeTime: row.close_time.getTime(), closePriceAtoms: BigInt(row.close_price_atoms),
      priceScale: 2 as const, closeOriginal: row.close_original, availableAt: row.available_at.getTime(),
    }));
  }

  async loadFunding(instrumentId: DirectionalInstrumentId, sinceTime: number): Promise<readonly FundingEvent[]> {
    const rows = await this.tx<{ funding_time: Date; rate_ppm: string }[]>`
      select funding_time, rate_ppm::text from public.perp_funding_rates
      where instrument_id = ${instrumentId} and funding_time >= ${new Date(sinceTime)} order by funding_time`;
    return rows.map((row) => Object.freeze({ instrumentId, fundingTime: row.funding_time.getTime(), ratePpm: BigInt(row.rate_ppm) }));
  }

  async predictedCloseTimes(instrumentId: DirectionalInstrumentId, sinceCloseTime: number): Promise<ReadonlySet<number>> {
    const rows = await this.tx<{ decision_bar_close_time: Date }[]>`
      select decision_bar_close_time from public.perp_shadow_predictions
      where instrument_id = ${instrumentId} and decision_bar_close_time >= ${new Date(sinceCloseTime)}`;
    return new Set(rows.map((row) => row.decision_bar_close_time.getTime()));
  }

  async insertPrediction(prediction: DirectionalPrediction, mode: PredictionMode, runId: string, observedAt: number | null): Promise<void> {
    if (prediction.decisionBarCloseTime === null) throw new Error("PREDICTION_WITHOUT_BAR");
    await this.tx`
      insert into public.perp_shadow_predictions (instrument_id, decision_bar_close_time, direction, reason_code, mode, signal_version, input_hash, prediction, created_run_id, decision_observed_at)
      values (${prediction.instrumentId}, ${new Date(prediction.decisionBarCloseTime)}, ${prediction.direction}, ${prediction.reasonCode}, ${mode},
        ${prediction.version}, ${prediction.inputHash}, ${this.tx.json(encodePrediction(prediction) as never)}, ${runId},
        ${observedAt === null ? null : new Date(observedAt)})`;
  }

  async unscoredPredictions(instrumentId: DirectionalInstrumentId): Promise<readonly StoredPrediction[]> {
    const rows = await this.tx<{ prediction: PredictionJson; mode: PredictionMode; decision_observed_at: Date | null }[]>`
      select p.prediction, p.mode, p.decision_observed_at from public.perp_shadow_predictions p
      where p.instrument_id = ${instrumentId}
        and not exists (select 1 from public.perp_shadow_scores s where s.instrument_id = p.instrument_id and s.decision_bar_close_time = p.decision_bar_close_time)
      order by p.decision_bar_close_time`;
    return rows.map((row) => Object.freeze({ prediction: decodePrediction(row.prediction), mode: row.mode, observedAt: row.decision_observed_at?.getTime() ?? null }));
  }

  async insertScore(scored: ScoredPrediction): Promise<void> {
    if (scored.status !== "SCORED" || scored.exitCloseTime === null || scored.prediction.decisionBarCloseTime === null) throw new Error("SCORE_NOT_FINAL");
    const observed = scored.observed;
    await this.tx`
      insert into public.perp_shadow_scores (instrument_id, decision_bar_close_time, cost_version, gross_bps, cost_bps, funding_bps, net_bps, hit, exit_close_time,
        scoring_version, entry_time, entry_price_atoms, exit_price_atoms, decision_delay_ms)
      values (${scored.prediction.instrumentId}, ${new Date(scored.prediction.decisionBarCloseTime)}, ${DIRECTIONAL_COST_VERSION},
        ${scored.grossBps!.toString()}::numeric, ${scored.costBps!.toString()}::numeric, ${scored.fundingBps!.toString()}::numeric, ${scored.netBps!.toString()}::numeric,
        ${scored.hit}, ${new Date(scored.exitCloseTime)},
        ${observed ? DIRECTIONAL_SCORING_VERSIONS.observed : DIRECTIONAL_SCORING_VERSIONS.barClose},
        ${observed ? new Date(observed.entryTime) : null},
        ${observed ? observed.entryPriceAtoms.toString() : null}::numeric,
        ${observed ? observed.exitPriceAtoms.toString() : null}::numeric,
        ${observed ? String(observed.decisionDelayMs) : null}::bigint)`;
  }

  async predictedCloseTimesV2(instrumentId: DirectionalInstrumentId, sinceCloseTime: number): Promise<ReadonlySet<number>> {
    const rows = await this.tx<{ decision_bar_close_time: Date }[]>`
      select decision_bar_close_time from public.perp_shadow_v2_predictions
      where instrument_id = ${instrumentId} and decision_bar_close_time >= ${new Date(sinceCloseTime)}`;
    return new Set(rows.map((row) => row.decision_bar_close_time.getTime()));
  }

  async insertPredictionV2(prediction: DirectionalPrediction, runId: string, observedAt: number): Promise<void> {
    if (prediction.decisionBarCloseTime === null) throw new Error("PREDICTION_WITHOUT_BAR");
    await this.tx`
      insert into public.perp_shadow_v2_predictions (instrument_id, decision_bar_close_time, decision_observed_at, direction, reason_code, signal_version, input_hash, prediction, created_run_id)
      values (${prediction.instrumentId}, ${new Date(prediction.decisionBarCloseTime)}, ${new Date(observedAt)}, ${prediction.direction}, ${prediction.reasonCode},
        ${prediction.version}, ${prediction.inputHash}, ${this.tx.json(encodePrediction(prediction) as never)}, ${runId})`;
  }

  async unscoredPredictionsV2(instrumentId: DirectionalInstrumentId): Promise<readonly StoredPrediction[]> {
    const rows = await this.tx<{ prediction: PredictionJson; decision_observed_at: Date }[]>`
      select p.prediction, p.decision_observed_at from public.perp_shadow_v2_predictions p
      where p.instrument_id = ${instrumentId}
        and not exists (select 1 from public.perp_shadow_v2_scores s where s.instrument_id = p.instrument_id and s.decision_bar_close_time = p.decision_bar_close_time)
      order by p.decision_bar_close_time`;
    return rows.map((row) => Object.freeze({ prediction: decodePrediction(row.prediction), mode: "LIVE" as const, observedAt: row.decision_observed_at.getTime() }));
  }

  async insertScoreV2(scored: ScoredPrediction): Promise<void> {
    const observed = scored.observed;
    if (scored.status !== "SCORED" || scored.exitCloseTime === null || scored.prediction.decisionBarCloseTime === null || !observed) throw new Error("SCORE_NOT_FINAL");
    await this.tx`
      insert into public.perp_shadow_v2_scores (instrument_id, decision_bar_close_time, cost_version, gross_bps, cost_bps, funding_bps, net_bps, hit, entry_time, exit_close_time,
        entry_price_atoms, exit_price_atoms, decision_delay_ms)
      values (${scored.prediction.instrumentId}, ${new Date(scored.prediction.decisionBarCloseTime)}, ${DIRECTIONAL_COST_VERSION},
        ${scored.grossBps!.toString()}::numeric, ${scored.costBps!.toString()}::numeric, ${scored.fundingBps!.toString()}::numeric, ${scored.netBps!.toString()}::numeric,
        ${scored.hit}, ${new Date(observed.entryTime)}, ${new Date(scored.exitCloseTime)},
        ${observed.entryPriceAtoms.toString()}::numeric, ${observed.exitPriceAtoms.toString()}::numeric, ${String(observed.decisionDelayMs)}::bigint)`;
  }

  async directionalSignalV3Phase(): Promise<DirectionalSignalV3PhaseState | null> {
    const [{ present }] = await this.tx<{ present: boolean }[]>`select to_regclass('public.perp_shadow_v3_phase') is not null as present`;
    if (!present) return null;
    const [phase] = await this.tx<{ status: DirectionalSignalV3PhaseState["status"]; activation_time: Date | null; last_close: Date | null }[]>`
      select p.status, p.activation_time, (select max(close_time) from public.perp_shadow_v3_hourly_accounting) as last_close
      from public.perp_shadow_v3_phase p where p.singleton = true`;
    return phase ? Object.freeze({ status: phase.status, activationTime: phase.activation_time?.getTime() ?? null,
      lastAccountedCloseTime: phase.last_close?.getTime() ?? null }) : null;
  }

  async v3ActivationAttemptedSince(sinceMs: number, excludeRunId: string): Promise<boolean> {
    const [row] = await this.tx<{ attempted: boolean }[]>`
      select exists (select 1 from public.perp_shadow_runs
        where started_at >= ${new Date(sinceMs)} and id <> ${excludeRunId}
          and instrument_status::text like '%V3_ACTIVATION_ATTEMPT%') as attempted`;
    return row?.attempted === true;
  }

  async markV3ActivationAttempt(runId: string): Promise<void> {
    // An unfinished run may be updated once; finishRun later replaces this with the status that carries the same marker text.
    await this.tx`update public.perp_shadow_runs set instrument_status = ${this.tx.json({ V3_ACTIVATION_ATTEMPT: "STARTED" })}
      where id = ${runId} and finished_at is null`;
  }

  async activateDirectionalSignalV3(input: DirectionalSignalV3ActivationInput): Promise<void> {
    const [phase] = await this.tx<{ status: string; activation_time: Date | null }[]>`
      select status, activation_time from public.perp_shadow_v3_phase where singleton = true for update`;
    if (!phase || phase.status !== "DISABLED" || phase.activation_time !== null) throw new Error("V3_PHASE_NOT_DISABLED");
    const rows = input.rows.map((row) => ({ o: new Date(row.openTime).toISOString(), c: new Date(row.closeTime).toISOString(), p: row.closePriceAtoms.toString() }));
    // One statement for all 2,904 rows; the table's append-only guard and primary key reject any duplicate hour.
    await this.tx`insert into public.perp_shadow_v3_warmup_bars(open_time, close_time, close_price_atoms, price_scale, plan_sha256)
      select (e->>'o')::timestamptz, (e->>'c')::timestamptz, (e->>'p')::numeric, 2, ${input.planSha256}
      from jsonb_array_elements(${this.tx.json(rows as never)}) as e`;
    const updated = await this.tx<{ singleton: boolean }[]>`
      update public.perp_shadow_v3_phase set status = 'ACTIVE', activation_time = ${new Date(input.activationTime)},
        warmup_plan_sha256 = ${input.planSha256}, warmup_row_count = ${input.rows.length}, updated_at = now()
      where singleton = true and status = 'DISABLED' and activation_time is null returning singleton`;
    if (updated.length !== 1) throw new Error("V3_PHASE_NOT_DISABLED");
    await this.tx`insert into public.perp_shadow_v3_events(event_time, event_type, details)
      values (${new Date(input.activationTime)}, 'ACTIVATED', ${this.tx.json({ planSha256: input.planSha256, rowCount: input.rows.length, mode: "AUTOMATIC_AMENDMENT_2" })})`;
  }

  async loadDirectionalSignalV3WarmupBars(): Promise<readonly StoredMarkBar[]> {
    const rows = await this.tx<{ open_time: Date; close_time: Date; close_price_atoms: string }[]>`
      select open_time, close_time, close_price_atoms::text from public.perp_shadow_v3_warmup_bars order by open_time`;
    return rows.map((row) => Object.freeze({ instrumentId: "BTC-USD-PERP" as const, openTime: row.open_time.getTime(),
      closeTime: row.close_time.getTime(), closePriceAtoms: BigInt(row.close_price_atoms), priceScale: 2 as const,
      closeOriginal: formatPriceAtoms(BigInt(row.close_price_atoms)), availableAt: row.close_time.getTime() }));
  }

  async appendDirectionalSignalV3Accounting(points: readonly DirectionalSignalV3AccountingPoint[]): Promise<void> {
    const t1Points = points.filter((point) => point.strategy === "T1").sort((a, b) => a.closeTime - b.closeTime);
    if (t1Points.length > 0) {
      const [previous] = await this.tx<{ position_thirds: number }[]>`
        select position_thirds from public.perp_shadow_v3_hourly_accounting where strategy = 'T1'
        and close_time < ${new Date(t1Points[0]!.closeTime)} order by close_time desc limit 1`;
      let previousPosition = BigInt(previous?.position_thirds ?? 0);
      for (const point of t1Points) {
        if (point.positionThirds !== previousPosition) {
          const decisionTime = point.closeTime - 3_600_000;
          await this.tx`insert into public.perp_shadow_v3_decisions(decision_time, target_thirds, fill_time, fill_price_atoms, reason_code)
            values (${new Date(decisionTime)}, ${Number(point.positionThirds)}, ${new Date(point.closeTime)}, ${point.markPriceAtoms.toString()}::numeric, 'T1_TARGET_CHANGE')
            on conflict (decision_time) do nothing`;
          previousPosition = point.positionThirds;
        }
      }
    }
    for (const point of points) {
      const rows = await this.tx<{ close_time: Date }[]>`
        insert into public.perp_shadow_v3_hourly_accounting(strategy, close_time, position_thirds, mark_price_atoms,
          price_pnl_scaled, funding_pnl_scaled, fee_scaled, net_equity_scaled, effective_exposure_percent_micro)
        values (${point.strategy}, ${new Date(point.closeTime)}, ${Number(point.positionThirds)}, ${point.markPriceAtoms.toString()}::numeric,
          ${point.pricePnlScaled.toString()}::numeric, ${point.fundingPnlScaled.toString()}::numeric, ${point.feeScaled.toString()}::numeric,
          ${point.netEquityScaled.toString()}::numeric, ${point.effectiveExposurePercentMicro.toString()}::numeric)
        on conflict (strategy, close_time) do nothing returning close_time`;
      if (rows.length) continue;
      const [existing] = await this.tx<{ position_thirds: number; mark_price_atoms: string; net_equity_scaled: string }[]>`
        select position_thirds, mark_price_atoms::text, net_equity_scaled::text from public.perp_shadow_v3_hourly_accounting
        where strategy = ${point.strategy} and close_time = ${new Date(point.closeTime)}`;
      if (!existing || existing.position_thirds !== Number(point.positionThirds) || BigInt(existing.mark_price_atoms) !== point.markPriceAtoms ||
          BigInt(existing.net_equity_scaled) !== point.netEquityScaled) throw new Error("V3_ACCOUNTING_REVISION");
    }
  }

  async setDirectionalSignalV3Verdict(status: DirectionalSignalV3PhaseState["status"], fillTime: number | null, capitalAtoms: bigint | null, eventTime: number): Promise<void> {
    const terminal = status !== "ACTIVE" && status !== "DISABLED";
    await this.tx`update public.perp_shadow_v3_phase set status = ${status},
      first_forward_fill_time = coalesce(first_forward_fill_time, ${fillTime === null ? null : new Date(fillTime)}),
      fixed_capital_atoms = coalesce(fixed_capital_atoms, ${capitalAtoms?.toString() ?? null}::numeric), updated_at = now()
      where singleton = true`;
    if (terminal) await this.tx`insert into public.perp_shadow_v3_events(event_time, event_type, details)
      values (${new Date(eventTime)}, ${status === "NOT_CONFIRMED_STOPPED" ? "STOPPED" : "FINAL_VERDICT"}, ${this.tx.json({ status })})`;
  }
}

function scoreboardView(board: DirectionalScoreboard): FuturesShadowScoreboardView {
  return Object.freeze({
    total: board.total, pending: board.pending, scoredDirectional: board.scoredDirectional, hits: board.hits,
    hitRateBps: board.hitRateBps?.toString() ?? null, sumNetBps: board.sumNetBps.toString(),
    netExpectancyBps: board.netExpectancyBps?.toString() ?? null, maxDrawdownBps: board.maxDrawdownBps.toString(),
    gateMinimum: F1_GATE_MIN_SCORED_DIRECTIONAL, gateCriteriaMet: board.gateCriteriaMet,
  });
}

interface PredictionRow {
  decision_bar_close_time: Date;
  direction: "LONG" | "SHORT" | "FLAT";
  reason_code: string;
  mode: PredictionMode;
  prediction: PredictionJson;
  decision_observed_at: Date | null;
  gross_bps: string | null; cost_bps: string | null; funding_bps: string | null; net_bps: string | null; hit: boolean | null;
  scoring_version: string | null;
}

/** PostgreSQL store for public perp market data and the F1 shadow predictor. */
export class PerpMarketRepository implements ShadowStore {
  private readonly client: Sql;

  constructor(connectionString: string, connectionOptions: { readonly ssl?: "require" | false } = {}) {
    if (connectionOptions.ssl === false && process.env.NODE_ENV !== "test") throw new Error("PAPER_DATABASE_SSL_REQUIRED");
    this.client = postgres(connectionString, { max: 3, prepare: true, onnotice: () => undefined, ...(connectionOptions.ssl ? { ssl: connectionOptions.ssl } : {}) });
  }

  async close(): Promise<void> {
    await this.client.end({ timeout: 5 });
  }

  runExclusive<T>(fn: (session: ShadowStoreSession) => Promise<T>): Promise<T> {
    return this.client.begin(async (tx) => {
      await tx`select pg_advisory_xact_lock(hashtext(${LOCK_KEY}))`;
      return fn(new PostgresShadowSession(tx));
    }) as Promise<T>;
  }

  async loadShadowStatus(now: number): Promise<FuturesShadowStatusReadModel> {
    return this.client.begin("isolation level repeatable read read only", async (tx) => {
      const [run] = await tx<{ started_at: Date; finished_at: Date | null; outcome: ShadowRunOutcome | null }[]>`
        select started_at, finished_at, outcome from public.perp_shadow_runs order by started_at desc limit 1`;
      // The v2 tables are added by a migration the owner applies separately: until then there is simply no v2 section.
      const [{ present: v2Present }] = await tx<{ present: boolean }[]>`select to_regclass('public.perp_shadow_v2_scores') is not null and to_regclass('public.perp_shadow_v2_predictions') is not null as present`;
      const [{ present: v3Present }] = await tx<{ present: boolean }[]>`select to_regclass('public.perp_shadow_v3_phase') is not null and to_regclass('public.perp_shadow_v3_hourly_accounting') is not null as present`;
      const instruments = [];
      for (const instrumentId of DIRECTIONAL_INSTRUMENTS) {
        const [mark] = await tx<{ open_time: Date; close_time: Date; close_price_atoms: string; available_at: Date }[]>`
          select open_time, close_time, close_price_atoms::text, available_at from public.perp_market_bars
          where instrument_id = ${instrumentId} order by open_time desc limit 1`;
        const rows = await tx<PredictionRow[]>`
          select p.decision_bar_close_time, p.direction, p.reason_code, p.mode, p.prediction, p.decision_observed_at,
            s.gross_bps::text, s.cost_bps::text, s.funding_bps::text, s.net_bps::text, s.hit, s.scoring_version
          from public.perp_shadow_predictions p
          left join public.perp_shadow_scores s on s.instrument_id = p.instrument_id and s.decision_bar_close_time = p.decision_bar_close_time
          where p.instrument_id = ${instrumentId} order by p.decision_bar_close_time`;
        const view = (row: PredictionRow): FuturesShadowPredictionView => Object.freeze({
          decisionBarCloseTime: row.decision_bar_close_time.toISOString(), direction: row.direction, reasonCode: row.reason_code, mode: row.mode,
          horizonBars: row.prediction.horizonBars, trendBps: row.prediction.trendBps, momentumBps: row.prediction.momentumBps,
          meanAbsReturnBps: row.prediction.meanAbsReturnBps, inputHash: row.prediction.inputHash,
          scoringBasis: row.decision_observed_at === null ? "BAR_CLOSE" as const : "OBSERVED_MINUTE" as const,
          decisionDelayMs: row.decision_observed_at === null ? null : String(row.decision_observed_at.getTime() - row.decision_bar_close_time.getTime()),
          score: row.net_bps === null ? null : Object.freeze({ grossBps: row.gross_bps!, costBps: row.cost_bps!, fundingBps: row.funding_bps!, netBps: row.net_bps, hit: row.hit }),
        });
        const asScored = (row: PredictionRow): ScoredPrediction => ({
          prediction: { ...decodePrediction(row.prediction), decisionTimestamp: row.decision_bar_close_time.getTime() },
          status: row.net_bps === null ? "PENDING" : "SCORED", entryCloseTime: row.decision_bar_close_time.getTime(), exitCloseTime: null,
          grossBps: null, costBps: null, fundingBps: null, netBps: row.net_bps === null ? null : BigInt(row.net_bps), hit: row.hit,
        });
        const recent = rows.slice(-FUTURES_SHADOW_RECENT_LIMIT).reverse().map(view);
        instruments.push(Object.freeze({
          instrumentId,
          latestMark: mark ? Object.freeze({
            priceAtoms: mark.close_price_atoms, priceScale: 2, openTime: mark.open_time.toISOString(),
            closeTime: mark.close_time.toISOString(), fetchedAt: mark.available_at.toISOString(),
          }) : null,
          freshness: !mark ? "NONE" as const : now - mark.close_time.getTime() <= FUTURES_SHADOW_FRESH_MS ? "FRESH" as const : "STALE" as const,
          latestPrediction: recent[0] ?? null,
          recent: Object.freeze(recent),
          // The gate counts only LIVE predictions scored from the observed entry (directional-scoring/v2).
          // A scored row counts only if its score is v2; a pending one only if it will be (it has an observed time).
          scoreboardLive: scoreboardView(buildScoreboard(rows.filter((row) => row.mode === "LIVE" && row.decision_observed_at !== null
            && (row.scoring_version === null || row.scoring_version === DIRECTIONAL_SCORING_VERSIONS.observed)).map(asScored))),
          scoreboardAll: scoreboardView(buildScoreboard(rows.map(asScored))),
          v2: v2Present ? await loadV2View(tx, instrumentId) : null,
        }));
      }
      return Object.freeze({
        mode: "SHADOW" as const,
        generatedAt: new Date(now).toISOString(),
        lastRun: run ? Object.freeze({ startedAt: run.started_at.toISOString(), finishedAt: run.finished_at?.toISOString() ?? null, outcome: run.outcome ?? "RUNNING" as const }) : null,
        instruments: Object.freeze(instruments),
        markMonitor: Object.freeze((await loadMarkHealth(tx, now)).map((row) => Object.freeze({
          instrumentId: row.instrumentId, status: row.status,
          ageSeconds: row.ageMs === null ? null : Math.floor(row.ageMs / 1000), missingMinutesLastHour: row.missingMinutesLastHour,
        }))),
        v3: v3Present ? await loadV3View(tx) : null,
      });
    }) as Promise<FuturesShadowStatusReadModel>;
  }
}

async function loadV3View(tx: TransactionSql): Promise<FuturesShadowV3View> {
  const [phase] = await tx<{ status: FuturesShadowV3View["status"]; activation_time: Date | null; warmup_plan_sha256: string | null;
    warmup_row_count: number | null; first_forward_fill_time: Date | null; fixed_capital_atoms: string | null }[]>`
    select status, activation_time, warmup_plan_sha256, warmup_row_count, first_forward_fill_time, fixed_capital_atoms::text
    from public.perp_shadow_v3_phase where singleton = true`;
  if (!phase) throw new Error("V3_PHASE_ROW_MISSING");
  const weeks = await tx<{ week_start: Date; strategy: "T1" | "B"; mean_exposure: string; max_exposure: string; max_drawdown: string }[]>`
    with equity as (
      select strategy, close_time, effective_exposure_percent_micro, net_equity_scaled,
        max(net_equity_scaled) over (partition by strategy order by close_time rows between unbounded preceding and current row) as high_water
      from public.perp_shadow_v3_hourly_accounting
      where strategy in ('T1','B')
    ), weekly as (
      select date_trunc('week', close_time at time zone 'UTC') as week_start, strategy,
        avg(effective_exposure_percent_micro)::numeric(38,0)::text as mean_exposure,
        max(effective_exposure_percent_micro)::text as max_exposure,
        max(high_water - net_equity_scaled)::text as max_drawdown
      from equity group by 1, 2
    )
    select week_start, strategy, mean_exposure, max_exposure, max_drawdown from weekly
    where week_start >= date_trunc('week', now() at time zone 'UTC') - interval '11 weeks'
    order by week_start desc, strategy`;
  return Object.freeze({
    status: phase.status, activationTime: phase.activation_time?.toISOString() ?? null,
    warmupPlanSha256: phase.warmup_plan_sha256, warmupRowCount: phase.warmup_row_count,
    firstForwardFillTime: phase.first_forward_fill_time?.toISOString() ?? null, fixedCapitalAtoms: phase.fixed_capital_atoms,
    weekly: Object.freeze(weeks.map((row) => Object.freeze({ weekStart: row.week_start.toISOString(), strategy: row.strategy,
      meanExposurePercentMicro: row.mean_exposure, maximumExposurePercentMicro: row.max_exposure, maximumDrawdownScaled: row.max_drawdown }))),
  });
}

interface V2Row {
  decision_bar_close_time: Date; direction: "LONG" | "SHORT" | "FLAT"; prediction: PredictionJson; net_bps: string | null; hit: boolean | null;
}

/** directional-signal/v2 scoreboard: LIVE only and observed-minute scored by construction, so every row counts. */
async function loadV2View(tx: TransactionSql, instrumentId: DirectionalInstrumentId): Promise<FuturesShadowV2View> {
  const rows = await tx<V2Row[]>`
    select p.decision_bar_close_time, p.direction, p.prediction, s.net_bps::text, s.hit
    from public.perp_shadow_v2_predictions p
    left join public.perp_shadow_v2_scores s on s.instrument_id = p.instrument_id and s.decision_bar_close_time = p.decision_bar_close_time
    where p.instrument_id = ${instrumentId} order by p.decision_bar_close_time`;
  const scored: ScoredPrediction[] = rows.map((row) => ({
    prediction: { ...decodePrediction(row.prediction), decisionTimestamp: row.decision_bar_close_time.getTime() },
    status: row.net_bps === null ? "PENDING" : "SCORED", entryCloseTime: row.decision_bar_close_time.getTime(), exitCloseTime: null,
    grossBps: null, costBps: null, fundingBps: null, netBps: row.net_bps === null ? null : BigInt(row.net_bps), hit: row.hit,
  }));
  const latest = rows.at(-1);
  return Object.freeze({
    scoreboard: scoreboardView(buildScoreboard(scored)),
    independentWindows: countIndependentWindows(scored, DIRECTIONAL_SIGNAL_V2.params.horizonBars),
    horizonBars: DIRECTIONAL_SIGNAL_V2.params.horizonBars,
    latestDirection: latest?.direction ?? null,
    latestDecisionBarCloseTime: latest?.decision_bar_close_time.toISOString() ?? null,
  });
}

let shared: PerpMarketRepository | undefined;
/** Server-side singleton for API routes; undefined when DATABASE_URL is not configured. */
export function getPerpMarketRepository(): PerpMarketRepository | undefined {
  const url = process.env.DATABASE_URL;
  if (!url) return undefined;
  shared ??= new PerpMarketRepository(url);
  return shared;
}
