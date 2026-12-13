import type { Sql } from "postgres";
import type { MarkTick } from "@/application/futures/run-mark-monitor-tick";
import { assessMarkFreshness, closedMinuteOpenTimes, countMissingMinutes, type MarkFreshness } from "@/domain/futures/mark-monitor";
import { DIRECTIONAL_INSTRUMENTS } from "@/domain/futures/policies";

const HEALTH_WINDOW_MINUTES = 60;

export interface MarkHealthRow {
  readonly instrumentId: string;
  readonly status: MarkFreshness;
  readonly ageMs: number | null;
  readonly missingMinutesLastHour: number;
  readonly latestPriceAtoms: string | null;
  readonly priceScale: number | null;
}

/** Idempotent: a minute that is already stored is left untouched. Returns how many rows were new. */
export async function insertMarkTicks(sql: Sql, ticks: readonly MarkTick[]): Promise<number> {
  let inserted = 0;
  for (const tick of ticks) {
    const rows = await sql<{ minute_open_time: Date }[]>`
      insert into public.perp_mark_ticks (instrument_id, minute_open_time, mark_price_atoms, price_scale)
      values (${tick.instrumentId}, ${new Date(tick.minuteOpenTime)}, ${tick.priceAtoms.toString()}::numeric, ${tick.priceScale})
      on conflict (instrument_id, minute_open_time) do nothing returning minute_open_time`;
    inserted += rows.length;
  }
  return inserted;
}

/** Freshness and gaps per instrument. Only closed minutes count: a tick whose minute has not ended yet is not data yet. */
export async function loadMarkHealth(sql: Sql, nowMs: number): Promise<readonly MarkHealthRow[]> {
  const windowStart = closedMinuteOpenTimes(nowMs, HEALTH_WINDOW_MINUTES)[0];
  const closedBefore = new Date(Math.floor(nowMs / 60_000) * 60_000);
  const rows: MarkHealthRow[] = [];
  for (const instrumentId of DIRECTIONAL_INSTRUMENTS) {
    const [latest] = await sql<{ minute_open_time: Date; mark_price_atoms: string; price_scale: number }[]>`
      select minute_open_time, mark_price_atoms::text as mark_price_atoms, price_scale from public.perp_mark_ticks
      where instrument_id = ${instrumentId} and minute_open_time < ${closedBefore}
      order by minute_open_time desc limit 1`;
    const present = await sql<{ minute_open_time: Date }[]>`
      select minute_open_time from public.perp_mark_ticks
      where instrument_id = ${instrumentId} and minute_open_time >= ${new Date(windowStart)} and minute_open_time < ${closedBefore}`;
    const freshness = assessMarkFreshness({ nowMs, newestMinuteOpenTime: latest ? latest.minute_open_time.getTime() : null });
    rows.push(Object.freeze({
      instrumentId,
      status: freshness.status,
      ageMs: freshness.ageMs,
      missingMinutesLastHour: countMissingMinutes({ nowMs, windowMinutes: HEALTH_WINDOW_MINUTES, presentMinuteOpenTimes: present.map((row) => row.minute_open_time.getTime()) }),
      latestPriceAtoms: latest?.mark_price_atoms ?? null,
      priceScale: latest?.price_scale ?? null,
    }));
  }
  return Object.freeze(rows);
}
