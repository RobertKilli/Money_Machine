import { floorDivision } from "@/domain/financial/rounding";
import { BAR_INTERVAL_MS, DIRECTIONAL_COST_PARAMS } from "./policies";

export const DIRECTIONAL_SIGNAL_VERSION_V3 = "directional-signal/v3" as const;
export const DIRECTIONAL_SIGNAL_V3_LOOKBACK_DAYS = Object.freeze([20, 60, 120] as const);
const HOUR_MS = BAR_INTERVAL_MS;
const DAY_MS = 24 * HOUR_MS;
const BPS = 10_000n;
const STAT_SCALE = 1_000_000n;
const QUANTITY_THIRDS = 3n;
const MONEY_SCALE = QUANTITY_THIRDS * STAT_SCALE;
const YEAR_MS = 365 * DAY_MS;
const TOTAL_COST_BPS_PER_SIDE = DIRECTIONAL_COST_PARAMS.takerFeeBpsPerSide +
  DIRECTIONAL_COST_PARAMS.halfSpreadBpsPerSide + DIRECTIONAL_COST_PARAMS.slippageBpsPerSide;

export interface DirectionalSignalV3Hour {
  readonly openTime: number;
  readonly closeTime: number;
  readonly closePriceAtoms: bigint;
}

export interface DirectionalSignalV3DailyBar {
  readonly dayStart: number;
  readonly availableAt: number;
  readonly closePriceAtoms: bigint;
}

export interface DirectionalSignalV3Funding {
  readonly fundingTime: number;
  readonly ratePpm: bigint;
}

export interface DirectionalSignalV3Input {
  readonly activationTime: number;
  /** Read only for signal history; never counted in P&L or decision metrics. */
  readonly warmupHours: readonly DirectionalSignalV3Hour[];
  /** Forward-only marks, starting at or after activationTime. */
  readonly forwardHours: readonly DirectionalSignalV3Hour[];
  readonly funding: readonly DirectionalSignalV3Funding[];
  /** The exact checkpoint boundary for which accounting is requested. */
  readonly asOf: number;
}

export interface DirectionalSignalV3StrategyMetrics {
  readonly netReturnBpsMicro: bigint | null;
  readonly annualisedReturnBpsMicro: bigint | null;
  readonly annualisedVolatilityBpsMicro: bigint | null;
  readonly returnVolatilityRatioMicro: bigint | null;
  readonly maxDrawdownBpsMicro: bigint | null;
  readonly positiveQuarterCount: number;
  readonly fallbackFundingSlots: number;
  readonly observedFundingPnlScaled: bigint;
  readonly fallbackFundingPnlScaled: bigint;
  readonly costsScaled: bigint;
  readonly positionChanges: number;
  readonly maximumEffectiveExposurePercentMicro: bigint;
  readonly meanEffectiveExposurePercentMicro: bigint;
}

export interface DirectionalSignalV3WeeklySummary {
  readonly weekStart: number;
  readonly t1MeanExposurePercentMicro: bigint;
  readonly t1MaximumExposurePercentMicro: bigint;
  readonly t1MaximumDrawdownBpsMicro: bigint;
  readonly benchmarkMeanExposurePercentMicro: bigint;
  readonly benchmarkMaximumExposurePercentMicro: bigint;
  readonly benchmarkMaximumDrawdownBpsMicro: bigint;
}

export interface DirectionalSignalV3AccountingPoint {
  readonly strategy: "T1" | "B" | "T1_20" | "T1_60" | "T1_120";
  readonly closeTime: number;
  readonly positionThirds: bigint;
  readonly markPriceAtoms: bigint;
  readonly pricePnlScaled: bigint;
  readonly fundingPnlScaled: bigint;
  readonly feeScaled: bigint;
  readonly netEquityScaled: bigint;
  readonly effectiveExposurePercentMicro: bigint;
}

export interface DirectionalSignalV3Evaluation {
  readonly activationTime: number;
  readonly firstForwardFillTime: number | null;
  readonly firstForwardFillPriceAtoms: bigint | null;
  readonly fixedCapitalMinor: bigint | null;
  readonly checkpointTime: number;
  readonly status: "ACTIVE" | "NOT_CONFIRMED_STOPPED" | "CANDIDATE_FINAL" | "NOT_CONFIRMED_FINAL" | "CHECKPOINT_DATA_MISSING";
  readonly stopReason: "DRAWDOWN_GT_50_PERCENT" | "NET_RETURN_LT_MINUS_20_PERCENT" | null;
  readonly T1: DirectionalSignalV3StrategyMetrics;
  readonly benchmark: DirectionalSignalV3StrategyMetrics;
  readonly singleLookbacks: Readonly<Record<"20" | "60" | "120", DirectionalSignalV3StrategyMetrics>>;
  readonly weekly: readonly DirectionalSignalV3WeeklySummary[];
  readonly hourlyAccounting: readonly DirectionalSignalV3AccountingPoint[];
}

