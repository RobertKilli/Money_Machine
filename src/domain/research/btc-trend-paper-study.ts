import { floorDivision } from "@/domain/financial/rounding";
import type { FundingEvent } from "@/domain/futures/mark-bars";
import { BAR_INTERVAL_MS, DIRECTIONAL_COST_PARAMS } from "@/domain/futures/policies";

export const BTC_TREND_STUDY_VERSION = "btc-trend-paper-study/v1" as const;
export const BTC_TREND_ACCOUNTING_VERSION = "btc-trend-accounting/v1" as const;
export const BTC_TREND_SIGNAL_VERSION = "btc-trend-signal/v1" as const;
export const BTC_TREND_LOOKBACK_DAYS = Object.freeze([20, 60, 120] as const);

const HOUR_MS = BAR_INTERVAL_MS;
const DAY_MS = 24 * HOUR_MS;
const TRADING_DAYS_PER_YEAR = 365n;
const BPS = 10_000n;
const STAT_SCALE = 1_000_000n;
const MONEY_SCALE = 3_000_000n; // USD minor units × 3 quantity thirds × 1e6 funding ppm.
const QUANTITY_THIRDS = 3n;
const CASH_HURDLE_BPS = 400n;
const PERP_COST_BPS_PER_SIDE = DIRECTIONAL_COST_PARAMS.takerFeeBpsPerSide +
  DIRECTIONAL_COST_PARAMS.halfSpreadBpsPerSide + DIRECTIONAL_COST_PARAMS.slippageBpsPerSide;

export interface BtcTrendHour {
  readonly openTime: number;
  readonly closeTime: number;
  readonly closePriceAtoms: bigint;
}

export interface BtcTrendDailyBar {
  readonly dayStart: number;
  readonly availableAt: number;
  readonly closePriceAtoms: bigint;
}

export interface BtcTrendStudyInput {
  readonly hours: readonly BtcTrendHour[];
  readonly funding: readonly FundingEvent[];
}

export interface BtcTrendStrategyResult {
  readonly strategy: "T1" | "T2" | "B" | "T1-20" | "T1-60" | "T1-120";
  readonly accountingVersion: typeof BTC_TREND_ACCOUNTING_VERSION;
  readonly signalVersion: typeof BTC_TREND_SIGNAL_VERSION | null;
  readonly firstFillTime: number | null;
  readonly firstFillPriceAtoms: bigint | null;
  readonly positionChanges: number;
  /** Total net return on fixed initial capital, in bps × 1e6. */
  readonly netReturnBpsMicro: bigint;
  /** Fixed-capital linear annualisation using a 365-day year, in bps × 1e6. */
  readonly annualisedReturnBpsMicro: bigint;
  /** Sample standard deviation of full UTC daily net returns × sqrt(365), in bps × 1e6. */
  readonly annualisedVolatilityBpsMicro: bigint | null;
  /** Annualised return divided by annualised volatility, × 1e6. */
  readonly returnVolatilityRatioMicro: bigint | null;
  readonly maxDrawdownBpsMicro: bigint;
  readonly worst24hAdverseBpsMicro: bigint;
  readonly totalCostsBpsMicro: bigint;
  readonly observedFundingPaidBpsMicro: bigint;
  readonly observedFundingReceivedBpsMicro: bigint;
  readonly fallbackFundingPaidBpsMicro: bigint;
  readonly fallbackFundingReceivedBpsMicro: bigint;
  readonly fallbackFundingSlots: number;
  readonly maximumEffectiveExposurePercentMicro: bigint;
  readonly meanEffectiveExposurePercentMicro: bigint;
  readonly yearNetReturnBpsMicro: Readonly<Record<string, bigint>>;
  readonly dailyVolatilitySamples: number;
  readonly carryCandidate: boolean;
}

