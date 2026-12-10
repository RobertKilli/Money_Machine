import type { Price } from "@/domain/financial/price";
import type { DirectionalInstrumentId } from "../policies";
import { fillOpen } from "./perp-execution";
import { initialMarginMinor, liquidationPrice, type PerpSide } from "./perp-math";
import { getPerpInstrument, PERP_RISK_PARAMS, PERP_RISK_POLICY_VERSION, type PerpInstrument } from "./perp-policies";

export interface PerpProposal {
  readonly instrumentId: DirectionalInstrumentId;
  readonly side: PerpSide;
  readonly quantityAtoms: bigint;
  readonly leverage: bigint;
  readonly referenceMark: Price;
  readonly markAvailableAt: number;
  readonly stopPrice: Price;
  readonly decisionTimestamp: number;
}

export interface PerpRiskContext {
  readonly paperOnly: boolean;
  readonly accountActive: boolean;
  readonly equityMinor: bigint;
  readonly cashMinor: bigint;
  readonly marginInUseMinor: bigint;
  readonly openInstrumentIds: readonly string[];
  readonly dayStartEquityMinor: bigint;
  readonly highWaterEquityMinor: bigint;
  readonly maxPriceAgeMs: number;
}

export type PerpRiskCode =
  | "ACCOUNT_NOT_PAPER"
  | "ACCOUNT_NOT_ACTIVE"
  | "UNKNOWN_INSTRUMENT"
  | "PRICE_UNIT_MISMATCH"
  | "PRICE_STALE"
  | "LOOKAHEAD_PRICE"
  | "INVALID_QUANTITY"
  | "LEVERAGE_ABOVE_CAP"
  | "POSITION_MARGIN_LIMIT"
  | "TOTAL_MARGIN_LIMIT"
  | "INSUFFICIENT_CASH"
  | "STOP_MISSING_OR_WRONG_SIDE"
  | "STOP_TOO_WIDE"
  | "LIQUIDATION_TOO_CLOSE"
  | "POSITION_ALREADY_OPEN"
  | "DAILY_LOSS_HALT"
  | "DRAWDOWN_PAUSE";

export interface PerpRiskViolation {
  readonly code: PerpRiskCode;
  readonly message: string;
}

export interface PerpRiskDecision {
  readonly policyVersion: typeof PERP_RISK_POLICY_VERSION;
  readonly disposition: "APPROVE" | "REJECT";
  readonly violations: readonly PerpRiskViolation[];
}

const BPS = 10_000n;

function abs(value: bigint): bigint {
  return value < 0n ? -value : value;
}

/** Liquidation must sit at least `minLiquidationToStopMultiple` × the stop distance away from entry. */
export function liquidationDistanceOk(entryAtoms: bigint, stopAtoms: bigint, liquidationAtoms: bigint): boolean {
  return abs(entryAtoms - liquidationAtoms) >= PERP_RISK_PARAMS.minLiquidationToStopMultiple * abs(entryAtoms - stopAtoms);
}

function decide(violations: PerpRiskViolation[]): PerpRiskDecision {
  return Object.freeze({
    policyVersion: PERP_RISK_POLICY_VERSION,
    disposition: violations.length ? "REJECT" : "APPROVE",
    violations: Object.freeze(violations.map((violation) => Object.freeze(violation))),
  });
}