interface MutableMetrics {
  positionThirds: bigint;
  capitalScaled: bigint;
  equityScaled: bigint;
  highWaterScaled: bigint;
  maxDrawdownScaled: bigint;
  pricePnlScaled: bigint;
  observedFundingPnlScaled: bigint;
  fallbackFundingPnlScaled: bigint;
  costsScaled: bigint;
  fallbackFundingSlots: number;
  positionChanges: number;
  exposureTotalMicro: bigint;
  exposureCount: number;
  maximumExposureMicro: bigint;
  readonly dailyPnlScaled: Map<number, bigint>;
  readonly quarterPnlScaled: bigint[];
  readonly weeklyStates: Map<number, { expSum: bigint; expMax: bigint; ddMax: bigint; count: number; highWater: bigint }>;
  readonly accountingPoints: DirectionalSignalV3AccountingPoint[];
}

function dayStart(time: number): number { return Math.floor(time / DAY_MS) * DAY_MS; }
function quarterIndex(time: number, activationTime: number): number {
  const elapsed = time - activationTime;
  const bounds = [0, 91, 182, 273, 365].map((days) => days * DAY_MS);
  return bounds.findIndex((bound, index) => index < 4 && elapsed >= bound && elapsed < bounds[index + 1]!);
}
function weekStart(time: number): number {
  const utcDay = dayStart(time);
  const weekday = new Date(utcDay).getUTCDay();
  return utcDay - ((weekday + 6) % 7) * DAY_MS;
}
function abs(value: bigint): bigint { return value < 0n ? -value : value; }

function validateHourSeries(input: readonly DirectionalSignalV3Hour[], label: string): readonly DirectionalSignalV3Hour[] {
  const rows = [...input].sort((a, b) => a.openTime - b.openTime);
  const seen = new Set<number>();
  for (const [index, row] of rows.entries()) {
    if (!Number.isSafeInteger(row.openTime) || !Number.isSafeInteger(row.closeTime) || row.openTime % HOUR_MS !== 0 || row.closeTime !== row.openTime + HOUR_MS || row.closePriceAtoms <= 0n) {
      throw new Error(`${label}_HOUR_INVALID:${index}`);
    }
    if (seen.has(row.openTime)) throw new Error(`${label}_HOUR_DUPLICATE:${row.openTime}`);
    seen.add(row.openTime);
  }
  return Object.freeze(rows);
}

/** Build only complete UTC days; the 23:00 close is available at the next midnight. */
export function buildDirectionalSignalV3DailyBars(hoursInput: readonly DirectionalSignalV3Hour[]): readonly DirectionalSignalV3DailyBar[] {
  const hours = validateHourSeries(hoursInput, "SIGNAL");
  const grouped = new Map<number, DirectionalSignalV3Hour[]>();
  for (const hour of hours) {
    const start = dayStart(hour.openTime);
    const day = grouped.get(start) ?? [];
    day.push(hour);
    grouped.set(start, day);
  }
  const output: DirectionalSignalV3DailyBar[] = [];
  for (const [start, rows] of [...grouped.entries()].sort(([a], [b]) => a - b)) {
    rows.sort((a, b) => a.openTime - b.openTime);
    if (rows.length !== 24 || rows.some((row, index) => row.openTime !== start + index * HOUR_MS)) continue;
    output.push(Object.freeze({ dayStart: start, availableAt: start + DAY_MS, closePriceAtoms: rows[23]!.closePriceAtoms }));
  }
  return Object.freeze(output);
}

function singleSignal(bars: ReadonlyMap<number, DirectionalSignalV3DailyBar>, signalTime: number, lookbackDays: 20 | 60 | 120): bigint | null {
  if (!Number.isSafeInteger(signalTime) || signalTime % DAY_MS !== 0) return null;
  const currentStart = signalTime - DAY_MS;
  const current = bars.get(currentStart);
  const anchor = bars.get(currentStart - lookbackDays * DAY_MS);
  if (!current || current.availableAt !== signalTime || !anchor || anchor.availableAt > signalTime) return null;
  return current.closePriceAtoms > anchor.closePriceAtoms ? 1n : -1n;
}

