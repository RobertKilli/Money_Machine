import { parseKrakenFundingRates, parseKrakenMarkCandles, type StoredMarkBar } from "@/application/futures/kraken-perp-parser";
import type { FundingCarryHour, FundingCarryStudyInput } from "@/domain/research/funding-carry-paper-study";
import { BAR_INTERVAL_MS } from "@/domain/futures/policies";

export const FUNDING_CARRY_INPUT_ADAPTER_VERSION = "funding-carry-input-adapter/v1" as const;

export interface FundingCarryParsedInput {
  readonly spotResponses: readonly unknown[];
  readonly markResponses: readonly unknown[];
  readonly fundingResponse: unknown;
  readonly fetchedAt: number;
}

function parseCandleResponses(responses: readonly unknown[], fetchedAt: number, label: string): readonly StoredMarkBar[] {
  if (responses.length === 0) throw new Error(`${label}_RESPONSES_MISSING`);
  const candles = responses.flatMap((response, index) => {
    if (!response || typeof response !== "object" || Array.isArray(response) || !Array.isArray((response as { candles?: unknown }).candles)) throw new Error(`${label}_RESPONSE_INVALID:${index}`);
    return (response as { candles: unknown[] }).candles;
  });
  const parsed = parseKrakenMarkCandles({ candles }, { instrumentId: "BTC-USD-PERP", fetchedAt });
  if (parsed.status !== "OK") throw new Error(`${label}_PARSE_${parsed.reason}`);
  const byOpen = new Set<number>();
  for (const bar of parsed.bars) {
    if (byOpen.has(bar.openTime)) throw new Error(`${label}_DUPLICATE_CANDLE:${bar.openTime}`);
    byOpen.add(bar.openTime);
  }
  return parsed.bars;
}

/**
 * Pure offline adapter for the existing Kraken funding and candle parsers.
 * Historical candle availability is assigned to interval end per the registration.
 */
export function prepareFundingCarryStudyInput(input: FundingCarryParsedInput): FundingCarryStudyInput {
  if (!Number.isSafeInteger(input.fetchedAt) || input.fetchedAt < 0) throw new Error("FETCHED_AT_INVALID");
  const spot = parseCandleResponses(input.spotResponses, input.fetchedAt, "SPOT");
  const marks = parseCandleResponses(input.markResponses, input.fetchedAt, "MARK");
  const spotByOpen = new Map(spot.map((bar) => [bar.openTime, bar]));
  if (spot.length !== marks.length) throw new Error("SPOT_MARK_HOUR_COUNT_MISMATCH");
  const hours: FundingCarryHour[] = marks.map((mark, index) => {
    const spotBar = spotByOpen.get(mark.openTime);
    if (!spotBar || spotBar.closeTime !== mark.closeTime) throw new Error(`SPOT_MARK_HOUR_MISMATCH:${mark.openTime}`);
    if (index > 0 && mark.openTime !== marks[index - 1]!.closeTime) throw new Error(`MARK_HOURLY_GAP:${mark.openTime}`);
    if (index > 0 && spotBar.openTime !== spot[index - 1]!.closeTime) throw new Error(`SPOT_HOURLY_GAP:${spotBar.openTime}`);
    return Object.freeze({
      openTime: mark.openTime,
      closeTime: mark.closeTime,
      spotClosePriceAtoms: spotBar.closePriceAtoms,
      perpMarkPriceAtoms: mark.closePriceAtoms,
    });
  });
  if (hours.some((hour) => hour.closeTime - hour.openTime !== BAR_INTERVAL_MS)) throw new Error("STUDY_INTERVAL_INVALID");

  const funding = parseKrakenFundingRates(input.fundingResponse, { instrumentId: "BTC-USD-PERP", fetchedAt: input.fetchedAt, includeHistorical: true });
  if (funding.status !== "OK") throw new Error(`FUNDING_PARSE_${funding.reason}`);
  return Object.freeze({ hours: Object.freeze(hours), funding: funding.events });
}
