import { price } from "@/domain/financial/price";
import type { MarkBar } from "@/domain/futures/mark-bars";
import { BAR_INTERVAL_MS, type DirectionalInstrumentId } from "@/domain/futures/policies";

// Synthetic fixture data only. Prices are USD minor units at priceScale 2 (10_000_000 = $100,000.00).
export const FIXTURE_START_PRICE_ATOMS = 10_000_000n;
export const FIXTURE_AVAILABILITY_DELAY_MS = 60_000;

export function barsFromCloses(
  instrumentId: DirectionalInstrumentId,
  startOpenTime: number,
  closes: readonly bigint[],
): MarkBar[] {
  return closes.map((priceAtoms, index) => {
    const openTime = startOpenTime + index * BAR_INTERVAL_MS;
    const closeTime = openTime + BAR_INTERVAL_MS;
    return {
      instrumentId,
      openTime,
      closeTime,
      availableAt: closeTime + FIXTURE_AVAILABILITY_DELAY_MS,
      close: price("USD", priceAtoms, 2),
    };
  });
}

function series(
  instrumentId: DirectionalInstrumentId,
  startOpenTime: number,
  count: number,
  closeAt: (index: number) => bigint,
): MarkBar[] {
  return barsFromCloses(instrumentId, startOpenTime, Array.from({ length: count }, (_, index) => closeAt(index)));
}

/** +$100 per bar (about 10 bps). */
export function risingSeries(instrumentId: DirectionalInstrumentId, startOpenTime: number, count: number): MarkBar[] {
  return series(instrumentId, startOpenTime, count, (i) => FIXTURE_START_PRICE_ATOMS + BigInt(i) * 10_000n);
}

/** -$100 per bar (about 10 bps). */
export function fallingSeries(instrumentId: DirectionalInstrumentId, startOpenTime: number, count: number): MarkBar[] {
  return series(instrumentId, startOpenTime, count, (i) => FIXTURE_START_PRICE_ATOMS - BigInt(i) * 10_000n);
}

export function flatSeries(instrumentId: DirectionalInstrumentId, startOpenTime: number, count: number): MarkBar[] {
  return series(instrumentId, startOpenTime, count, () => FIXTURE_START_PRICE_ATOMS);
}

/** Alternates ±$2,000 around the start price (about 200 bps per bar). */
export function choppySeries(instrumentId: DirectionalInstrumentId, startOpenTime: number, count: number): MarkBar[] {
  return series(instrumentId, startOpenTime, count, (i) => FIXTURE_START_PRICE_ATOMS + (i % 2 === 0 ? 200_000n : -200_000n));
}
