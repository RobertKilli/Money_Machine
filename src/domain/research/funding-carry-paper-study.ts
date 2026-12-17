import { ceilingDivision, floorDivision } from "@/domain/financial/rounding";
import type { FundingEvent } from "@/domain/futures/mark-bars";
import { BAR_INTERVAL_MS, DIRECTIONAL_COST_PARAMS } from "@/domain/futures/policies";

export const FUNDING_CARRY_ACCOUNTING_VERSION = "funding-carry-accounting/v1" as const;
export const FUNDING_CARRY_SIGNAL_VERSION = "funding-carry-signal/v1" as const;

const BPS = 10_000n;
const PPM = 1_000_000n;
const HOURS_PER_YEAR = 8_760n;
const HOURS_PER_WINDOW = 168;
const MIN_OBSERVED_HOURS = 160;
const BTC_QUANTITY_SCALE = 4;
// Kraken parser close atoms are the decimal price × 10^2 (USD cents per BTC).
// Rescale quantity atoms only when converting a position to quote minor units.
const QUANTITY_PRICE_DIVISOR = 10n ** BigInt(BTC_QUANTITY_SCALE);
const FUNDING_CARRY_SPOT_TAKER_BPS = 80n;
const FUNDING_CARRY_PERP_COST_BPS_PER_SIDE =
  DIRECTIONAL_COST_PARAMS.takerFeeBpsPerSide +
  DIRECTIONAL_COST_PARAMS.halfSpreadBpsPerSide +
  DIRECTIONAL_COST_PARAMS.slippageBpsPerSide;
const REBALANCE_TRIGGER_BPS = 2_500n;
const REBALANCE_TARGET_BPS = 5_000n;
const LIQUIDATION_FLAG_BPS = 1_000n;
const S1_ENTRY_THRESHOLD_BPS = 1_000n;
const CASH_HURDLE_BPS = 400n;
const HOUR_MS = BAR_INTERVAL_MS;

export interface FundingCarryHour {
  /** UTC interval open. */
  readonly openTime: number;
  /** Price becomes available at this interval end. */
  readonly closeTime: number;
  /** Kraken Futures spot index close, USD cents per BTC. */
  readonly spotClosePriceAtoms: bigint;
  /** Kraken Futures mark close, USD cents per BTC. */
  readonly perpMarkPriceAtoms: bigint;
}

export interface FundingCarryStudyInput {
  readonly hours: readonly FundingCarryHour[];
  /** Kraken parser output. Positive rates mean longs pay and shorts receive. */
  readonly funding: readonly FundingEvent[];
  /** BTC quantity in 1e-4 BTC atoms; defaults to 1 BTC. */
  readonly unitQuantityAtoms?: bigint;
}

export interface FundingCarryStrategyResult {
  readonly strategy: "S0" | "S1";
  readonly accountingVersion: typeof FUNDING_CARRY_ACCOUNTING_VERSION;
  readonly signalVersion: typeof FUNDING_CARRY_SIGNAL_VERSION | null;
  readonly capitalMinor: bigint;
  readonly fundingPnlMinor: bigint;
  readonly basisPnlMinor: bigint;
  readonly costsMinor: bigint;
  readonly netPnlMinor: bigint;
  readonly annualisedReturnBps: bigint;
  readonly cashHurdleBps: typeof CASH_HURDLE_BPS;
  readonly negativeMonths: number;
  readonly carryCandidate: boolean;
  readonly entries: number;
  readonly exits: number;
  readonly rebalances: number;
  readonly maxDrawdownMinor: bigint;
  readonly worst24hAdverseMarkMoveBps: bigint;
  readonly liquidationFlag: boolean;
  readonly rebalanceFailure: boolean;
  readonly monthlyNetPnlMinor: Readonly<Record<string, bigint>>;
}

interface Position {
  spotQuantityAtoms: bigint;
  shortQuantityAtoms: bigint;
  /** Margin balance excludes the remaining short's unrealized P&L. */
  marginBalanceMinor: bigint;
  readonly entryPerpMarkAtoms: bigint;
  readonly enteredAt: number;
}