export interface BtcTrendStudyResult {
  readonly studyVersion: typeof BTC_TREND_STUDY_VERSION;
  readonly accountingVersion: typeof BTC_TREND_ACCOUNTING_VERSION;
  readonly signalVersion: typeof BTC_TREND_SIGNAL_VERSION;
  readonly startSignalTime: number;
  readonly firstFillTime: number;
  readonly firstFillPriceAtoms: bigint;
  readonly endTime: number;
  /** Fixed initial capital is the initial notional of one BTC at first fill, in USD minor units. */
  readonly initialCapitalMinor: bigint;
  readonly T1: BtcTrendStrategyResult;
  readonly T2: BtcTrendStrategyResult;
  readonly B: BtcTrendStrategyResult;
  readonly singleLookbacks: Readonly<Record<"20" | "60" | "120", BtcTrendStrategyResult>>;
}

interface TargetSet { readonly T1: bigint; readonly T2: bigint; readonly L20: bigint; readonly L60: bigint; readonly L120: bigint }
interface MutableStrategy {
  readonly strategy: BtcTrendStrategyResult["strategy"];
  position: bigint;
  positionChanges: number;
  firstFillTime: number | null;
  firstFillPriceAtoms: bigint | null;
  pricePnl: bigint;
  observedFundingPnl: bigint;
  observedFundingPaid: bigint;
  observedFundingReceived: bigint;
  fallbackFundingPnl: bigint;
  fallbackFundingPaid: bigint;
  fallbackFundingReceived: bigint;
  fallbackFundingSlots: number;
  costs: bigint;
  equity: bigint;
  highWater: bigint;
  maxDrawdown: bigint;
  readonly dailyPnl: Map<string, bigint>;
  readonly hourlyPricePnl: { readonly closeTime: number; readonly pnl: bigint }[];
  exposureTotalMicro: bigint;
  exposureSamples: number;
  maxExposureMicro: bigint;
}

function assertPositive(value: bigint, label: string): void {
  if (value <= 0n) throw new Error(`${label}_MUST_BE_POSITIVE`);
}

function utcDayStart(time: number): number { return Math.floor(time / DAY_MS) * DAY_MS; }
function monthDayKey(time: number): string { return new Date(utcDayStart(time)).toISOString().slice(0, 10); }

function validateHours(hoursInput: readonly BtcTrendHour[]): readonly BtcTrendHour[] {
  if (hoursInput.length < 2) throw new Error("STUDY_REQUIRES_AT_LEAST_TWO_HOURLY_MARKS");
  const hours = [...hoursInput].sort((a, b) => a.openTime - b.openTime);
  const seen = new Set<number>();
  for (const [index, hour] of hours.entries()) {
    if (!Number.isSafeInteger(hour.openTime) || !Number.isSafeInteger(hour.closeTime) || hour.openTime % HOUR_MS !== 0 ||
        hour.closeTime !== hour.openTime + HOUR_MS) throw new Error(`INVALID_HOURLY_MARK:${index}`);
    assertPositive(hour.closePriceAtoms, `MARK_PRICE_${index}`);
    if (seen.has(hour.openTime)) throw new Error(`DUPLICATE_HOURLY_MARK:${hour.openTime}`);
    seen.add(hour.openTime);
  }
  return Object.freeze(hours);
}

/** A UTC daily close is the close of that date's 23:00–00:00 candle; incomplete dates are omitted. */
export function buildBtcTrendDailyBars(hoursInput: readonly BtcTrendHour[]): readonly BtcTrendDailyBar[] {
  const hours = validateHours(hoursInput);
  const byDay = new Map<number, BtcTrendHour[]>();
  for (const hour of hours) {
    const start = utcDayStart(hour.openTime);
    const day = byDay.get(start) ?? [];
    day.push(hour);
    byDay.set(start, day);
  }
  const daily: BtcTrendDailyBar[] = [];
  for (const [dayStart, dayHours] of [...byDay.entries()].sort(([a], [b]) => a - b)) {
    dayHours.sort((a, b) => a.openTime - b.openTime);
    if (dayHours.length !== 24 || dayHours.some((hour, index) => hour.openTime !== dayStart + index * HOUR_MS)) continue;
    daily.push(Object.freeze({ dayStart, availableAt: dayStart + DAY_MS, closePriceAtoms: dayHours[23]!.closePriceAtoms }));
  }
  return Object.freeze(daily);
}

