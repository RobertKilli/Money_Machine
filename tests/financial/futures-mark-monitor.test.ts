import { describe, expect, it } from "vitest";
import { parseKrakenJsonText } from "@/application/futures/kraken-json";
import {
  MARK_MONITOR_LOOKBACK_MINUTES,
  MARK_MONITOR_VERSION,
  MARK_STALE_AFTER_MS,
  assessMarkFreshness,
  closedMinuteOpenTimes,
  countMissingMinutes,
} from "@/domain/futures/mark-monitor";

const MIN = 60_000;
const at = (h: number, m: number, s = 0, ms = 0) => Date.UTC(2026, 11, 13, h, m, s, ms);

describe("mark monitor rules", () => {
  it("pins the version and constants", () => {
    expect(MARK_MONITOR_VERSION).toBe("perp-mark-monitor/v1");
    expect(MARK_MONITOR_LOOKBACK_MINUTES).toBe(10);
    expect(MARK_STALE_AFTER_MS).toBe(180_000);
  });

  it("lists closed minutes oldest first and excludes the open minute", () => {
    expect(closedMinuteOpenTimes(at(12, 0, 30), 3)).toEqual([at(11, 57), at(11, 58), at(11, 59)]);
  });

  it("excludes the new minute exactly on a boundary", () => {
    expect(closedMinuteOpenTimes(at(12, 0), 2)).toEqual([at(11, 58), at(11, 59)]);
    expect(closedMinuteOpenTimes(at(12, 0, 0, 1), 1)).toEqual([at(11, 59)]);
  });

  it("rejects a bad count or time", () => {
    expect(() => closedMinuteOpenTimes(at(12, 0), 0)).toThrow();
    expect(() => closedMinuteOpenTimes(Number.NaN, 3)).toThrow();
  });

  it("is FRESH at exactly 3 minutes and STALE one millisecond later", () => {
    const newest = at(11, 56); // closes 11:57
    expect(assessMarkFreshness({ nowMs: at(12, 0), newestMinuteOpenTime: newest })).toEqual({ status: "FRESH", ageMs: 180_000 });
    expect(assessMarkFreshness({ nowMs: at(12, 0, 0, 1), newestMinuteOpenTime: newest })).toEqual({ status: "STALE", ageMs: 180_001 });
  });

  it("is NO_DATA, never FRESH, without any tick", () => {
    expect(assessMarkFreshness({ nowMs: at(12, 0), newestMinuteOpenTime: null })).toEqual({ status: "NO_DATA", ageMs: null });
  });

  it("counts closed minutes without a tick in the window", () => {
    const present = [at(11, 55), at(11, 56), at(11, 58)];
    expect(countMissingMinutes({ nowMs: at(12, 0, 30), windowMinutes: 5, presentMinuteOpenTimes: present })).toBe(2);
  });

  it("ignores ticks outside the window and duplicates", () => {
    expect(countMissingMinutes({ nowMs: at(12, 0), windowMinutes: 2, presentMinuteOpenTimes: [at(11, 59), at(11, 59), at(9, 0)] })).toBe(1);
  });
});

describe("parseKrakenJsonText (node-free module)", () => {
  it("keeps decimal numbers as exact source text and integers as numbers", () => {
    expect(parseKrakenJsonText('{"a":0.000000000000000123,"t":1765627200000}')).toEqual({ a: "0.000000000000000123", t: 1765627200000 });
  });
});
