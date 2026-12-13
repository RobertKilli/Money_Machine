// Pure rules for the per-minute mark-price monitor (perp-mark-monitor/v1). No clock, no network.
export const MARK_MONITOR_VERSION = "perp-mark-monitor/v1" as const;
export const MARK_MONITOR_LOOKBACK_MINUTES = 10;
/** A newest tick that closed more than this long ago is STALE. Exactly this old is still FRESH. */
export const MARK_STALE_AFTER_MS = 180_000;
const MINUTE_MS = 60_000;

export type MarkFreshness = "FRESH" | "STALE" | "NO_DATA";

function assertTime(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`MARK_MONITOR_INVALID: ${name} must be a whole, non-negative epoch millisecond`);
}

/** Epoch ms of the `count` most recent fully closed minutes, oldest first. The minute containing `nowMs` is still open. */
export function closedMinuteOpenTimes(nowMs: number, count: number): readonly number[] {
  assertTime(nowMs, "nowMs");
  if (!Number.isSafeInteger(count) || count < 1) throw new Error("MARK_MONITOR_INVALID: count must be a positive whole number");
  const openMinute = Math.floor(nowMs / MINUTE_MS) * MINUTE_MS;
  return Object.freeze(Array.from({ length: count }, (_, index) => openMinute - (count - index) * MINUTE_MS));
}

/** Age is measured from the close of the newest minute. No tick at all is NO_DATA, never FRESH. */
export function assessMarkFreshness(input: { readonly nowMs: number; readonly newestMinuteOpenTime: number | null }): { readonly status: MarkFreshness; readonly ageMs: number | null } {
  assertTime(input.nowMs, "nowMs");
  if (input.newestMinuteOpenTime === null) return Object.freeze({ status: "NO_DATA" as const, ageMs: null });
  assertTime(input.newestMinuteOpenTime, "newestMinuteOpenTime");
  const ageMs = input.nowMs - (input.newestMinuteOpenTime + MINUTE_MS);
  return Object.freeze({ status: ageMs > MARK_STALE_AFTER_MS ? ("STALE" as const) : ("FRESH" as const), ageMs });
}

/** Closed minutes in the window that have no tick. Ticks outside the window and duplicates are ignored. */
export function countMissingMinutes(input: { readonly nowMs: number; readonly windowMinutes: number; readonly presentMinuteOpenTimes: readonly number[] }): number {
  const expected = closedMinuteOpenTimes(input.nowMs, input.windowMinutes);
  const present = new Set(input.presentMinuteOpenTimes);
  return expected.filter((minute) => !present.has(minute)).length;
}