/** Exact calendar-day T1 target, expressed in thirds of the fixed BTC quantity. */
export function computeDirectionalSignalV3Target(dailyBars: readonly DirectionalSignalV3DailyBar[], signalTime: number): bigint | null {
  if (!Number.isSafeInteger(signalTime) || signalTime % DAY_MS !== 0) return null;
  const available = new Map(dailyBars.filter((bar) => bar.availableAt <= signalTime).map((bar) => [bar.dayStart, bar]));
  const signals = DIRECTIONAL_SIGNAL_V3_LOOKBACK_DAYS.map((days) => singleSignal(available, signalTime, days));
  if (signals.some((signal) => signal === null)) return null;
  return (signals as bigint[]).reduce((sum, signal) => sum + signal, 0n);
}

export interface DirectionalSignalV3CandidateInput {
  readonly activationTime: number;
  readonly firstForwardFillTime: number;
  readonly fixedCapitalMinor: bigint;
  readonly day90: { readonly maximumDrawdownBps: bigint; readonly netReturnBps: bigint; readonly maximumDrawdownBpsMicro?: bigint; readonly netReturnBpsMicro?: bigint };
  readonly day365?: {
    readonly annualisedReturnBps: bigint;
    readonly annualisedReturnBpsMicro?: bigint;
    readonly returnVolatilityRatioMicro: bigint | null;
    readonly benchmarkReturnVolatilityRatioMicro: bigint | null;
    readonly maxDrawdownBps: bigint;
    readonly benchmarkMaxDrawdownBps: bigint;
    readonly maxDrawdownBpsMicro?: bigint;
    readonly benchmarkMaxDrawdownBpsMicro?: bigint;
    readonly positiveQuarterCount: number;
    readonly positiveSingleLookbackCount: number;
  };
}

export interface DirectionalSignalV3CandidateResult {
  readonly status: "ACTIVE" | "NOT_CONFIRMED_STOPPED" | "CANDIDATE_FINAL" | "NOT_CONFIRMED_FINAL";
  readonly stopReason: DirectionalSignalV3Evaluation["stopReason"];
}

/** Apply strict interim thresholds and the fixed day-365 conjunction. */
export function evaluateDirectionalSignalV3(input: DirectionalSignalV3CandidateInput): DirectionalSignalV3CandidateResult {
  if (input.fixedCapitalMinor <= 0n) throw new Error("FIXED_CAPITAL_INVALID");
  if ((input.day90.maximumDrawdownBpsMicro ?? input.day90.maximumDrawdownBps * STAT_SCALE) > 5_000n * STAT_SCALE) return Object.freeze({ status: "NOT_CONFIRMED_STOPPED", stopReason: "DRAWDOWN_GT_50_PERCENT" });
  if ((input.day90.netReturnBpsMicro ?? input.day90.netReturnBps * STAT_SCALE) < -2_000n * STAT_SCALE) return Object.freeze({ status: "NOT_CONFIRMED_STOPPED", stopReason: "NET_RETURN_LT_MINUS_20_PERCENT" });
  if (!input.day365) return Object.freeze({ status: "ACTIVE", stopReason: null });
  const final = input.day365;
  const candidate = (final.annualisedReturnBpsMicro ?? final.annualisedReturnBps * STAT_SCALE) > 400n * STAT_SCALE && final.returnVolatilityRatioMicro !== null &&
    final.benchmarkReturnVolatilityRatioMicro !== null && final.returnVolatilityRatioMicro > final.benchmarkReturnVolatilityRatioMicro &&
    (final.maxDrawdownBpsMicro ?? final.maxDrawdownBps * STAT_SCALE) < (final.benchmarkMaxDrawdownBpsMicro ?? final.benchmarkMaxDrawdownBps * STAT_SCALE) &&
    final.positiveQuarterCount >= 2 && final.positiveSingleLookbackCount >= 2;
  return Object.freeze({ status: candidate ? "CANDIDATE_FINAL" : "NOT_CONFIRMED_FINAL", stopReason: null });
}

function newState(): MutableMetrics {
  return {
    positionThirds: 0n, capitalScaled: 0n, equityScaled: 0n, highWaterScaled: 0n, maxDrawdownScaled: 0n,
    pricePnlScaled: 0n, observedFundingPnlScaled: 0n, fallbackFundingPnlScaled: 0n, costsScaled: 0n,
    fallbackFundingSlots: 0, positionChanges: 0, exposureTotalMicro: 0n, exposureCount: 0, maximumExposureMicro: 0n,
    dailyPnlScaled: new Map(), quarterPnlScaled: [0n, 0n, 0n, 0n], weeklyStates: new Map(), accountingPoints: [],
  };
}