export function assessPerpProposal(proposal: PerpProposal, context: PerpRiskContext): PerpRiskDecision {
  const p = PERP_RISK_PARAMS;
  const violations: PerpRiskViolation[] = [];
  const add = (code: PerpRiskCode, message: string) => violations.push({ code, message });

  let instrument: PerpInstrument;
  try {
    instrument = getPerpInstrument(proposal.instrumentId);
  } catch {
    add("UNKNOWN_INSTRUMENT", `${proposal.instrumentId} is not in the perp instrument registry`);
    return decide(violations);
  }
  for (const value of [proposal.referenceMark, proposal.stopPrice]) {
    if (value.currencyCode !== instrument.quoteCurrency || value.priceScale !== instrument.priceScale) {
      add("PRICE_UNIT_MISMATCH", "Mark and stop must use the instrument's quote currency and price scale");
      return decide(violations);
    }
  }

  if (!context.paperOnly) add("ACCOUNT_NOT_PAPER", "Only PAPER accounts may hold simulated futures positions");
  if (!context.accountActive) add("ACCOUNT_NOT_ACTIVE", "Financial account is not active");
  if (proposal.markAvailableAt > proposal.decisionTimestamp) add("LOOKAHEAD_PRICE", "Mark was not available at decision time");
  else if (proposal.decisionTimestamp - proposal.markAvailableAt > context.maxPriceAgeMs) add("PRICE_STALE", "Mark is older than the allowed price age");
  if (context.openInstrumentIds.includes(proposal.instrumentId)) add("POSITION_ALREADY_OPEN", "A position in this instrument is already open");

  const dayStart = context.dayStartEquityMinor;
  if (dayStart > 0n && (dayStart - context.equityMinor) * BPS >= dayStart * p.dailyLossHaltBps) {
    add("DAILY_LOSS_HALT", "Daily loss limit reached; no new positions today");
  }
  const highWater = context.highWaterEquityMinor;
  if (highWater > 0n && (highWater - context.equityMinor) * BPS >= highWater * p.drawdownPauseBps) {
    add("DRAWDOWN_PAUSE", "Drawdown from high-water equity reached the pause level");
  }

  const leverageCap = instrument.maxLeverage < p.maxLeverage ? instrument.maxLeverage : p.maxLeverage;
  if (proposal.leverage < 1n || proposal.leverage > leverageCap) add("LEVERAGE_ABOVE_CAP", `Leverage must be an integer from 1 to ${leverageCap}`);

  if (proposal.quantityAtoms <= 0n || proposal.quantityAtoms % instrument.minimumQuantityIncrementAtoms !== 0n) {
    add("INVALID_QUANTITY", "Quantity must be positive and aligned to the minimum increment");
    return decide(violations);
  }

  const fill = fillOpen(proposal.side, proposal.quantityAtoms, proposal.referenceMark, instrument);
  const leverage = proposal.leverage >= 1n ? proposal.leverage : 1n;
  const margin = initialMarginMinor(fill.notionalMinor, leverage);
  if (margin * BPS > context.equityMinor * p.maxPositionMarginBpsOfEquity) add("POSITION_MARGIN_LIMIT", "Margin exceeds the per-position share of equity");
  if ((context.marginInUseMinor + margin) * BPS > context.equityMinor * p.maxTotalMarginBpsOfEquity) add("TOTAL_MARGIN_LIMIT", "Total margin in use would exceed its share of equity");
  if (margin + fill.feeMinor > context.cashMinor) add("INSUFFICIENT_CASH", "Margin plus fee exceeds available cash");

  const entry = fill.executionPrice.priceAtoms;
  const stop = proposal.stopPrice.priceAtoms;
  const stopOnLosingSide = proposal.side === "LONG" ? stop < entry : stop > entry;
  if (!stopOnLosingSide) {
    add("STOP_MISSING_OR_WRONG_SIDE", "Stop must be on the losing side of the entry price");
  } else {
    if (abs(entry - stop) * BPS > entry * p.maxStopDistanceBps) add("STOP_TOO_WIDE", "Stop is further from entry than allowed");
    const liquidation = liquidationPrice(proposal.side, proposal.quantityAtoms, fill.executionPrice, margin, instrument);
    if (!liquidationDistanceOk(entry, stop, liquidation.priceAtoms)) add("LIQUIDATION_TOO_CLOSE", "Liquidation price is too close relative to the stop");
  }

  return decide(violations);
}
