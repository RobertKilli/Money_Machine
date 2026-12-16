import type { MinuteMark } from "@/domain/futures/directional-scoring";
// Parsers for Kraken Derivatives public market data (kraken-perp-public/v1).
// Pure and deterministic: no network, no clock. Fail closed on anything unexpected.
import type { FundingEvent } from "@/domain/futures/mark-bars";
import { BAR_INTERVAL_MS, type DirectionalInstrumentId } from "@/domain/futures/policies";

export const KRAKEN_PERP_PARSER_VERSION = "kraken-perp-public/v1" as const;

export const KRAKEN_PERP_SYMBOLS: Readonly<Record<DirectionalInstrumentId, "PF_XBTUSD" | "PF_ETHUSD">> = Object.freeze({
  "BTC-USD-PERP": "PF_XBTUSD",
  "ETH-USD-PERP": "PF_ETHUSD",
});

/** A candle is used only when it closed at least this long before the fetch. */
export const KRAKEN_CANDLE_SETTLE_MS = 60_000;
const PRICE_SCALE = 2;
const MAX_DECIMAL_SCALE = 18;
const MAX_EXPONENT = 30;
/** Funding older than this is not re-read each tick; scoring never looks further back. */
export const KRAKEN_FUNDING_LOOKBACK_MS = 200 * 3_600_000;

export interface StoredMarkBar {
  readonly instrumentId: DirectionalInstrumentId;
  readonly openTime: number;
  readonly closeTime: number;
  readonly closePriceAtoms: bigint;
  readonly priceScale: typeof PRICE_SCALE;
  readonly closeOriginal: string;
  /** When Money Machine fetched it, not when Kraken published it. */
  readonly availableAt: number;
}

export interface SignedDecimal {
  readonly coefficient: bigint;
  readonly scale: number;
  readonly original: string;
}

/** Exact plain decimal string, as Kraken sends candle prices. */
export function parseSignedDecimal(value: unknown): SignedDecimal | null {
  if (typeof value !== "string" || /[eE]/.test(value)) return null;
  return parseExactDecimal(value);
}

/**
 * Exact decimal for funding rates, which Kraken sends as JSON numbers: the exact source text
 * (plain or exponent form, from parseKrakenJsonText) or a safe integer. Never via floating point.
 */
export function parseFundingDecimal(value: unknown): SignedDecimal | null {
  if (typeof value === "number" && Number.isSafeInteger(value)) return parseExactDecimal(String(value));
  return typeof value === "string" ? parseExactDecimal(value) : null;
}

function parseExactDecimal(value: string): SignedDecimal | null {
  const match = /^(-?)(\d+)(?:\.(\d+))?(?:[eE]([+-]?\d{1,3}))?$/.exec(value);
  if (!match) return null;
  const fraction = match[3] ?? "";
  const exponent = match[4] === undefined ? 0 : Number(match[4]);
  if (Math.abs(exponent) > MAX_EXPONENT) return null;
  let magnitude = BigInt(`${match[2]}${fraction}`);
  let scale = fraction.length - exponent;
  if (scale < 0) { magnitude *= 10n ** BigInt(-scale); scale = 0; }
  if (scale > MAX_DECIMAL_SCALE) return null;
  return Object.freeze({ coefficient: match[1] === "-" ? -magnitude : magnitude, scale, original: value });
}

/** Re-scales toward negative infinity for positives (FLOOR); callers only pass positive prices. */
function toScaleFloor(decimal: SignedDecimal, scale: number): bigint {
  if (decimal.scale <= scale) return decimal.coefficient * 10n ** BigInt(scale - decimal.scale);
  const divisor = 10n ** BigInt(decimal.scale - scale);
  const quotient = decimal.coefficient / divisor;
  return decimal.coefficient < 0n && decimal.coefficient % divisor !== 0n ? quotient - 1n : quotient;
}

const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export type CandleParseResult =
  | { readonly status: "OK"; readonly bars: readonly StoredMarkBar[]; readonly droppedUnclosed: number }
  | { readonly status: "INVALID"; readonly reason: string };

export function parseKrakenMarkCandles(json: unknown, input: { readonly instrumentId: DirectionalInstrumentId; readonly fetchedAt: number }): CandleParseResult {
  const invalid = (reason: string): CandleParseResult => Object.freeze({ status: "INVALID", reason });
  if (!isRecord(json) || !Array.isArray(json.candles)) return invalid("CANDLES_MISSING");
  const bars: StoredMarkBar[] = [];
  const seen = new Set<number>();
  let droppedUnclosed = 0;
  for (const candle of json.candles) {
    if (!isRecord(candle) || typeof candle.time !== "number" || !Number.isSafeInteger(candle.time)) return invalid("CANDLE_TIME_INVALID");
    const openTime = candle.time;
    if (openTime % BAR_INTERVAL_MS !== 0) return invalid("CANDLE_TIME_MISALIGNED");
    if (seen.has(openTime)) return invalid("CANDLE_DUPLICATE");
    seen.add(openTime);
    const close = parseSignedDecimal(candle.close);
    if (!close || close.coefficient <= 0n) return invalid("CANDLE_CLOSE_INVALID");
    const closePriceAtoms = toScaleFloor(close, PRICE_SCALE);
    if (closePriceAtoms <= 0n) return invalid("CANDLE_CLOSE_TOO_SMALL");
    const closeTime = openTime + BAR_INTERVAL_MS;
    if (closeTime > input.fetchedAt - KRAKEN_CANDLE_SETTLE_MS) {
      droppedUnclosed += 1;
      continue;
    }
    bars.push(Object.freeze({
      instrumentId: input.instrumentId, openTime, closeTime, closePriceAtoms, priceScale: PRICE_SCALE,
      closeOriginal: close.original, availableAt: input.fetchedAt,
    }));
  }
  bars.sort((a, b) => a.openTime - b.openTime);
  return Object.freeze({ status: "OK", bars: Object.freeze(bars), droppedUnclosed });
}