interface MutableResult {
  fundingPnlMinor: bigint;
  basisPnlMinor: bigint;
  costsMinor: bigint;
  entries: number;
  exits: number;
  rebalances: number;
  maxDrawdownMinor: bigint;
  liquidationFlag: boolean;
  rebalanceFailure: boolean;
  readonly monthlyNetPnlMinor: Record<string, bigint>;
}

function assertPositive(value: bigint, name: string): void {
  if (value <= 0n) throw new Error(`${name}_MUST_BE_POSITIVE`);
}

function notionalMinor(quantityAtoms: bigint, priceAtoms: bigint, rounding: "FLOOR" | "CEILING"): bigint {
  const product = quantityAtoms * priceAtoms;
  return rounding === "FLOOR"
    ? floorDivision(product, QUANTITY_PRICE_DIVISOR)
    : ceilingDivision(product, QUANTITY_PRICE_DIVISOR);
}

function costMinor(notional: bigint, bps: bigint): bigint {
  if (notional < 0n || bps < 0n) throw new Error("COST_INPUT_NEGATIVE");
  return ceilingDivision(notional * bps, BPS);
}

function shortFundingPnlMinor(notional: bigint, ratePpm: bigint): bigint {
  // Short receives positive funding rounded down and pays negative funding rounded up.
  return ratePpm >= 0n
    ? floorDivision(notional * ratePpm, PPM)
    : -ceilingDivision(notional * -ratePpm, PPM);
}

function spotQuantityForEqualNotional(targetNotionalMinor: bigint, spotPriceAtoms: bigint): bigint {
  const atoms = floorDivision(targetNotionalMinor * QUANTITY_PRICE_DIVISOR, spotPriceAtoms);
  return atoms;
}

function validateInput(input: FundingCarryStudyInput): readonly FundingCarryHour[] {
  if (input.hours.length < 2) throw new Error("STUDY_REQUIRES_AT_LEAST_TWO_HOURS");
  const hours = [...input.hours];
  for (let i = 0; i < hours.length; i++) {
    const hour = hours[i]!;
    if (!Number.isSafeInteger(hour.openTime) || !Number.isSafeInteger(hour.closeTime) ||
        hour.closeTime - hour.openTime !== HOUR_MS || hour.openTime % HOUR_MS !== 0) {
      throw new Error(`INVALID_STUDY_HOUR:${i}`);
    }
    assertPositive(hour.spotClosePriceAtoms, `SPOT_PRICE_${i}`);
    assertPositive(hour.perpMarkPriceAtoms, `PERP_MARK_${i}`);
    if (i > 0 && (hour.openTime !== hours[i - 1]!.closeTime)) throw new Error(`NON_CONTIGUOUS_STUDY_HOURS:${i}`);
  }
  const seen = new Set<number>();
  for (const event of input.funding) {
    if (event.instrumentId !== "BTC-USD-PERP" || !Number.isSafeInteger(event.fundingTime) || event.fundingTime % HOUR_MS !== 0) {
      throw new Error("FUNDING_EVENT_SCOPE_OR_TIME_INVALID");
    }
    if (seen.has(event.fundingTime)) throw new Error(`DUPLICATE_FUNDING_HOUR:${event.fundingTime}`);
    seen.add(event.fundingTime);
  }
  const unit = input.unitQuantityAtoms ?? 10n ** BigInt(BTC_QUANTITY_SCALE);
  if (unit <= 0n) throw new Error("UNIT_QUANTITY_MUST_BE_POSITIVE");
  return Object.freeze(hours);
}

function currentShortUnrealizedMinor(position: Position, mark: bigint): bigint {
  return floorDivision(position.shortQuantityAtoms * (position.entryPerpMarkAtoms - mark), QUANTITY_PRICE_DIVISOR);
}

function currentMarginEquityMinor(position: Position, mark: bigint): bigint {
  return position.marginBalanceMinor + currentShortUnrealizedMinor(position, mark);
}

