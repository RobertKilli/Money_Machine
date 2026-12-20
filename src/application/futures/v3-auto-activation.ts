import { parseKrakenCandleResponse, krakenCloseToPriceAtoms } from "@/domain/research/kraken-event-study-acquisition";
import { V3_AUTO_WARMUP_DEADLINE_MS, chooseV3ActivationHour, utcHourStart, type V3ActivationApprovalState } from "@/domain/futures/btc-trend-v3-auto-activation";
import { assertBtcTrendV3WarmupPlanApproved, buildBtcTrendV3WarmupPlan, validateBtcTrendV3WarmupCoverage, type BtcTrendV3WarmupCandle } from "@/domain/futures/btc-trend-v3-warmup-plan";
import type { KrakenPerpSource } from "@/infrastructure/futures/kraken-perp-transport";
import type { ShadowStore } from "./shadow-store";

const HOUR_MS = 3_600_000;

export interface V3AutoActivationDeps {
  readonly source: KrakenPerpSource;
  readonly store: ShadowStore;
  readonly now: () => number;
  readonly approval: V3ActivationApprovalState | null | undefined;
  readonly runId: string;
}

function codeOf(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  return /^([A-Z][A-Z0-9_]{2,79})(?::|$)/.exec(message)?.[1] ?? "UNKNOWN";
}

/** Fixed-code failure of one attempt. Raw error text never leaves this module. */
class AttemptFailure extends Error {}

/**
 * directional-signal/v3 amendment 2: automatic warm-up and activation, run by the hourly tick after v1/v2.
 * Returns a status note to append to the BTC status ("" when nothing happened). It never throws, and on any
 * problem leaves the phase DISABLED. Only public Kraken mark candles are read; no order or account path exists.
 */
export async function runV3AutoActivation(deps: V3AutoActivationDeps): Promise<string> {
  const approval = deps.approval;
  if (!approval || approval.status === "NOT_APPROVED") return "";
  try {
    return await attempt(deps, approval);
  } catch (error) {
    return error instanceof AttemptFailure ? `:V3_ACTIVATION_ATTEMPT_FAILED_${error.message}` : `:V3_ACTIVATION_ATTEMPT_FAILED_${codeOf(error)}`;
  }
}

async function attempt(deps: V3AutoActivationDeps, approval: Exclude<V3ActivationApprovalState, { status: "NOT_APPROVED" }>): Promise<string> {
  const startedAt = deps.now();
  const activationHour = chooseV3ActivationHour(startedAt);
  const plan = activationHour === null ? null : buildBtcTrendV3WarmupPlan(new Date(activationHour).toISOString());

  // Session 1: decide and record the attempt before any network call, so a crash cannot lead to a second attempt this hour.
  const gate = await deps.store.runExclusive(async (session) => {
    if (!session.directionalSignalV3Phase || !session.v3ActivationAttemptedSince || !session.markV3ActivationAttempt) return "";
    const phase = await session.directionalSignalV3Phase();
    if (!phase || phase.status !== "DISABLED" || phase.activationTime !== null) return "";
    if (approval.status === "INVALID") return `:V3_ACTIVATION_SKIPPED_${approval.code}`;
    if (!plan) return ":V3_ACTIVATION_SKIPPED_WAIT_MIDNIGHT";
    if (await session.v3ActivationAttemptedSince(utcHourStart(startedAt), deps.runId)) return ":V3_ACTIVATION_SKIPPED_ATTEMPTED_THIS_HOUR";
    assertBtcTrendV3WarmupPlanApproved(plan, plan.requestPlanSha256); // refuses every revoked plan
    await session.markV3ActivationAttempt(deps.runId);
    return null;
  });
  if (gate !== null) return gate;
  if (!plan || !deps.source.fetchPlannedBtcMarkDay) return "";

  // Network phase: outside the database lock, all or nothing, nothing persisted until every day is valid.
  const candles: BtcTrendV3WarmupCandle[] = [];
  let attempts = 0;
  let retries = 0;
  for (const request of plan.requests) {
    let done = false;
    let tried = false;
    while (!done) {
      if (deps.now() - startedAt > V3_AUTO_WARMUP_DEADLINE_MS) throw new AttemptFailure("WARMUP_DEADLINE");
      if (attempts >= plan.totalAttemptCap) throw new AttemptFailure("WARMUP_TOTAL_ATTEMPT_CAP_REACHED");
      if (tried) {
        if (retries >= plan.retryAllowance) throw new AttemptFailure("WARMUP_RETRY_ALLOWANCE_EXHAUSTED");
        retries += 1;
      }
      tried = true;
      attempts += 1;
      const day = parseDay(await deps.source.fetchPlannedBtcMarkDay(request.url), request);
      if (day) { candles.push(...day); done = true; }
    }
  }
  try { validateBtcTrendV3WarmupCoverage(plan, candles); } catch { throw new AttemptFailure("WARMUP_COVERAGE_INVALID"); }

  // Session 2: one atomic activation. The store refuses unless the phase is still DISABLED.
  await deps.store.runExclusive(async (session) => {
    if (!session.activateDirectionalSignalV3) throw new AttemptFailure("ACTIVATION_UNSUPPORTED");
    if (deps.now() >= plan.activationHourUtc) throw new AttemptFailure("ACTIVATION_HOUR_PASSED");
    if (plan.activationHourUtc - deps.now() > HOUR_MS) throw new AttemptFailure("ACTIVATION_HOUR_TOO_FAR");
    await session.activateDirectionalSignalV3({
      activationTime: plan.activationHourUtc, planSha256: plan.requestPlanSha256,
      rows: candles.map((candle) => ({ openTime: candle.openTime, closeTime: candle.closeTime, closePriceAtoms: candle.closePriceAtoms })),
    });
  });
  return ":V3_ACTIVATION_ATTEMPT_ACTIVATED";
}

function parseDay(result: Awaited<ReturnType<NonNullable<KrakenPerpSource["fetchPlannedBtcMarkDay"]>>>,
  request: { readonly url: string; readonly fromSeconds: number; readonly toSeconds: number; readonly count: 24 }): BtcTrendV3WarmupCandle[] | null {
  if (result.status !== "OK") return null;
  try {
    const parsed = parseKrakenCandleResponse(result.json, { ...request, kind: "HOURLY_MARKS" });
    if (parsed.candles.length !== 24 || parsed.candles.some((candle, index) => candle.time !== request.fromSeconds * 1000 + index * HOUR_MS)) return null;
    return parsed.candles.map((candle) => ({ openTime: candle.time, closeTime: candle.time + HOUR_MS, closePriceAtoms: krakenCloseToPriceAtoms(candle.close) }));
  } catch {
    return null;
  }
}