function singleTarget(barsByDay: ReadonlyMap<number, BtcTrendDailyBar>, signalTime: number, lookbackDays: number): bigint | null {
  if (!Number.isSafeInteger(signalTime) || signalTime % DAY_MS !== 0) return null;
  const currentDayStart = signalTime - DAY_MS;
  const current = barsByDay.get(currentDayStart);
  const anchor = barsByDay.get(currentDayStart - lookbackDays * DAY_MS);
  if (!current || current.availableAt !== signalTime || !anchor || anchor.availableAt > signalTime) return null;
  return current.closePriceAtoms > anchor.closePriceAtoms ? 3n : -3n;
}

/** Calculates only from the daily close available at signalTime and exact calendar-day anchors. */
export function computeBtcTrendTargets(
  dailyBars: readonly BtcTrendDailyBar[],
  signalTime: number,
): Readonly<TargetSet> | null {
  if (!Number.isSafeInteger(signalTime) || signalTime % DAY_MS !== 0) return null;
  const known = dailyBars.filter((bar) => bar.availableAt <= signalTime);
  const byDay = new Map(known.map((bar) => [bar.dayStart, bar]));
  const currentDayStart = signalTime - DAY_MS;
  const current = byDay.get(currentDayStart);
  if (!current || current.availableAt !== signalTime) return null;
  const singles = BTC_TREND_LOOKBACK_DAYS.map((lookback) => singleTarget(byDay, signalTime, lookback));
  if (singles.some((target) => target === null)) return null;
  const [l20, l60, l120] = singles as [bigint, bigint, bigint];
  const t1 = (l20 + l60 + l120) / 3n;
  return Object.freeze({ T1: t1, T2: t1 > 0n ? t1 : 0n, L20: l20, L60: l60, L120: l120 });
}

/** Informational T1 single-lookback signal; it requires only its own exact calendar-day anchor. */
export function computeBtcTrendTargetForLookback(
  dailyBars: readonly BtcTrendDailyBar[],
  signalTime: number,
  lookbackDays: 20 | 60 | 120,
): bigint | null {
  if (!BTC_TREND_LOOKBACK_DAYS.includes(lookbackDays)) throw new Error("LOOKBACK_NOT_REGISTERED");
  const known = dailyBars.filter((bar) => bar.availableAt <= signalTime);
  return singleTarget(new Map(known.map((bar) => [bar.dayStart, bar])), signalTime, lookbackDays);
}

function targetForStrategy(targets: TargetSet, strategy: MutableStrategy["strategy"]): bigint {
  if (strategy === "T1") return targets.T1;
  if (strategy === "T2") return targets.T2;
  if (strategy === "T1-20") return targets.L20;
  if (strategy === "T1-60") return targets.L60;
  if (strategy === "T1-120") return targets.L120;
  return 3n;
}

function createMutable(strategy: MutableStrategy["strategy"], capitalScaled: bigint): MutableStrategy {
  return {
    strategy, position: 0n, positionChanges: 0, firstFillTime: null, firstFillPriceAtoms: null,
    pricePnl: 0n, observedFundingPnl: 0n, observedFundingPaid: 0n, observedFundingReceived: 0n,
    fallbackFundingPnl: 0n, fallbackFundingPaid: 0n, fallbackFundingReceived: 0n, fallbackFundingSlots: 0,
    costs: 0n, equity: capitalScaled, highWater: capitalScaled, maxDrawdown: 0n,
    dailyPnl: new Map(), hourlyPricePnl: [], exposureTotalMicro: 0n, exposureSamples: 0, maxExposureMicro: 0n,
  };
}