function annualisedBps(netPnlMinor: bigint, capitalMinor: bigint, elapsedHours: number): bigint {
  return floorDivision(netPnlMinor * BPS * HOURS_PER_YEAR, capitalMinor * BigInt(elapsedHours));
}

function monthKey(timestamp: number): string {
  return new Date(timestamp).toISOString().slice(0, 7);
}

function maxDrawdown(values: readonly bigint[]): bigint {
  let peak = 0n;
  let largest = 0n;
  for (const value of values) {
    if (value > peak) peak = value;
    const drawdown = peak - value;
    if (drawdown > largest) largest = drawdown;
  }
  return largest;
}

function worst24HourAdverseMove(hours: readonly FundingCarryHour[]): bigint {
  let worst = 0n;
  for (let i = 24; i < hours.length; i++) {
    const before = hours[i - 24]!.perpMarkPriceAtoms;
    const after = hours[i]!.perpMarkPriceAtoms;
    const adverse = floorDivision((after - before) * BPS, before);
    if (adverse > worst) worst = adverse;
  }
  return worst;
}

function trailingFundingMeanBps(events: readonly FundingEvent[], decisionTime: number): bigint | null {
  const startExclusive = decisionTime - HOURS_PER_WINDOW * HOUR_MS;
  const recent = events.filter((event) => event.fundingTime > startExclusive && event.fundingTime <= decisionTime);
  if (recent.length < MIN_OBSERVED_HOURS) return null;
  const ratePpm = recent.reduce((sum, event) => sum + event.ratePpm, 0n);
  // Simple annualisation: mean observed hourly rate × 8,760. Truncate toward zero for display.
  return (ratePpm * HOURS_PER_YEAR * BPS) / (BigInt(recent.length) * PPM);
}

interface FundingWindowSignal {
  readonly observedHours: number;
  readonly rateSumPpm: bigint;
}

function createFundingWindowCursor(events: readonly FundingEvent[]): (decisionTime: number) => FundingWindowSignal {
  let next = 0;
  let head = 0;
  let rateSumPpm = 0n;
  const active: FundingEvent[] = [];
  return (decisionTime) => {
    const startExclusive = decisionTime - HOURS_PER_WINDOW * HOUR_MS;
    while (next < events.length && events[next]!.fundingTime <= decisionTime) {
      const event = events[next++]!;
      if (event.fundingTime > startExclusive) {
        active.push(event);
        rateSumPpm += event.ratePpm;
      }
    }
    while (head < active.length && active[head]!.fundingTime <= startExclusive) {
      rateSumPpm -= active[head]!.ratePpm;
      head += 1;
    }
    if (head > 1024 && head * 2 > active.length) {
      active.splice(0, head);
      head = 0;
    }
    return Object.freeze({ observedHours: active.length - head, rateSumPpm });
  };
}

function fundingWindowHolds(signal: FundingWindowSignal, holding: boolean): boolean {
  if (signal.observedHours < MIN_OBSERVED_HOURS) return holding;
  if (!holding) {
    return signal.rateSumPpm * HOURS_PER_YEAR * BPS > S1_ENTRY_THRESHOLD_BPS * BigInt(signal.observedHours) * PPM;
  }
  return signal.rateSumPpm >= 0n;
}

