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

export function parseSignedDecimal(value: unknown): SignedDecimal | null {
  if (typeof value !== "string") return null;
  const match = /^(-?)(\d+)(?:\.(\d+))?$/.exec(value);
  if (!match) return null;
  const fraction = match[3] ?? "";
  if (fraction.length > MAX_DECIMAL_SCALE) return null;
  const magnitude = BigInt(`${match[2]}${fraction}`);
  return Object.freeze({ coefficient: match[1] === "-" ? -magnitude : magnitude, scale: fraction.length, original: value });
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
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== value) return null;
  return parsed;
}

export function parseKrakenFundingRates(json: unknown, input: { readonly instrumentId: DirectionalInstrumentId; readonly fetchedAt: number }): FundingParseResult {
  const invalid = (reason: string): FundingParseResult => Object.freeze({ status: "INVALID", reason });
  if (!isRecord(json) || json.result !== "success" || !Array.isArray(json.rates)) return invalid("FUNDING_RESPONSE_INVALID");
  const parsed: { start: number; ratePpm: bigint }[] = [];
  for (const rate of json.rates) {
    if (!isRecord(rate)) return invalid("FUNDING_RATE_INVALID");
    const start = parseIsoTimestamp(rate.timestamp);
    if (start === null) return invalid("FUNDING_TIMESTAMP_INVALID");
    const relative = parseSignedDecimal(rate.relativeFundingRate);
    if (!relative) return invalid("FUNDING_RATE_INVALID");
    // ppm = relative × 10^6, truncated toward zero (BigInt division).
    const ratePpm = relative.scale <= 6
      ? relative.coefficient * 10n ** BigInt(6 - relative.scale)
      : relative.coefficient / 10n ** BigInt(relative.scale - 6);
    parsed.push({ start, ratePpm });
  }
  parsed.sort((a, b) => a.start - b.start);
  if (parsed.length < 2) return Object.freeze({ status: "UNAVAILABLE", reason: "FUNDING_SPACING_UNKNOWN" });
  const spacing = parsed[1].start - parsed[0].start;
  if (spacing <= 0 || spacing % BAR_INTERVAL_MS !== 0 || parsed.some((item, index) => index > 0 && item.start - parsed[index - 1].start !== spacing)) {
    return Object.freeze({ status: "UNAVAILABLE", reason: "FUNDING_SPACING_NOT_CONSTANT" });
  }
  const events = parsed
    .map((item) => Object.freeze({ instrumentId: input.instrumentId, fundingTime: item.start + spacing, ratePpm: item.ratePpm }))
    .filter((event) => event.fundingTime <= input.fetchedAt);
  return Object.freeze({ status: "OK", events: Object.freeze(events) });
}