function addEquity(state: MutableMetrics, delta: bigint): void {
  state.equityScaled += delta;
  if (state.equityScaled > state.highWaterScaled) state.highWaterScaled = state.equityScaled;
  const drawdown = state.highWaterScaled - state.equityScaled;
  if (drawdown > state.maxDrawdownScaled) state.maxDrawdownScaled = drawdown;
}

function setPosition(state: MutableMetrics, target: bigint, markAtoms: bigint): bigint {
  const tradedThirds = abs(target - state.positionThirds);
  if (tradedThirds === 0n) return 0n;
  const cost = tradedThirds * markAtoms * TOTAL_COST_BPS_PER_SIDE * 100n;
  state.positionThirds = target;
  state.costsScaled += cost;
  state.positionChanges += 1;
  return -cost;
}

function applyFunding(state: MutableMetrics, event: DirectionalSignalV3Funding | undefined, priceAtoms: bigint): bigint {
  if (state.positionThirds === 0n) return 0n;
  if (!event) {
    const paid = abs(state.positionThirds) * priceAtoms * DIRECTIONAL_COST_PARAMS.fallbackFundingPpmPerHour;
    state.fallbackFundingPnlScaled -= paid;
    state.fallbackFundingSlots += 1;
    return -paid;
  }
  const pnl = -state.positionThirds * priceAtoms * event.ratePpm;
  state.observedFundingPnlScaled += pnl;
  return pnl;
}

function sqrt(value: bigint): bigint {
  if (value < 2n) return value;
  let x = value;
  let y = (x + 1n) / 2n;
  while (y < x) { x = y; y = (x + value / x) / 2n; }
  return x;
}

function annualVolatility(dailyPnls: readonly bigint[], capitalScaled: bigint): bigint | null {
  const n = BigInt(dailyPnls.length);
  if (n < 2n) return null;
  const sum = dailyPnls.reduce((total, value) => total + value, 0n);
  const sumSquares = dailyPnls.reduce((total, value) => total + value * value, 0n);
  const variance = n * sumSquares - sum * sum;
  if (variance <= 0n) return 0n;
  const numerator = variance * 365n * BPS * BPS * STAT_SCALE * STAT_SCALE;
  const denominator = n * (n - 1n) * capitalScaled * capitalScaled;
  return sqrt(numerator / denominator);
}

function scaledBps(pnlScaled: bigint, capitalScaled: bigint): bigint {
  return floorDivision(pnlScaled * BPS * STAT_SCALE, capitalScaled);
}

function currentNetPnl(state: MutableMetrics): bigint {
  return state.pricePnlScaled + state.observedFundingPnlScaled + state.fallbackFundingPnlScaled - state.costsScaled;
}

function strategyMetrics(state: MutableMetrics, activationTime: number, firstFillTime: number, endTime: number): DirectionalSignalV3StrategyMetrics {
  if (state.capitalScaled === 0n) return Object.freeze({
    netReturnBpsMicro: null, annualisedReturnBpsMicro: null, annualisedVolatilityBpsMicro: null, returnVolatilityRatioMicro: null,
    maxDrawdownBpsMicro: null, positiveQuarterCount: 0, fallbackFundingSlots: 0, observedFundingPnlScaled: 0n,
    fallbackFundingPnlScaled: 0n, costsScaled: 0n, positionChanges: 0, maximumEffectiveExposurePercentMicro: 0n,
    meanEffectiveExposurePercentMicro: 0n,
  });
  const pnl = currentNetPnl(state);
  const elapsed = endTime - activationTime;
  const annualised = elapsed > 0 ? floorDivision(pnl * BPS * STAT_SCALE * BigInt(YEAR_MS), state.capitalScaled * BigInt(elapsed)) : 0n;
  const firstDay = dayStart(firstFillTime);
  const finalDay = dayStart(endTime);
  const fullDays: bigint[] = [];
  for (let date = firstDay + DAY_MS; date < finalDay; date += DAY_MS) fullDays.push(state.dailyPnlScaled.get(date) ?? 0n);
  const volatility = annualVolatility(fullDays, state.capitalScaled);
  const ratio = volatility === null || volatility === 0n ? null : floorDivision(annualised * STAT_SCALE, volatility);
  const quarterPositive = state.quarterPnlScaled.filter((value) => value > 0n).length;
  return Object.freeze({
    netReturnBpsMicro: scaledBps(pnl, state.capitalScaled), annualisedReturnBpsMicro: annualised,
    annualisedVolatilityBpsMicro: volatility, returnVolatilityRatioMicro: ratio,
    maxDrawdownBpsMicro: scaledBps(state.maxDrawdownScaled, state.capitalScaled), positiveQuarterCount: quarterPositive,
    fallbackFundingSlots: state.fallbackFundingSlots, observedFundingPnlScaled: state.observedFundingPnlScaled,
    fallbackFundingPnlScaled: state.fallbackFundingPnlScaled, costsScaled: state.costsScaled, positionChanges: state.positionChanges,
    maximumEffectiveExposurePercentMicro: state.maximumExposureMicro,
    meanEffectiveExposurePercentMicro: state.exposureCount ? floorDivision(state.exposureTotalMicro, BigInt(state.exposureCount)) : 0n,
  });
}