function createPosition(hour: FundingCarryHour, unitQuantityAtoms: bigint, state: MutableResult): { readonly position: Position; readonly entryCostMinor: bigint } {
  const perpNotional = notionalMinor(unitQuantityAtoms, hour.perpMarkPriceAtoms, "FLOOR");
  const spotQuantityAtoms = spotQuantityForEqualNotional(perpNotional, hour.spotClosePriceAtoms);
  if (spotQuantityAtoms <= 0n) throw new Error("SPOT_QUANTITY_TOO_SMALL_FOR_EQUAL_NOTIONAL");
  const actualSpotNotional = notionalMinor(spotQuantityAtoms, hour.spotClosePriceAtoms, "FLOOR");
  const initialMargin = ceilingDivision(perpNotional, 2n);
  const spotCost = costMinor(actualSpotNotional, FUNDING_CARRY_SPOT_TAKER_BPS);
  const perpCost = costMinor(perpNotional, FUNDING_CARRY_PERP_COST_BPS_PER_SIDE);
  state.costsMinor += spotCost + perpCost;
  return {
    position: {
      spotQuantityAtoms,
      shortQuantityAtoms: unitQuantityAtoms,
      marginBalanceMinor: initialMargin - perpCost,
      entryPerpMarkAtoms: hour.perpMarkPriceAtoms,
      enteredAt: hour.closeTime,
    },
    entryCostMinor: spotCost + perpCost,
  };
}

function addMonthly(months: Record<string, bigint>, timestamp: number, delta: bigint): void {
  const key = monthKey(timestamp);
  months[key] = (months[key] ?? 0n) + delta;
}

function addFunding(position: Position, events: readonly FundingEvent[], afterExclusive: number, throughInclusive: number, currentMark: bigint, state: MutableResult, fromIndex: number): { readonly delta: bigint; readonly nextIndex: number } {
  let delta = 0n;
  let index = fromIndex;
  while (index < events.length && events[index]!.fundingTime <= afterExclusive) index += 1;
  while (index < events.length && events[index]!.fundingTime <= throughInclusive) {
    const event = events[index++]!;
    const notional = notionalMinor(position.shortQuantityAtoms, currentMark, "FLOOR");
    const pnl = shortFundingPnlMinor(notional, event.ratePpm);
    position.marginBalanceMinor += pnl;
    state.fundingPnlMinor += pnl;
    delta += pnl;
  }
  return Object.freeze({ delta, nextIndex: index });
}

function rebalance(position: Position, hour: FundingCarryHour, state: MutableResult): bigint {
  const mark = hour.perpMarkPriceAtoms;
  const notional = notionalMinor(position.shortQuantityAtoms, mark, "CEILING");
  const marginEquity = currentMarginEquityMinor(position, mark);
  if (marginEquity * BPS >= notional * REBALANCE_TRIGGER_BPS) return 0n;

  const availableAtoms = position.spotQuantityAtoms < position.shortQuantityAtoms
    ? position.spotQuantityAtoms : position.shortQuantityAtoms;
  const quantityIncrement = 1n;
  let traded = 0n;
  while (traded < availableAtoms) {
    traded += quantityIncrement;
    const spotTradeNotional = notionalMinor(traded, hour.spotClosePriceAtoms, "CEILING");
    const perpTradeNotional = notionalMinor(traded, mark, "CEILING");
    const spotFee = costMinor(spotTradeNotional, FUNDING_CARRY_SPOT_TAKER_BPS);
    const perpFee = costMinor(perpTradeNotional, FUNDING_CARRY_PERP_COST_BPS_PER_SIDE);
    const saleProceeds = notionalMinor(traded, hour.spotClosePriceAtoms, "FLOOR");
    const realizedShortPnl = floorDivision(traded * (position.entryPerpMarkAtoms - mark), QUANTITY_PRICE_DIVISOR);
    const afterBalance = position.marginBalanceMinor + saleProceeds + realizedShortPnl - spotFee - perpFee;
    const afterShortQuantity = position.shortQuantityAtoms - traded;
    if (afterShortQuantity <= 0n) break;
    const afterUnrealized = floorDivision(afterShortQuantity * (position.entryPerpMarkAtoms - mark), QUANTITY_PRICE_DIVISOR);
    const afterEquity = afterBalance + afterUnrealized;
    const afterNotional = notionalMinor(afterShortQuantity, mark, "CEILING");
    if (afterEquity * BPS >= afterNotional * REBALANCE_TARGET_BPS) {
      state.costsMinor += spotFee + perpFee;
      position.marginBalanceMinor = afterBalance;
      position.spotQuantityAtoms -= traded;
      position.shortQuantityAtoms -= traded;
      state.rebalances += 1;
      return -(spotFee + perpFee);
    }
  }
  state.rebalanceFailure = true;
  return 0n;
}

