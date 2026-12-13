import { parseKrakenMinuteMark } from "@/application/futures/kraken-perp-parser";
import { MARK_MONITOR_LOOKBACK_MINUTES, closedMinuteOpenTimes } from "@/domain/futures/mark-monitor";
import { DIRECTIONAL_INSTRUMENTS, type DirectionalInstrumentId } from "@/domain/futures/policies";

/** Same shape as the Kraken transport's result, declared here so this module carries no node or server-only imports. */
export type MarkFetchResult =
  | { readonly status: "OK"; readonly json: unknown; readonly fetchedAt: number }
  | { readonly status: "FAILED"; readonly reason: string };

export interface MarkTick {
  readonly instrumentId: DirectionalInstrumentId;
  readonly minuteOpenTime: number;
  readonly priceAtoms: bigint;
  readonly priceScale: number;
}

export interface MarkMonitorDeps {
  fetchMinuteMarks(instrumentId: DirectionalInstrumentId, fromSeconds: number, toSeconds: number): Promise<MarkFetchResult>;
  /** Idempotent: returns how many rows were actually new. */
  insertTicks(ticks: readonly MarkTick[]): Promise<number>;
  now(): number;
}

export type MarkMonitorOutcome = "OK" | "PARTIAL" | "FAILED";

export interface MarkMonitorInstrumentResult {
  readonly status: "OK" | "FAILED";
  readonly fetched: number;
  readonly inserted: number;
  readonly invalid: readonly string[];
  readonly missingMinutes: number;
  readonly reason?: string;
}

export interface MarkMonitorTickResult {
  readonly outcome: MarkMonitorOutcome;
  readonly instruments: Record<string, MarkMonitorInstrumentResult>;
}

async function runInstrument(deps: MarkMonitorDeps, instrumentId: DirectionalInstrumentId, nowMs: number): Promise<MarkMonitorInstrumentResult> {
  const minutes = closedMinuteOpenTimes(nowMs, MARK_MONITOR_LOOKBACK_MINUTES);
  const failed = (reason: string): MarkMonitorInstrumentResult => ({ status: "FAILED", fetched: 0, inserted: 0, invalid: [], missingMinutes: minutes.length, reason });
  let response: MarkFetchResult;
  try {
    response = await deps.fetchMinuteMarks(instrumentId, minutes[0] / 1000, Math.floor(nowMs / 1000));
  } catch {
    return failed("NETWORK_ERROR");
  }
  if (response.status !== "OK") return failed(response.reason);

  const ticks: MarkTick[] = [];
  const invalid: string[] = [];
  let missing = 0;
  for (const minuteTime of minutes) {
    const parsed = parseKrakenMinuteMark(response.json, { instrumentId, minuteTime, fetchedAt: response.fetchedAt });
    if (parsed.status === "OK") ticks.push({ instrumentId, minuteOpenTime: parsed.mark.time, priceAtoms: parsed.mark.priceAtoms, priceScale: parsed.mark.priceScale });
    else if (parsed.status === "MISSING") missing += 1;
    else invalid.push(parsed.reason);
  }
  if (ticks.length === 0) return { status: "OK", fetched: 0, inserted: 0, invalid, missingMinutes: missing };
  try {
    const inserted = await deps.insertTicks(ticks);
    return { status: "OK", fetched: ticks.length, inserted, invalid, missingMinutes: missing };
  } catch {
    return { status: "FAILED", fetched: ticks.length, inserted: 0, invalid, missingMinutes: missing, reason: "STORE_ERROR" };
  }
}

/**
 * One monitor tick. Each instrument is independent: one failing never stops the other, and a minute that is open, absent or
 * invalid is never stored or filled. Failure reasons are fixed codes; raw error text never leaves this function.
 */
export async function runMarkMonitorTick(deps: MarkMonitorDeps): Promise<MarkMonitorTickResult> {
  const nowMs = deps.now();
  const instruments: Record<string, MarkMonitorInstrumentResult> = {};
  for (const instrumentId of DIRECTIONAL_INSTRUMENTS) instruments[instrumentId] = await runInstrument(deps, instrumentId, nowMs);
  const results = Object.values(instruments);
  const failedCount = results.filter((r) => r.status === "FAILED").length;
  const outcome: MarkMonitorOutcome = failedCount === 0 ? "OK" : failedCount === results.length ? "FAILED" : "PARTIAL";
  return { outcome, instruments };
}