function simulateStrategy(
  strategy: "T1" | "B" | 20 | 60 | 120,
  hours: readonly DirectionalSignalV3Hour[],
  dailyBars: readonly DirectionalSignalV3DailyBar[],
  funding: ReadonlyMap<number, DirectionalSignalV3Funding>,
  activationTime: number,
  firstFillTime: number,
  capitalAtoms: bigint,
  endTime: number,
  final: boolean,
): MutableMetrics {
  const state = newState();
  state.capitalScaled = capitalAtoms * MONEY_SCALE;
  state.equityScaled = state.capitalScaled;
  state.highWaterScaled = state.capitalScaled;
  const signalBars = dailyBars.filter((bar) => bar.availableAt <= endTime).sort((a, b) => a.dayStart - b.dayStart);
  const dailyByDay = new Map(signalBars.map((bar) => [bar.dayStart, bar]));
  const startSignal = firstFillTime - HOUR_MS;
  const targetFor = (signalTime: number): bigint | null => {
    if (strategy === "B") return 3n;
    if (strategy === "T1") return computeDirectionalSignalV3Target(signalBars, signalTime);
    return singleSignal(dailyByDay, signalTime, strategy) === null ? null : singleSignal(dailyByDay, signalTime, strategy)! * 3n;
  };
  const initialTarget = targetFor(startSignal);
  if (initialTarget === null) throw new Error("V3_FIRST_FILL_SIGNAL_MISSING");
  const entryPnl = setPosition(state, initialTarget, capitalAtoms);
  addEquity(state, entryPnl);
  state.dailyPnlScaled.set(dayStart(firstFillTime), entryPnl);
  const entryQuarter = quarterIndex(firstFillTime, activationTime);
  if (entryQuarter >= 0) state.quarterPnlScaled[entryQuarter] = state.quarterPnlScaled[entryQuarter]! + entryPnl;
  state.accountingPoints.push(Object.freeze({ strategy: strategy === "T1" ? "T1" : strategy === "B" ? "B" : `T1_${strategy}` as "T1_20" | "T1_60" | "T1_120",
    closeTime: firstFillTime, positionThirds: state.positionThirds, markPriceAtoms: capitalAtoms, pricePnlScaled: 0n,
    fundingPnlScaled: 0n, feeScaled: -entryPnl, netEquityScaled: state.equityScaled,
    effectiveExposurePercentMicro: 100n * STAT_SCALE }));
  let previousPrice = capitalAtoms;
  let previousCloseTime = firstFillTime;
  for (const hour of hours.filter((item) => item.openTime >= firstFillTime && item.closeTime <= endTime)) {
    if (hour.openTime < previousCloseTime) throw new Error(`V3_FORWARD_MARK_OVERLAP:${previousCloseTime}`);
    const held = state.positionThirds;
    const pricePnl = held * (hour.closePriceAtoms - previousPrice) * STAT_SCALE;
    state.pricePnlScaled += pricePnl;
    addEquity(state, pricePnl);
    let intervalPnl = pricePnl;
    // A missing scheduled candle means no target update. Preserve the held position; use the last
    // available mark for funding in missing slots, then mark the full observed price change on the next candle.
    for (let missingClose = previousCloseTime + HOUR_MS; missingClose < hour.closeTime; missingClose += HOUR_MS) {
      const missingFunding = applyFunding(state, funding.get(missingClose), previousPrice);
      intervalPnl += missingFunding;
      addEquity(state, missingFunding);
    }
    const event = funding.get(hour.closeTime);
    const fundingPnl = applyFunding(state, event, hour.closePriceAtoms);
    intervalPnl += fundingPnl;
    addEquity(state, fundingPnl);

    let tradePnl = 0n;
    if (hour.openTime % DAY_MS === 0 && hour.closeTime > activationTime && hour.closeTime > firstFillTime) {
      const target = targetFor(hour.openTime);
      if (target !== null) {
        tradePnl = setPosition(state, target, hour.closePriceAtoms);
        intervalPnl += tradePnl;
        addEquity(state, tradePnl);
      }
    }
    const currentExposure = floorDivision(abs(state.positionThirds) * hour.closePriceAtoms * 100n * STAT_SCALE, QUANTITY_THIRDS * capitalAtoms);
    state.accountingPoints.push(Object.freeze({ strategy: strategy === "T1" ? "T1" : strategy === "B" ? "B" : `T1_${strategy}` as "T1_20" | "T1_60" | "T1_120",
      closeTime: hour.closeTime, positionThirds: state.positionThirds, markPriceAtoms: hour.closePriceAtoms, pricePnlScaled: pricePnl,
      fundingPnlScaled: fundingPnl, feeScaled: -tradePnl, netEquityScaled: state.equityScaled, effectiveExposurePercentMicro: currentExposure }));
    const date = dayStart(hour.openTime);
    state.dailyPnlScaled.set(date, (state.dailyPnlScaled.get(date) ?? 0n) + intervalPnl);
    const q = quarterIndex(hour.closeTime - 1, activationTime);
    if (q >= 0) state.quarterPnlScaled[q] = state.quarterPnlScaled[q]! + intervalPnl;
    const exposure = floorDivision(abs(state.positionThirds) * hour.closePriceAtoms * 100n * STAT_SCALE, QUANTITY_THIRDS * capitalAtoms);
    state.exposureTotalMicro += exposure;
    state.exposureCount += 1;
    if (exposure > state.maximumExposureMicro) state.maximumExposureMicro = exposure;
    const weekKey = weekStart(hour.closeTime - 1);
    const week = state.weeklyStates.get(weekKey) ?? { expSum: 0n, expMax: 0n, ddMax: 0n, count: 0, highWater: state.highWaterScaled };
    week.expSum += exposure; week.count += 1;
    if (exposure > week.expMax) week.expMax = exposure;
    const drawdown = state.highWaterScaled - state.equityScaled;
    if (drawdown > week.ddMax) week.ddMax = drawdown;
    week.highWater = state.highWaterScaled;
    state.weeklyStates.set(weekKey, week);
    previousPrice = hour.closePriceAtoms;
    previousCloseTime = hour.closeTime;
  }
  if (final && state.positionThirds !== 0n) {
    const closePnl = setPosition(state, 0n, previousPrice);
    addEquity(state, closePnl);
    const last = state.accountingPoints.at(-1);
    if (last) state.accountingPoints[state.accountingPoints.length - 1] = Object.freeze({ ...last, positionThirds: 0n,
      feeScaled: last.feeScaled - closePnl, netEquityScaled: state.equityScaled, effectiveExposurePercentMicro: 0n });
    const date = dayStart(endTime - 1);
    state.dailyPnlScaled.set(date, (state.dailyPnlScaled.get(date) ?? 0n) + closePnl);
    const q = quarterIndex(endTime - 1, activationTime);
    if (q >= 0) state.quarterPnlScaled[q] = state.quarterPnlScaled[q]! + closePnl;
  }
  return state;
}