function addDailyPnl(state: MutableStrategy, time: number, pnlScaled: bigint): void {
  const day = monthDayKey(time);
  state.dailyPnl.set(day, (state.dailyPnl.get(day) ?? 0n) + pnlScaled);
}

function applyEquity(state: MutableStrategy, delta: bigint): void {
  state.equity += delta;
  if (state.equity > state.highWater) state.highWater = state.equity;
  const drawdown = state.highWater - state.equity;
  if (drawdown > state.maxDrawdown) state.maxDrawdown = drawdown;
}

function costScaled(tradeUnits: bigint, markPriceAtoms: bigint): bigint {
  return tradeUnits * markPriceAtoms * PERP_COST_BPS_PER_SIDE * 100n;
}

function changePosition(state: MutableStrategy, target: bigint, markPriceAtoms: bigint, time: number): bigint {
  const delta = target - state.position;
  if (delta === 0n) return 0n;
  const costs = costScaled(delta < 0n ? -delta : delta, markPriceAtoms);
  state.costs += costs;
  state.position = target;
  state.positionChanges += 1;
  if (state.firstFillTime === null && target !== 0n) {
    state.firstFillTime = time;
    state.firstFillPriceAtoms = markPriceAtoms;
  }
  return -costs;
}

function validateFunding(funding: readonly FundingEvent[]): ReadonlyMap<number, readonly FundingEvent[]> {
  const byTime = new Map<number, FundingEvent[]>();
  for (const event of funding) {
    if (event.instrumentId !== "BTC-USD-PERP" || !Number.isSafeInteger(event.fundingTime) || event.fundingTime % HOUR_MS !== 0) {
      throw new Error("FUNDING_EVENT_SCOPE_OR_TIME_INVALID");
    }
    const slot = byTime.get(event.fundingTime) ?? [];
    slot.push(event);
    byTime.set(event.fundingTime, slot);
  }
  return byTime;
}

function applyFundingSlot(state: MutableStrategy, rates: readonly FundingEvent[], markPriceAtoms: bigint): bigint {
  if (state.position === 0n) return 0n;
  if (rates.length === 0) {
    const paid = (state.position < 0n ? -state.position : state.position) * markPriceAtoms * DIRECTIONAL_COST_PARAMS.fallbackFundingPpmPerHour;
    state.fallbackFundingPnl -= paid;
    state.fallbackFundingPaid += paid;
    state.fallbackFundingSlots += 1;
    return -paid;
  }
  const ratePpm = rates.reduce((sum, event) => sum + event.ratePpm, 0n);
  const pnl = -state.position * markPriceAtoms * ratePpm;
  state.observedFundingPnl += pnl;
  if (pnl < 0n) state.observedFundingPaid -= pnl;
  else state.observedFundingReceived += pnl;
  return pnl;
}

function integerSqrt(value: bigint): bigint {
  if (value < 0n) throw new Error("SQRT_NEGATIVE");
  if (value < 2n) return value;
  let x = value;
  let y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + value / x) / 2n; }
  return x;
}

function annualisedVolatilityBpsMicro(
  pnlByDay: readonly bigint[],
  capitalScaled: bigint,
): bigint | null {
  const n = BigInt(pnlByDay.length);
  if (n < 2n) return null;
  const sum = pnlByDay.reduce((total, pnl) => total + pnl, 0n);
  const sumSquares = pnlByDay.reduce((total, pnl) => total + pnl * pnl, 0n);
  const varianceNumerator = n * sumSquares - sum * sum;
  if (varianceNumerator <= 0n) return 0n;
  const numerator = varianceNumerator * TRADING_DAYS_PER_YEAR * BPS * BPS * STAT_SCALE * STAT_SCALE;
  const denominator = n * (n - 1n) * capitalScaled * capitalScaled;
  return integerSqrt(numerator / denominator);
}