function closePosition(position: Position, hour: FundingCarryHour, state: MutableResult): bigint {
  const spotNotional = notionalMinor(position.spotQuantityAtoms, hour.spotClosePriceAtoms, "CEILING");
  const perpNotional = notionalMinor(position.shortQuantityAtoms, hour.perpMarkPriceAtoms, "CEILING");
  const fees = costMinor(spotNotional, FUNDING_CARRY_SPOT_TAKER_BPS) + costMinor(perpNotional, FUNDING_CARRY_PERP_COST_BPS_PER_SIDE);
  state.costsMinor += fees;
  state.exits += 1;
  return -fees;
}

function simulateStrategy(
  input: FundingCarryStudyInput,
  hours: readonly FundingCarryHour[],
  strategy: "S0" | "S1",
  capitalMinor: bigint,
  unitQuantity: bigint,
): FundingCarryStrategyResult {
  const state: MutableResult = {
    fundingPnlMinor: 0n, basisPnlMinor: 0n, costsMinor: 0n, entries: 0, exits: 0, rebalances: 0,
    maxDrawdownMinor: 0n, liquidationFlag: false, rebalanceFailure: false, monthlyNetPnlMinor: {},
  };
  const orderedFunding = [...input.funding].sort((a, b) => a.fundingTime - b.fundingTime);
  const fundingSignalAt = strategy === "S1" ? createFundingWindowCursor(orderedFunding) : null;
  let position: Position | null = null;
  let previousSpot: bigint | null = null;
  let previousMark: bigint | null = null;
  let netPnl = 0n;
  let fundingIndex = 0;
  const pnlPath: bigint[] = [];

  for (const [index, hour] of hours.entries()) {
    let hourlyDelta = 0n;
    const signal = fundingSignalAt?.(hour.closeTime);
    if (strategy === "S0" && position === null) {
      const opened = createPosition(hour, unitQuantity, state);
      position = opened.position;
      hourlyDelta -= opened.entryCostMinor;
      state.entries += 1;
    } else if (strategy === "S1") {
      const shouldHold = fundingWindowHolds(signal!, false);
      if (position === null && shouldHold) {
        const opened = createPosition(hour, unitQuantity, state);
        position = opened.position;
        hourlyDelta -= opened.entryCostMinor;
        state.entries += 1;
      }
    }

    if (position !== null && previousSpot !== null && previousMark !== null) {
      const spotMove = floorDivision(position.spotQuantityAtoms * (hour.spotClosePriceAtoms - previousSpot), QUANTITY_PRICE_DIVISOR);
      const perpMove = floorDivision(position.shortQuantityAtoms * (previousMark - hour.perpMarkPriceAtoms), QUANTITY_PRICE_DIVISOR);
      const basisMove = spotMove + perpMove;
      state.basisPnlMinor += basisMove;
      hourlyDelta += basisMove;
    }

    if (position !== null) {
      const fundingResult = addFunding(position, orderedFunding, position.enteredAt, hour.closeTime, hour.perpMarkPriceAtoms, state, fundingIndex);
      fundingIndex = fundingResult.nextIndex;
      hourlyDelta += fundingResult.delta;
      const currentNotional = notionalMinor(position.shortQuantityAtoms, hour.perpMarkPriceAtoms, "CEILING");
      const marginEquity = currentMarginEquityMinor(position, hour.perpMarkPriceAtoms);
      if (marginEquity * BPS < currentNotional * LIQUIDATION_FLAG_BPS) state.liquidationFlag = true;

      if (strategy === "S1") {
        const shouldHold = fundingWindowHolds(signal!, true);
        if (!shouldHold) {
          hourlyDelta += closePosition(position, hour, state);
          position = null;
        }
      }
      if (position !== null) hourlyDelta += rebalance(position, hour, state);
      if (position !== null && position.shortQuantityAtoms <= 0n) {
        state.rebalanceFailure = true;
        position = null;
      }
    }

    if (previousSpot === null || position !== null) previousSpot = hour.spotClosePriceAtoms;
    if (previousMark === null || position !== null) previousMark = hour.perpMarkPriceAtoms;
    if (position === null) { previousSpot = null; previousMark = null; }
    netPnl += hourlyDelta;
    pnlPath.push(netPnl);
    addMonthly(state.monthlyNetPnlMinor, hour.closeTime, hourlyDelta);
    if (index === hours.length - 1 && position !== null) {
      hourlyDelta += closePosition(position, hour, state);
      netPnl += hourlyDelta;
      addMonthly(state.monthlyNetPnlMinor, hour.closeTime, hourlyDelta);
      pnlPath[pnlPath.length - 1] = netPnl;
      position = null;
    }
  }

  const totalPnl = state.fundingPnlMinor + state.basisPnlMinor - state.costsMinor;
  const annualised = annualisedBps(totalPnl, capitalMinor, hours.length);
  const negativeMonths = Object.values(state.monthlyNetPnlMinor).filter((value) => value < 0n).length;
  const aboveCashHurdle = totalPnl * BPS * HOURS_PER_YEAR > capitalMinor * BigInt(hours.length) * CASH_HURDLE_BPS;
  return Object.freeze({
    strategy,
    accountingVersion: FUNDING_CARRY_ACCOUNTING_VERSION,
    signalVersion: strategy === "S1" ? FUNDING_CARRY_SIGNAL_VERSION : null,
    capitalMinor,
    fundingPnlMinor: state.fundingPnlMinor,
    basisPnlMinor: state.basisPnlMinor,
    costsMinor: state.costsMinor,
    netPnlMinor: totalPnl,
    annualisedReturnBps: annualised,
    cashHurdleBps: CASH_HURDLE_BPS,
    negativeMonths,
    carryCandidate: aboveCashHurdle && negativeMonths <= 4 && !state.liquidationFlag && !state.rebalanceFailure,
    entries: state.entries,
    exits: state.exits,
    rebalances: state.rebalances,
    maxDrawdownMinor: maxDrawdown(pnlPath),
    worst24hAdverseMarkMoveBps: worst24HourAdverseMove(hours),
    liquidationFlag: state.liquidationFlag,
    rebalanceFailure: state.rebalanceFailure,
    monthlyNetPnlMinor: Object.freeze({ ...state.monthlyNetPnlMinor }),
  });
}

