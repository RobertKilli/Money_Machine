import type { Price } from "@/domain/financial/price";
import { BAR_INTERVAL_MS, type DirectionalInstrumentId } from "./policies";

export interface MarkBar {
  readonly instrumentId: DirectionalInstrumentId;
  readonly openTime: number;
  readonly closeTime: number;
  readonly availableAt: number;
  readonly close: Price;
}

/** Signed funding rate in parts per million of notional; positive means longs pay shorts. */
export interface FundingEvent {
  readonly instrumentId: DirectionalInstrumentId;
  readonly fundingTime: number;
  readonly ratePpm: bigint;
}

export function validateMarkBarSeries(bars: readonly MarkBar[]): readonly MarkBar[] {
  if (bars.length === 0) throw new Error("EMPTY_SERIES: a mark-bar series needs at least one bar");
  const first = bars[0];
  bars.forEach((bar, index) => {
    if (bar.instrumentId !== first.instrumentId) {
      throw new Error(`MIXED_INSTRUMENT: bar ${index} is ${bar.instrumentId}, expected ${first.instrumentId}`);
    }
    if (bar.close.currencyCode !== first.close.currencyCode || bar.close.priceScale !== first.close.priceScale) {
      throw new Error(`MIXED_PRICE_UNIT: bar ${index} price unit differs from the first bar`);
    }
    if (bar.closeTime - bar.openTime !== BAR_INTERVAL_MS) {
      throw new Error(`INVALID_BAR_INTERVAL: bar ${index} does not span exactly ${BAR_INTERVAL_MS} ms`);
    }
    if (bar.availableAt < bar.closeTime) {
      throw new Error(`AVAILABLE_BEFORE_CLOSE: bar ${index} is available before it closes`);
    }
    if (index > 0 && bar.openTime !== bars[index - 1].closeTime) {
      throw new Error(`NON_CONTIGUOUS_BARS: bar ${index} does not follow bar ${index - 1}`);
    }
    if (index > 0 && bar.availableAt <= bars[index - 1].availableAt) {
      throw new Error(`AVAILABILITY_OUT_OF_ORDER: bar ${index} is not available strictly after bar ${index - 1}`);
    }
  });
  return Object.freeze([...bars]);
}

export function barsAvailableAt(bars: readonly MarkBar[], decisionTimestamp: number): readonly MarkBar[] {
  return bars.filter((bar) => bar.availableAt <= decisionTimestamp);
}

export function validateFundingEvents(events: readonly FundingEvent[]): readonly FundingEvent[] {
  const seen = new Set<string>();
  events.forEach((event, index) => {
    const key = `${event.instrumentId}@${event.fundingTime}`;
    if (seen.has(key)) throw new Error(`DUPLICATE_FUNDING_EVENT: event ${index} repeats ${key}`);
    seen.add(key);
  });
  return Object.freeze([...events]);
}
