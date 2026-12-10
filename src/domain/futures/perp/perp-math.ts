import { ceilingDivision, floorDivision } from "@/domain/financial/rounding";
import { price, type Price } from "@/domain/financial/price";
import type { DirectionalInstrumentId } from "../policies";
import type { PerpInstrument } from "./perp-policies";

export type PerpSide = "LONG" | "SHORT";

export interface PerpPosition {
  readonly positionId: string;
  readonly instrumentId: DirectionalInstrumentId;
  readonly side: PerpSide;
  readonly quantityAtoms: bigint;
  readonly entryPrice: Price;
  readonly leverage: bigint;
  readonly marginMinor: bigint;
  readonly stopPrice: Price;
  readonly liquidationPrice: Price;
  readonly openedAt: number;
}

const BPS = 10_000n;

/** 10^(quantityScale + priceScale): converts quantity atoms × price atoms to quote minor units. */
function unitDivisor(instrument: PerpInstrument): bigint {
  return 10n ** BigInt(instrument.quantityScale + instrument.priceScale);
}

export function notionalMinor(quantityAtoms: bigint, at: Price, instrument: PerpInstrument, mode: "FLOOR" | "CEIL"): bigint {
  const product = quantityAtoms * at.priceAtoms;
  return mode === "FLOOR" ? floorDivision(product, unitDivisor(instrument)) : ceilingDivision(product, unitDivisor(instrument));
}

export function initialMarginMinor(notional: bigint, leverage: bigint): bigint {
  return ceilingDivision(notional, leverage);
}

export function unrealizedPnlMinor(position: PerpPosition, mark: Price, instrument: PerpInstrument): bigint {
  const move = position.quantityAtoms * (mark.priceAtoms - position.entryPrice.priceAtoms);
  return floorDivision(position.side === "LONG" ? move : -move, unitDivisor(instrument));
}

export function maintenanceMarginMinor(position: PerpPosition, mark: Price, instrument: PerpInstrument): bigint {
  return ceilingDivision(notionalMinor(position.quantityAtoms, mark, instrument, "CEIL") * instrument.maintenanceMarginBps, BPS);
}

/**
 * Price where margin + unrealized P&L equals maintenance margin.
 * LONG: P = (q·E − M·D)·10000 / (q·(10000 − mm)), rounded up.
 * SHORT: P = (M·D + q·E)·10000 / (q·(10000 + mm)), rounded down.
 * A fully margined long has no positive solution and is clamped to one price atom.
 */
export function liquidationPrice(
  side: PerpSide,
  quantityAtoms: bigint,
  entryPrice: Price,
  marginMinor: bigint,
  instrument: PerpInstrument,
): Price {
  const marginInPriceUnits = marginMinor * unitDivisor(instrument);
  const entryValue = quantityAtoms * entryPrice.priceAtoms;
  const mm = instrument.maintenanceMarginBps;
  const atoms = side === "LONG"
    ? ceilingDivision((entryValue - marginInPriceUnits) * BPS, quantityAtoms * (BPS - mm))
    : floorDivision((marginInPriceUnits + entryValue) * BPS, quantityAtoms * (BPS + mm));
  return price(entryPrice.currencyCode, atoms > 0n ? atoms : 1n, entryPrice.priceScale);
}

/** Throws PRICE_UNIT_MISMATCH unless the price is in the instrument's quote currency and price scale. */
export function assertPriceUnit(value: Price, instrument: PerpInstrument): void {
  if (value.currencyCode !== instrument.quoteCurrency || value.priceScale !== instrument.priceScale) {
    throw new Error(`PRICE_UNIT_MISMATCH: expected ${instrument.quoteCurrency} at price scale ${instrument.priceScale} for ${instrument.instrumentId}`);
  }
}

export function isLiquidated(position: PerpPosition, mark: Price): boolean {
  return position.side === "LONG"
    ? mark.priceAtoms <= position.liquidationPrice.priceAtoms
    : mark.priceAtoms >= position.liquidationPrice.priceAtoms;
}
