export const KRAKEN_EVENT_STUDY_ACQUISITION_VERSION = "kraken-sec-8k-event-study-acquisition/v1" as const;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;
const DAY_MS = 86_400_000;

export type KrakenStudyRequest = Readonly<
  | { kind: "HOURLY_MARKS"; url: string; fromSeconds: number; toSeconds: number; count: number }
  | { kind: "MINUTE_MARK"; url: string; measurementTime: number; candleOpenTime: number }
  | { kind: "FUNDING"; url: string }
>;

export interface KrakenApprovedPlanWindow {
  readonly acquisitionWindow: Readonly<{ from: string; lastHourlyCandleOpen: string; hourlyEndExclusive: string }>;
  readonly hardCapToUseForAnySeparatelyApprovedAcquisition: number;
  readonly markPlan: Readonly<{ measurementTimes: readonly number[]; hourlyCandleCount: number; hourlyRequests: number; minuteRequestCount: number }>;
  readonly fundingRequests: number;
  readonly plannedRequestCount: number;
}

export function buildKrakenStudyRequests(plan: KrakenApprovedPlanWindow): readonly KrakenStudyRequest[] {
  const start = Date.parse(plan.acquisitionWindow.from);
  const end = Date.parse(plan.acquisitionWindow.hourlyEndExclusive);
  const lastOpen = Date.parse(plan.acquisitionWindow.lastHourlyCandleOpen);
  if (![start, end, lastOpen].every(Number.isSafeInteger) || start % HOUR_MS !== 0 || end !== lastOpen + HOUR_MS || lastOpen < start ||
      plan.hardCapToUseForAnySeparatelyApprovedAcquisition !== plan.plannedRequestCount || plan.plannedRequestCount > 10_000 ||
      plan.fundingRequests !== 1 || !Array.isArray(plan.markPlan.measurementTimes) || plan.markPlan.measurementTimes.length !== plan.markPlan.minuteRequestCount) throw new Error("KRAKEN_APPROVED_PLAN_INVALID");
  const requests: KrakenStudyRequest[] = [];
  for (let from = start; from < end;) {
    const utcDayStart = Math.floor(from / DAY_MS) * DAY_MS;
    const to = Math.min(utcDayStart + DAY_MS, end);
    const count = (to - from) / HOUR_MS;
    if (!Number.isSafeInteger(count) || count < 1 || count > 24) throw new Error("KRAKEN_HOURLY_CHUNK_INVALID");
    const fromSeconds = from / 1000;
    const toSeconds = to / 1000;
    requests.push(Object.freeze({ kind: "HOURLY_MARKS", fromSeconds, toSeconds, count, url: `/api/charts/v1/mark/PF_XBTUSD/1h?from=${fromSeconds}&to=${toSeconds}&count=${count}` }));
    from = to;
  }
  const times = plan.markPlan.measurementTimes;
  if (times.some((time, index) => !Number.isSafeInteger(time) || time % MINUTE_MS !== 0 || time - MINUTE_MS < start || time > end || (index > 0 && time <= times[index - 1]!))) throw new Error("KRAKEN_MINUTE_PLAN_INVALID");
  for (const measurementTime of times) {
    const candleOpenTime = measurementTime - MINUTE_MS;
    const fromSeconds = candleOpenTime / 1000;
    const toSeconds = measurementTime / 1000;
    requests.push(Object.freeze({ kind: "MINUTE_MARK", measurementTime, candleOpenTime, url: `/api/charts/v1/mark/PF_XBTUSD/1m?from=${fromSeconds}&to=${toSeconds}&count=1` }));
  }
  requests.push(Object.freeze({ kind: "FUNDING", url: "/derivatives/api/v3/historical-funding-rates?symbol=PF_XBTUSD" }));
  if (requests.length !== plan.plannedRequestCount || requests.length !== plan.hardCapToUseForAnySeparatelyApprovedAcquisition ||
      requests.filter(item => item.kind === "HOURLY_MARKS").length !== plan.markPlan.hourlyRequests ||
      requests.filter(item => item.kind === "MINUTE_MARK").length !== plan.markPlan.minuteRequestCount) throw new Error("KRAKEN_REQUEST_PLAN_COUNT_MISMATCH");
  return Object.freeze(requests);
}

export interface RawKrakenCandle {
  readonly time: number;
  readonly close: string;
}

export function krakenCloseToPriceAtoms(close: string): bigint {
  if (!/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(close)) throw new Error("KRAKEN_PRICE_DECIMAL_INVALID");
  const [integer, fractional = ""] = close.split(".");
  const coefficient = BigInt(integer! + fractional);
  const scale = fractional.length;
  const atoms = scale <= 2 ? coefficient * 10n ** BigInt(2 - scale) : coefficient / 10n ** BigInt(scale - 2);
  if (atoms <= 0n) throw new Error("KRAKEN_PRICE_NON_POSITIVE");
  return atoms;
}

export function parseKrakenCandleResponse(value: unknown, request: Extract<KrakenStudyRequest, { kind: "HOURLY_MARKS" | "MINUTE_MARK" }>): Readonly<{ candles: readonly RawKrakenCandle[]; missingMeasurement: boolean }> {
  if (!value || typeof value !== "object" || Array.isArray(value) || !Array.isArray((value as { candles?: unknown }).candles)) throw new Error("KRAKEN_CANDLE_RESPONSE_INVALID");
  const rows = (value as { candles: unknown[] }).candles;
  const valid = rows.map(row => {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw new Error("KRAKEN_CANDLE_ROW_INVALID");
    const candle = row as Record<string, unknown>;
    if (typeof candle.time !== "number" || !Number.isSafeInteger(candle.time) || candle.time % MINUTE_MS !== 0 || typeof candle.close !== "string" || !/^(?:0|[1-9]\d*)(?:\.\d+)?$/.test(candle.close)) throw new Error("KRAKEN_CANDLE_VALUE_INVALID");
    return Object.freeze({ time: candle.time, close: candle.close });
  }).sort((a, b) => a.time - b.time);
  if (request.kind === "HOURLY_MARKS") {
    const fromMs = request.fromSeconds * 1000;
    const toMs = request.toSeconds * 1000;
    if (valid.some(row => row.time < fromMs || row.time >= toMs || row.time % HOUR_MS !== 0)) throw new Error("KRAKEN_CANDLE_OUTSIDE_PLAN_WINDOW");
    if (new Set(valid.map(row => row.time)).size !== valid.length) throw new Error("KRAKEN_CANDLE_DUPLICATE");
    return Object.freeze({ candles: Object.freeze(valid), missingMeasurement: false });
  }
  if (valid.some(row => row.time < request.candleOpenTime || row.time >= request.measurementTime || row.time !== request.candleOpenTime) || valid.length > 1) throw new Error("KRAKEN_MINUTE_CANDLE_MISMATCH");
  return Object.freeze({ candles: Object.freeze(valid), missingMeasurement: valid.length === 0 });
}