/** Pure deterministic accounting for the pre-registered S0/S1 study. */
export function runFundingCarryPaperStudy(input: FundingCarryStudyInput): Readonly<{ S0: FundingCarryStrategyResult; S1: FundingCarryStrategyResult }> {
  const hours = validateInput(input);
  const unitQuantity = input.unitQuantityAtoms ?? 10n ** BigInt(BTC_QUANTITY_SCALE);
  const firstHour = hours[0]!;
  const firstPerpNotional = notionalMinor(unitQuantity, firstHour.perpMarkPriceAtoms, "FLOOR");
  const firstSpotQuantity = spotQuantityForEqualNotional(firstPerpNotional, firstHour.spotClosePriceAtoms);
  const firstSpotNotional = notionalMinor(firstSpotQuantity, firstHour.spotClosePriceAtoms, "FLOOR");
  const capitalMinor = firstSpotNotional + ceilingDivision(firstPerpNotional, 2n);
  if (capitalMinor <= 0n) throw new Error("CAPITAL_MUST_BE_POSITIVE");
  return Object.freeze({
    S0: simulateStrategy(input, hours, "S0", capitalMinor, unitQuantity),
    S1: simulateStrategy(input, hours, "S1", capitalMinor, unitQuantity),
  });
}

/** Exported for fixture validation of the pre-registered signal-coverage contract. */
export function fundingCarryTrailingMeanBps(events: readonly FundingEvent[], decisionTime: number): bigint | null {
  return trailingFundingMeanBps(events, decisionTime);
}
