import { basisPoints } from "@/domain/financial/basis-points";
import type { Price } from "@/domain/financial/price";
import { buyExecutionPrice, ceilingDivision, floorDivision, sellExecutionPrice } from "@/domain/financial/rounding";
import { notionalMinor, type PerpPosition, type PerpSide } from "./perp-math";
import { PERP_EXECUTION_PARAMS, type PerpInstrument } from "./perp-policies";

export interface PerpFill {
  readonly side: "BUY" | "SELL";
  readonly quantityAtoms: bigint;
  readonly referenceMark: Price;
  readonly executionPrice: Price;
  readonly notionalMinor: bigint;
  readonly feeMinor: bigint;
}

const BPS = 10_000n;
const PPM = 1_000_000n;

function fill(side: "BUY" | "SELL", quantityAtoms: bigint, mark: Price, instrument: PerpInstrument): PerpFill {
  const half = basisPoints(PERP_EXECUTION_PARAMS.halfSpreadBps);
  const slip = basisPoints(PERP_EXECUTION_PARAMS.slippageBps);
  const executionPrice = side === "BUY" ? buyExecutionPrice(mark, half, slip) : sellExecutionPrice(mark, half, slip);
  const notional = notionalMinor(quantityAtoms, executionPrice, instrument, "CEIL");
  const fee = ceilingDivision(notional * PERP_EXECUTION_PARAMS.takerFeeBps, BPS);
  return Object.freeze({
    side,
    quantityAtoms,
    referenceMark: mark,
    executionPrice,
    notionalMinor: notional,
    feeMinor: fee > 0n ? fee : 1n,
  });
}

export function fillOpen(side: PerpSide, quantityAtoms: bigint, mark: Price, instrument: PerpInstrument): PerpFill {
  return fill(side === "LONG" ? "BUY" : "SELL", quantityAtoms, mark, instrument);
}

export function fillClose(position: PerpPosition, mark: Price, instrument: PerpInstrument): PerpFill {
  return fill(position.side === "LONG" ? "SELL" : "BUY", position.quantityAtoms, mark, instrument);
}

/** Realized P&L before fees, from entry and close execution prices, rounded down. */
export function realizedPnlMinor(position: PerpPosition, closeFill: PerpFill, instrument: PerpInstrument): bigint {
  const move = position.quantityAtoms * (closeFill.executionPrice.priceAtoms - position.entryPrice.priceAtoms);
  const divisor = 10n ** BigInt(instrument.quantityScale + instrument.priceScale);
  return floorDivision(position.side === "LONG" ? move : -move, divisor);
}

/** Signed funding cost to the position (positive = paid, rounded up; negative = received, rounded down in size). */
export function fundingPaymentMinor(position: PerpPosition, mark: Price, ratePpm: bigint, instrument: PerpInstrument): bigint {
  const pays = position.side === "LONG" ? ratePpm > 0n : ratePpm < 0n;
  const notionalTimesRate = notionalMinor(position.quantityAtoms, mark, instrument, pays ? "CEIL" : "FLOOR") * ratePpm;
  const cost = position.side === "LONG" ? notionalTimesRate : -notionalTimesRate;
  return cost >= 0n ? ceilingDivision(cost, PPM) : -floorDivision(-cost, PPM);
}
