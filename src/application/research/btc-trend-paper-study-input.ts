import type { BtcTrendStudyInput } from "@/domain/research/btc-trend-paper-study";
import { parseKrakenFundingRates, parseKrakenMarkCandles } from "@/application/futures/kraken-perp-parser";

export interface BtcTrendParsedInput {
  readonly markResponses: readonly unknown[];
  readonly fundingResponse: unknown;
  readonly fetchedAt: number;
}

export function prepareBtcTrendStudyInput(input: BtcTrendParsedInput): BtcTrendStudyInput {
  if (!Number.isSafeInteger(input.fetchedAt) || input.fetchedAt < 0) throw new Error("FETCHED_AT_INVALID");
  if (input.markResponses.length === 0) throw new Error("MARK_RESPONSES_MISSING");
  const candles = input.markResponses.flatMap((response, index) => {
    if (!response || typeof response !== "object" || Array.isArray(response) ||
        !Array.isArray((response as { candles?: unknown }).candles)) throw new Error(`MARK_RESPONSE_INVALID:${index}`);
    return (response as { candles: unknown[] }).candles;
  });
  const parsedMarks = parseKrakenMarkCandles({ candles }, { instrumentId: "BTC-USD-PERP", fetchedAt: input.fetchedAt });
  if (parsedMarks.status !== "OK") throw new Error(`MARK_PARSE_${parsedMarks.reason}`);
  const seen = new Set<number>();
  for (const bar of parsedMarks.bars) {
    if (seen.has(bar.openTime)) throw new Error(`MARK_DUPLICATE_CANDLE:${bar.openTime}`);
    seen.add(bar.openTime);
  }
  const funding = parseKrakenFundingRates(input.fundingResponse, {
    instrumentId: "BTC-USD-PERP",
    fetchedAt: input.fetchedAt,
    includeHistorical: true,
  });
  if (funding.status !== "OK") throw new Error(`FUNDING_PARSE_${funding.reason}`);
  return Object.freeze({
    hours: Object.freeze(parsedMarks.bars.map((bar) => Object.freeze({
      openTime: bar.openTime,
      closeTime: bar.closeTime,
      closePriceAtoms: bar.closePriceAtoms,
    }))),
    funding: funding.events,
  });
}