function bpsMicro(pnlScaled: bigint, capitalScaled: bigint): bigint {
  return floorDivision(pnlScaled * BPS * STAT_SCALE, capitalScaled);
}

function simulate(
  strategy: MutableStrategy["strategy"],
  hours: readonly BtcTrendHour[],
  dailyBars: readonly BtcTrendDailyBar[],
  fundingByTime: ReadonlyMap<number, readonly FundingEvent[]>,
  startSignalTime: number,
  startFillTime: number,
  initialCapitalMinor: bigint,
  endTime: number,
): BtcTrendStrategyResult {
  const capitalScaled = initialCapitalMinor * MONEY_SCALE;
  const state = createMutable(strategy, capitalScaled);
  const startBar = hours.find((hour) => hour.openTime === startSignalTime);
  if (!startBar || startBar.closeTime !== startFillTime) throw new Error("START_FILL_BAR_MISSING");
  const firstTargets = computeBtcTrendTargets(dailyBars, startSignalTime);
  if (!firstTargets) throw new Error("START_SIGNAL_TARGET_MISSING");
  const initialTarget = strategy === "B" ? 3n : targetForStrategy(firstTargets, strategy);
  const initialChange = changePosition(state, initialTarget, startBar.closePriceAtoms, startFillTime);
  applyEquity(state, initialChange);
  addDailyPnl(state, startFillTime, initialChange);

  let previousCloseTime = startFillTime;
  let previousPrice = startBar.closePriceAtoms;
  const sortedBars = hours.filter((hour) => hour.openTime >= startFillTime && hour.closeTime <= endTime);
  for (const hour of sortedBars) {
    const positionDuringHour = state.position;
    const pricePnl = positionDuringHour * (hour.closePriceAtoms - previousPrice) * 1_000_000n;
    state.pricePnl += pricePnl;
    state.hourlyPricePnl.push(Object.freeze({ closeTime: hour.closeTime, pnl: pricePnl }));
    let hourlyDelta = pricePnl;
    applyEquity(state, pricePnl);

    for (let slotEnd = previousCloseTime + HOUR_MS; slotEnd <= hour.closeTime; slotEnd += HOUR_MS) {
      const fundingDelta = applyFundingSlot(state, fundingByTime.get(slotEnd) ?? [], hour.closePriceAtoms);
      hourlyDelta += fundingDelta;
      applyEquity(state, fundingDelta);
    }

    let signalTarget: bigint | null = null;
    if (hour.openTime % DAY_MS === 0 && strategy !== "B") {
      if (strategy === "T1" || strategy === "T2") {
        const signalTargets = computeBtcTrendTargets(dailyBars, hour.openTime);
        if (signalTargets) signalTarget = targetForStrategy(signalTargets, strategy);
      } else {
        const lookback = strategy === "T1-20" ? 20 : strategy === "T1-60" ? 60 : 120;
        signalTarget = computeBtcTrendTargetForLookback(dailyBars, hour.openTime, lookback);
      }
    }
    if (signalTarget !== null) {
      const tradeDelta = changePosition(state, signalTarget, hour.closePriceAtoms, hour.closeTime);
      hourlyDelta += tradeDelta;
      applyEquity(state, tradeDelta);
    }

    if (hour.closeTime > startFillTime) {
      const exposureMicro = floorDivision((positionDuringHour < 0n ? -positionDuringHour : positionDuringHour) * hour.closePriceAtoms * 100n * STAT_SCALE,
        QUANTITY_THIRDS * initialCapitalMinor);
      state.exposureTotalMicro += exposureMicro;
      state.exposureSamples += 1;
      if (exposureMicro > state.maxExposureMicro) state.maxExposureMicro = exposureMicro;
    }
    addDailyPnl(state, hour.openTime, hourlyDelta);
    previousCloseTime = hour.closeTime;
    previousPrice = hour.closePriceAtoms;
  }

  const finalPosition = state.position;
  if (finalPosition !== 0n) {
    const closeCost = changePosition(state, 0n, previousPrice, endTime);
    applyEquity(state, closeCost);
    addDailyPnl(state, endTime, closeCost);
  }

  const totalPnl = state.pricePnl + state.observedFundingPnl + state.fallbackFundingPnl - state.costs;
  const elapsedMs = endTime - startFillTime;
  if (elapsedMs <= 0) throw new Error("STUDY_WINDOW_MUST_BE_POSITIVE");
  const annualisedReturn = floorDivision(totalPnl * BPS * STAT_SCALE * TRADING_DAYS_PER_YEAR * BigInt(DAY_MS), capitalScaled * BigInt(elapsedMs));

  const startUtcDay = utcDayStart(startFillTime);
  const endUtcDay = utcDayStart(endTime);
  const fullVolDays: bigint[] = [];
  for (let day = startUtcDay + DAY_MS; day < endUtcDay; day += DAY_MS) {
    fullVolDays.push(state.dailyPnl.get(new Date(day).toISOString().slice(0, 10)) ?? 0n);
  }
  const annualVol = annualisedVolatilityBpsMicro(fullVolDays, capitalScaled);
  const ratio = annualVol === null || annualVol === 0n ? null : floorDivision(annualisedReturn * STAT_SCALE, annualVol);
  let worst24hLoss = 0n;
  for (let i = 23; i < state.hourlyPricePnl.length; i += 1) {
    const first = state.hourlyPricePnl[i - 23]!;
    const last = state.hourlyPricePnl[i]!;
    if (last.closeTime - first.closeTime !== 23 * HOUR_MS) continue;
    const loss = -state.hourlyPricePnl.slice(i - 23, i + 1).reduce((sum, item) => sum + item.pnl, 0n);
    if (loss > worst24hLoss) worst24hLoss = loss;
  }
  const yearPnl = new Map<string, bigint>();
  for (const [date, pnl] of state.dailyPnl) {
    const year = date.slice(0, 4);
    yearPnl.set(year, (yearPnl.get(year) ?? 0n) + pnl);
  }
  const yearReturns = Object.fromEntries([...yearPnl.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([year, pnl]) => [year, bpsMicro(pnl, capitalScaled)]));
  const isCandidate = strategy === "T1" || strategy === "T2";
  return Object.freeze({
    strategy,
    accountingVersion: BTC_TREND_ACCOUNTING_VERSION,
    signalVersion: strategy === "B" ? null : BTC_TREND_SIGNAL_VERSION,
    firstFillTime: state.firstFillTime,
    firstFillPriceAtoms: state.firstFillPriceAtoms,
    positionChanges: state.positionChanges,
    netReturnBpsMicro: bpsMicro(totalPnl, capitalScaled),
    annualisedReturnBpsMicro: annualisedReturn,
    annualisedVolatilityBpsMicro: annualVol,
    returnVolatilityRatioMicro: ratio,
    maxDrawdownBpsMicro: bpsMicro(state.maxDrawdown, capitalScaled),
    worst24hAdverseBpsMicro: bpsMicro(worst24hLoss, capitalScaled),
    totalCostsBpsMicro: bpsMicro(state.costs, capitalScaled),
    observedFundingPaidBpsMicro: bpsMicro(state.observedFundingPaid, capitalScaled),
    observedFundingReceivedBpsMicro: bpsMicro(state.observedFundingReceived, capitalScaled),
    fallbackFundingPaidBpsMicro: bpsMicro(state.fallbackFundingPaid, capitalScaled),
    fallbackFundingReceivedBpsMicro: bpsMicro(state.fallbackFundingReceived, capitalScaled),
    fallbackFundingSlots: state.fallbackFundingSlots,
    maximumEffectiveExposurePercentMicro: state.maxExposureMicro,
    meanEffectiveExposurePercentMicro: state.exposureSamples === 0 ? 0n : floorDivision(state.exposureTotalMicro, BigInt(state.exposureSamples)),
    yearNetReturnBpsMicro: Object.freeze(yearReturns),
    dailyVolatilitySamples: fullVolDays.length,
    carryCandidate: isCandidate && annualisedReturn > CASH_HURDLE_BPS * STAT_SCALE && ratio !== null,
  });
}

