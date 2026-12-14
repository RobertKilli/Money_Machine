import { createHash } from "node:crypto";
import { barsAvailableAt, type MarkBar } from "./mark-bars";
import {
  BAR_INTERVAL_MS,
  DIRECTIONAL_SIGNAL_V1,
  type DirectionalInstrumentId,
  type DirectionalSignalConfig,
  type DirectionalSignalVersion,
} from "./policies";

export type Direction = "LONG" | "SHORT" | "FLAT";

export type SignalReasonCode =
  | "TREND_UP_CONFIRMED"
  | "TREND_DOWN_CONFIRMED"
  | "WEAK_TREND"
  | "MOMENTUM_DISAGREES"
  | "VOLATILITY_TOO_HIGH"
  | "INSUFFICIENT_HISTORY"
  | "STALE_DATA";

export interface DirectionalPrediction {
  readonly version: DirectionalSignalVersion;
  readonly instrumentId: DirectionalInstrumentId;
  readonly decisionTimestamp: number;
  readonly decisionBarCloseTime: number | null;
  readonly direction: Direction;
  readonly reasonCode: SignalReasonCode;
  readonly horizonBars: number;
  readonly trendBps: bigint | null;
  readonly momentumBps: bigint | null;
  readonly meanAbsReturnBps: bigint | null;
  readonly inputHash: string;
}

const BPS = 10_000n;

function absBigInt(value: bigint): bigint {
  return value < 0n ? -value : value;
}

function floorMean(values: readonly bigint[]): bigint {
  return values.reduce((sum, value) => sum + value, 0n) / BigInt(values.length);
}

/** BigInt division truncates toward zero, which is the rule for trend and momentum. */
function ratioBpsTowardZero(numerator: bigint, denominator: bigint): bigint {
  return (numerator * BPS) / denominator;
}

function hashInputs(config: DirectionalSignalConfig, instrumentId: string, decisionTimestamp: number, used: readonly MarkBar[]): string {
  const params = Object.fromEntries(
    Object.entries(config.params).map(([key, value]) => [key, String(value)]),
  );
  return createHash("sha256")
    .update(JSON.stringify({
      version: config.version,
      instrumentId,
      decisionTimestamp,
      params,
      bars: used.map((bar) => [bar.closeTime, bar.close.priceAtoms.toString(), bar.close.priceScale]),
    }))
    .digest("hex");
}

/** `config` defaults to v1, so every existing caller and every stored v1 hash is unchanged. */
export function predictDirection(bars: readonly MarkBar[], decisionTimestamp: number, config: DirectionalSignalConfig = DIRECTIONAL_SIGNAL_V1): DirectionalPrediction {
  const p = config.params;
  const available = barsAvailableAt(bars, decisionTimestamp);
  const instrumentId = (available[0] ?? bars[0]).instrumentId;
  const latest = available.at(-1) ?? null;
  const used = available.slice(-(p.slowWindowBars + 1));

  const result = (
    direction: Direction,
    reasonCode: SignalReasonCode,
    metrics: { trendBps?: bigint; momentumBps?: bigint; meanAbsReturnBps?: bigint } = {},
  ): DirectionalPrediction =>
    Object.freeze({
      version: config.version,
      instrumentId,
      decisionTimestamp,
      decisionBarCloseTime: latest?.closeTime ?? null,
      direction,
      reasonCode,
      horizonBars: p.horizonBars,
      trendBps: metrics.trendBps ?? null,
      momentumBps: metrics.momentumBps ?? null,
      meanAbsReturnBps: metrics.meanAbsReturnBps ?? null,
      inputHash: hashInputs(config, instrumentId, decisionTimestamp, used),
    });

  if (latest === null || available.length < p.slowWindowBars + 1) return result("FLAT", "INSUFFICIENT_HISTORY");
  if (latest.closeTime < decisionTimestamp - BAR_INTERVAL_MS) return result("FLAT", "STALE_DATA");

  const closes = available.map((bar) => bar.close.priceAtoms);
  const last = closes.length - 1;
  const fast = floorMean(closes.slice(-p.fastWindowBars));
  const slow = floorMean(closes.slice(-p.slowWindowBars));
  const trendBps = ratioBpsTowardZero(fast - slow, slow);

  const returns: bigint[] = [];
  for (let i = last - p.volatilityWindowBars + 1; i <= last; i += 1) {
    returns.push((absBigInt(closes[i] - closes[i - 1]) * BPS) / closes[i - 1]);
  }
  const meanAbsReturnBps = floorMean(returns);
  const reference = closes[last - p.momentumWindowBars];
  const momentumBps = ratioBpsTowardZero(closes[last] - reference, reference);
  const metrics = { trendBps, momentumBps, meanAbsReturnBps };

  if (meanAbsReturnBps > p.maxMeanAbsReturnBps) return result("FLAT", "VOLATILITY_TOO_HIGH", metrics);
  if (absBigInt(trendBps) < p.minTrendBps) return result("FLAT", "WEAK_TREND", metrics);
  if (momentumBps === 0n || (momentumBps > 0n) !== (trendBps > 0n)) return result("FLAT", "MOMENTUM_DISAGREES", metrics);
  return trendBps > 0n
    ? result("LONG", "TREND_UP_CONFIRMED", metrics)
    : result("SHORT", "TREND_DOWN_CONFIRMED", metrics);
}