export type FundingParseResult =
  | { readonly status: "OK"; readonly events: readonly FundingEvent[] }
  | { readonly status: "UNAVAILABLE" | "INVALID"; readonly reason: string };

function parseIsoTimestamp(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const parsed = Date.parse(value);
  // Kraken writes "2026-12-10T22:00:00Z" (no milliseconds); accept that and the full ISO form, nothing looser.
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString().replace(".000Z", "Z") !== value.replace(".000Z", "Z")) return null;
  return parsed;
}

export function parseKrakenFundingRates(json: unknown, input: { readonly instrumentId: DirectionalInstrumentId; readonly fetchedAt: number; readonly includeHistorical?: boolean }): FundingParseResult {
  const invalid = (reason: string): FundingParseResult => Object.freeze({ status: "INVALID", reason });
  if (!isRecord(json) || json.result !== "success" || !Array.isArray(json.rates)) return invalid("FUNDING_RESPONSE_INVALID");
  const parsed: { start: number; ratePpm: bigint }[] = [];
  for (const rate of json.rates) {
    if (!isRecord(rate)) return invalid("FUNDING_RATE_INVALID");
    const start = parseIsoTimestamp(rate.timestamp);
    if (start === null) return invalid("FUNDING_TIMESTAMP_INVALID");
    const relative = parseFundingDecimal(rate.relativeFundingRate);
    if (!relative) return invalid("FUNDING_RATE_INVALID");
    // ppm = relative × 10^6, truncated toward zero (BigInt division).
    const ratePpm = relative.scale <= 6
      ? relative.coefficient * 10n ** BigInt(6 - relative.scale)
      : relative.coefficient / 10n ** BigInt(relative.scale - 6);
    parsed.push({ start, ratePpm });
  }
  parsed.sort((a, b) => a.start - b.start);
  // Only the recent window matters; a year of history would otherwise be re-checked every hour.
  const recent = input.includeHistorical === true
    ? parsed
    : parsed.filter((item) => item.start >= input.fetchedAt - KRAKEN_FUNDING_LOOKBACK_MS - 24 * BAR_INTERVAL_MS);
  if (recent.length < 2) return Object.freeze({ status: "UNAVAILABLE", reason: "FUNDING_SPACING_UNKNOWN" });
  const gaps = recent.slice(1).map((item, index) => item.start - recent[index].start);
  const spacing = Math.min(...gaps);
  // Kraken sometimes skips an hour; a skipped period is simply missing (scoring charges the fallback).
  if (spacing <= 0 || spacing % BAR_INTERVAL_MS !== 0 || gaps.some((gap) => gap % spacing !== 0)) {
    return Object.freeze({ status: "UNAVAILABLE", reason: "FUNDING_SPACING_NOT_CONSTANT" });
  }
  const events = recent
    .map((item) => Object.freeze({ instrumentId: input.instrumentId, fundingTime: item.start + spacing, ratePpm: item.ratePpm }))
    .filter((event) => event.fundingTime <= input.fetchedAt && (input.includeHistorical === true || event.fundingTime >= input.fetchedAt - KRAKEN_FUNDING_LOOKBACK_MS));
  return Object.freeze({ status: "OK", events: Object.freeze(events) });
}

export type MinuteMarkParseResult =
  | { readonly status: "OK"; readonly mark: MinuteMark }
  | { readonly status: "MISSING" }
  | { readonly status: "INVALID"; readonly reason: string };

/** The open of one 1-minute mark candle (time = minute open), floored to cents; exact, no floating point. */
export function parseKrakenMinuteMark(
  json: unknown,
  input: { readonly instrumentId: DirectionalInstrumentId; readonly minuteTime: number; readonly fetchedAt: number },
): MinuteMarkParseResult {
  if (!isRecord(json) || !Array.isArray(json.candles)) return Object.freeze({ status: "INVALID", reason: "MINUTE_RESPONSE_INVALID" });
  if (input.minuteTime > input.fetchedAt) return Object.freeze({ status: "MISSING" });
  const matches = json.candles.filter((item) => isRecord(item) && item.time === input.minuteTime);
  if (matches.length > 1) return Object.freeze({ status: "INVALID", reason: "MINUTE_DUPLICATE" });
  const candle = matches[0];
  if (!isRecord(candle)) return Object.freeze({ status: "MISSING" });
  const open = parseSignedDecimal(candle.open);
  if (!open || open.coefficient <= 0n) return Object.freeze({ status: "INVALID", reason: "MINUTE_PRICE_INVALID" });
  const priceAtoms = toScaleFloor(open, PRICE_SCALE);
  if (priceAtoms <= 0n) return Object.freeze({ status: "INVALID", reason: "MINUTE_PRICE_INVALID" });
  return Object.freeze({ status: "OK", mark: Object.freeze({ time: input.minuteTime, priceAtoms, priceScale: PRICE_SCALE }) });
}