function buildWeeklyPair(t1: MutableMetrics, benchmark: MutableMetrics, capitalScaled: bigint): readonly DirectionalSignalV3WeeklySummary[] {
  const weeks = [...new Set([...t1.weeklyStates.keys(), ...benchmark.weeklyStates.keys()])].sort((a, b) => a - b);
  return Object.freeze(weeks.map((key) => {
    const t = t1.weeklyStates.get(key);
    const b = benchmark.weeklyStates.get(key);
    return Object.freeze({
      weekStart: key,
      t1MeanExposurePercentMicro: !t || t.count === 0 ? 0n : floorDivision(t.expSum, BigInt(t.count)),
      t1MaximumExposurePercentMicro: t?.expMax ?? 0n,
      t1MaximumDrawdownBpsMicro: t ? scaledBps(t.ddMax, capitalScaled) : 0n,
      benchmarkMeanExposurePercentMicro: !b || b.count === 0 ? 0n : floorDivision(b.expSum, BigInt(b.count)),
      benchmarkMaximumExposurePercentMicro: b?.expMax ?? 0n,
      benchmarkMaximumDrawdownBpsMicro: b ? scaledBps(b.ddMax, capitalScaled) : 0n,
    });
  }));
}

/** Deterministic replay of the forward-only v3 state through `asOf`. */
export function runDirectionalSignalV3(input: DirectionalSignalV3Input): DirectionalSignalV3Evaluation {
  if (!Number.isSafeInteger(input.activationTime) || input.activationTime % HOUR_MS !== 0 || !Number.isSafeInteger(input.asOf) || input.asOf % HOUR_MS !== 0 || input.asOf <= input.activationTime) {
    throw new Error("V3_TIME_BOUNDARY_INVALID");
  }
  const warmup = validateHourSeries(input.warmupHours, "V3_WARMUP");
  if (warmup.some((hour) => hour.closeTime > input.activationTime)) throw new Error("V3_WARMUP_CONTAINS_FORWARD_MARK");
  const forward = validateHourSeries(input.forwardHours.filter((hour) => hour.closeTime <= input.asOf), "V3_FORWARD");
  if (forward.some((hour) => hour.openTime < input.activationTime)) throw new Error("V3_FORWARD_CONTAINS_PREACTIVATION_MARK");
  const merged = [...warmup, ...forward].sort((a, b) => a.openTime - b.openTime);
  const mergedDaily = buildDirectionalSignalV3DailyBars(merged);
  const fundingByTime = new Map<number, DirectionalSignalV3Funding>();
  for (const event of input.funding) {
    if (!Number.isSafeInteger(event.fundingTime) || event.fundingTime % HOUR_MS !== 0 || fundingByTime.has(event.fundingTime)) throw new Error("V3_FUNDING_EVENT_INVALID");
    fundingByTime.set(event.fundingTime, event);
  }

  let fillHour: DirectionalSignalV3Hour | null = null;
  let fillTarget: bigint | null = null;
  for (const hour of forward) {
    if (hour.openTime % DAY_MS !== 0 || hour.closeTime <= input.activationTime) continue;
    const target = computeDirectionalSignalV3Target(mergedDaily, hour.openTime);
    if (target !== null) { fillHour = hour; fillTarget = target; break; }
  }
  if (!fillHour || fillTarget === null) {
    const empty = newState();
    const emptyMetrics = strategyMetrics(empty, input.activationTime, input.activationTime, input.asOf);
    return Object.freeze({ activationTime: input.activationTime, firstForwardFillTime: null, firstForwardFillPriceAtoms: null,
    fixedCapitalMinor: null, checkpointTime: input.asOf, status: "ACTIVE", stopReason: null,
      T1: emptyMetrics, benchmark: emptyMetrics, singleLookbacks: Object.freeze({ "20": emptyMetrics, "60": emptyMetrics, "120": emptyMetrics }), weekly: Object.freeze([]), hourlyAccounting: Object.freeze([]) });
  }
  const firstFillTime = fillHour.closeTime;
  const capitalAtoms = fillHour.closePriceAtoms;
  const eligibleForward = forward.filter((hour) => hour.closeTime >= firstFillTime);
  const day90 = input.activationTime + 90 * DAY_MS;
  const day365 = input.activationTime + YEAR_MS;
  const hasReachedDay90 = input.asOf >= day90;
  const finalAtDay365 = input.asOf >= day365;
  const endTime = Math.min(input.asOf, day365);
  const missingCheckpoint = (hasReachedDay90 && !forward.some((hour) => hour.closeTime === day90)) ||
    (finalAtDay365 && !forward.some((hour) => hour.closeTime === day365));
  const makeRun = (strategy: "T1" | "B" | 20 | 60 | 120, until: number, closeAtEnd: boolean) => simulateStrategy(
    strategy, eligibleForward, mergedDaily, fundingByTime, input.activationTime, firstFillTime, capitalAtoms, until, closeAtEnd,
  );
  const runAtCurrent = finalAtDay365 ? day365 : endTime;
  let t1State = makeRun("T1", runAtCurrent, finalAtDay365);
  let bState = makeRun("B", runAtCurrent, finalAtDay365);
  let l20State = makeRun(20, runAtCurrent, finalAtDay365);
  let l60State = makeRun(60, runAtCurrent, finalAtDay365);
  let l120State = makeRun(120, runAtCurrent, finalAtDay365);
  let stop: DirectionalSignalV3CandidateResult = { status: "ACTIVE", stopReason: null };
  if (hasReachedDay90 && forward.some((hour) => hour.closeTime === day90)) {
    const t1At90 = makeRun("T1", day90, false);
    const metricsAt90 = strategyMetrics(t1At90, input.activationTime, firstFillTime, day90);
    if (metricsAt90.netReturnBpsMicro !== null && metricsAt90.maxDrawdownBpsMicro !== null) {
      stop = evaluateDirectionalSignalV3({
        activationTime: input.activationTime, firstForwardFillTime: firstFillTime, fixedCapitalMinor: capitalAtoms,
        day90: { maximumDrawdownBps: metricsAt90.maxDrawdownBpsMicro / STAT_SCALE, netReturnBps: metricsAt90.netReturnBpsMicro / STAT_SCALE,
          maximumDrawdownBpsMicro: metricsAt90.maxDrawdownBpsMicro, netReturnBpsMicro: metricsAt90.netReturnBpsMicro },
      });
    }
    if (stop.status === "NOT_CONFIRMED_STOPPED") {
      t1State = makeRun("T1", day90, true); bState = makeRun("B", day90, true);
      l20State = makeRun(20, day90, true); l60State = makeRun(60, day90, true); l120State = makeRun(120, day90, true);
    }
  }
  const metricTime = stop.status === "NOT_CONFIRMED_STOPPED" ? day90 : runAtCurrent;
  const t1Metrics = strategyMetrics(t1State, input.activationTime, firstFillTime, metricTime);
  const bMetrics = strategyMetrics(bState, input.activationTime, firstFillTime, metricTime);
  const singles = Object.freeze({
    "20": strategyMetrics(l20State, input.activationTime, firstFillTime, metricTime),
    "60": strategyMetrics(l60State, input.activationTime, firstFillTime, metricTime),
    "120": strategyMetrics(l120State, input.activationTime, firstFillTime, metricTime),
  });
  let finalStatus: DirectionalSignalV3Evaluation["status"] = stop.status;
  if (finalAtDay365 && !missingCheckpoint && stop.status !== "NOT_CONFIRMED_STOPPED") {
    const positiveSingles = [singles["20"], singles["60"], singles["120"]].filter((item) => (item.netReturnBpsMicro ?? 0n) > 0n).length;
    finalStatus = evaluateDirectionalSignalV3({
      activationTime: input.activationTime, firstForwardFillTime: firstFillTime, fixedCapitalMinor: capitalAtoms,
      day90: { maximumDrawdownBps: -1n, netReturnBps: 0n },
      day365: {
        annualisedReturnBps: (t1Metrics.annualisedReturnBpsMicro ?? 0n) / STAT_SCALE,
        annualisedReturnBpsMicro: t1Metrics.annualisedReturnBpsMicro ?? 0n,
        returnVolatilityRatioMicro: t1Metrics.returnVolatilityRatioMicro,
        benchmarkReturnVolatilityRatioMicro: bMetrics.returnVolatilityRatioMicro,
        maxDrawdownBps: (t1Metrics.maxDrawdownBpsMicro ?? 0n) / STAT_SCALE,
        benchmarkMaxDrawdownBps: (bMetrics.maxDrawdownBpsMicro ?? 0n) / STAT_SCALE,
        maxDrawdownBpsMicro: t1Metrics.maxDrawdownBpsMicro ?? 0n,
        benchmarkMaxDrawdownBpsMicro: bMetrics.maxDrawdownBpsMicro ?? 0n,
        positiveQuarterCount: t1Metrics.positiveQuarterCount,
        positiveSingleLookbackCount: positiveSingles,
      },
    }).status;
  }
  return Object.freeze({ activationTime: input.activationTime, firstForwardFillTime: firstFillTime,
    firstForwardFillPriceAtoms: capitalAtoms, fixedCapitalMinor: capitalAtoms, checkpointTime: metricTime,
    status: missingCheckpoint ? "CHECKPOINT_DATA_MISSING" : finalStatus, stopReason: stop.stopReason,
    T1: t1Metrics, benchmark: bMetrics, singleLookbacks: singles,
    weekly: buildWeeklyPair(t1State, bState, t1State.capitalScaled),
    hourlyAccounting: Object.freeze([...t1State.accountingPoints, ...bState.accountingPoints, ...l20State.accountingPoints, ...l60State.accountingPoints, ...l120State.accountingPoints]) });
}