/** Pure deterministic T1/T2/B accounting and the registered T1 single-lookback robustness runs. */
export function runBtcTrendPaperStudy(input: BtcTrendStudyInput): Readonly<BtcTrendStudyResult> {
  const hours = validateHours(input.hours);
  const dailyBars = buildBtcTrendDailyBars(hours);
  const fundingByTime = validateFunding(input.funding);
  const hourByOpen = new Map(hours.map((hour) => [hour.openTime, hour]));
  let startSignalTime: number | null = null;
  let firstFillTime: number | null = null;
  let firstFillPriceAtoms: bigint | null = null;
  for (const hour of hours) {
    if (hour.openTime % DAY_MS !== 0) continue;
    const targets = computeBtcTrendTargets(dailyBars, hour.openTime);
    if (!targets) continue;
    const fill = hourByOpen.get(hour.openTime);
    if (!fill) continue;
    startSignalTime = hour.openTime;
    firstFillTime = fill.closeTime;
    firstFillPriceAtoms = fill.closePriceAtoms;
    break;
  }
  if (startSignalTime === null || firstFillTime === null || firstFillPriceAtoms === null) throw new Error("NO_VALID_120_DAY_SIGNAL_AND_FILL");
  const endTime = hours.at(-1)!.closeTime;
  if (endTime <= firstFillTime) throw new Error("STUDY_WINDOW_MUST_END_AFTER_FIRST_FILL");
  const capital = firstFillPriceAtoms;
  const result = (strategy: MutableStrategy["strategy"]) => simulate(strategy, hours, dailyBars, fundingByTime, startSignalTime!, firstFillTime!, capital, endTime);
  const t1 = result("T1");
  const t2 = result("T2");
  const benchmark = result("B");
  const l20 = result("T1-20");
  const l60 = result("T1-60");
  const l120 = result("T1-120");
  const robustLookbacks = [l20, l60, l120].filter((item) => item.netReturnBpsMicro > 0n).length >= 2;
  const compareCandidate = (item: BtcTrendStrategyResult) => {
    const positiveYears = Object.values(item.yearNetReturnBpsMicro).filter((value) => value > 0n).length;
    return item.annualisedReturnBpsMicro > CASH_HURDLE_BPS * STAT_SCALE && item.returnVolatilityRatioMicro !== null &&
      benchmark.returnVolatilityRatioMicro !== null && item.returnVolatilityRatioMicro > benchmark.returnVolatilityRatioMicro &&
      item.maxDrawdownBpsMicro < benchmark.maxDrawdownBpsMicro && positiveYears >= 2 && robustLookbacks;
  };
  return Object.freeze({
    studyVersion: BTC_TREND_STUDY_VERSION,
    accountingVersion: BTC_TREND_ACCOUNTING_VERSION,
    signalVersion: BTC_TREND_SIGNAL_VERSION,
    startSignalTime,
    firstFillTime,
    firstFillPriceAtoms,
    endTime,
    initialCapitalMinor: capital,
    T1: Object.freeze({ ...t1, carryCandidate: compareCandidate(t1) }),
    T2: Object.freeze({ ...t2, carryCandidate: compareCandidate(t2) }),
    B: benchmark,
    singleLookbacks: Object.freeze({ "20": l20, "60": l60, "120": l120 }),
  });
}
