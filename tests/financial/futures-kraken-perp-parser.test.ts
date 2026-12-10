import { parseKrakenJsonText } from "@/infrastructure/futures/kraken-perp-transport";
import { RECORDED_CANDLES_BODY, RECORDED_CANDLES_FETCHED_AT, RECORDED_FUNDING_BODY, RECORDED_FUNDING_FETCHED_AT } from "../fixtures/futures/kraken-recorded-responses";
import { describe, expect, it } from "vitest";
import {
  KRAKEN_PERP_SYMBOLS,
  parseKrakenFundingRates,
  parseKrakenMinuteMark,
  KRAKEN_FUNDING_LOOKBACK_MS,
  parseKrakenMarkCandles,
  parseSignedDecimal,
} from "@/application/futures/kraken-perp-parser";

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 10, 0);

function candle(openTime: number, close: unknown) {
  return { time: openTime, open: "1", high: "1", low: "1", close, volume: 10 };
}

describe("Kraken perp symbols", () => {
  it("maps the two instruments", () => {
    expect(KRAKEN_PERP_SYMBOLS).toEqual({ "BTC-USD-PERP": "PF_XBTUSD", "ETH-USD-PERP": "PF_ETHUSD" });
  });
});

describe("parseSignedDecimal", () => {
  it("parses plain signed decimals exactly", () => {
    expect(parseSignedDecimal("-0.0000125")).toEqual({ coefficient: -125n, scale: 7, original: "-0.0000125" });
    expect(parseSignedDecimal("100123.45")).toEqual({ coefficient: 10012345n, scale: 2, original: "100123.45" });
  });

  it("rejects exponents, blanks, numbers and over-long scales", () => {
    for (const value of ["1e-5", "", " 1", "1.", ".5", 1, null, `0.${"1".repeat(19)}`]) expect(parseSignedDecimal(value)).toBeNull();
  });
});

describe("parseKrakenMarkCandles", () => {
  const fetchedAt = T0 + 3 * H + 30 * 60_000; // 03:30, the 03:00 candle is still open

  it("keeps closed candles, drops the open one and converts closes to cents rounded down", () => {
    const json = { candles: [candle(T0, "100123.456"), candle(T0 + H, "100200"), candle(T0 + 2 * H, "99999.99"), candle(T0 + 3 * H, "100500")], more_candles: false };
    const result = parseKrakenMarkCandles(json, { instrumentId: "BTC-USD-PERP", fetchedAt });
    expect(result.status).toBe("OK");
    if (result.status !== "OK") return;
    expect(result.droppedUnclosed).toBe(1);
    expect(result.bars.map((bar) => [bar.openTime, bar.closeTime, bar.closePriceAtoms, bar.closeOriginal])).toEqual([
      [T0, T0 + H, 10_012_345n, "100123.456"],
      [T0 + H, T0 + 2 * H, 10_020_000n, "100200"],
      [T0 + 2 * H, T0 + 3 * H, 9_999_999n, "99999.99"],
    ]);
    expect(result.bars.every((bar) => bar.availableAt === fetchedAt && bar.priceScale === 2 && bar.instrumentId === "BTC-USD-PERP")).toBe(true);
  });

  it("drops a candle that closed less than a minute before the fetch", () => {
    const result = parseKrakenMarkCandles({ candles: [candle(T0, "1")] }, { instrumentId: "BTC-USD-PERP", fetchedAt: T0 + H + 59_999 });
    expect(result).toMatchObject({ status: "OK", bars: [], droppedUnclosed: 1 });
  });

  it("sorts candles ascending", () => {
    const result = parseKrakenMarkCandles({ candles: [candle(T0 + H, "2"), candle(T0, "1")] }, { instrumentId: "ETH-USD-PERP", fetchedAt });
    expect(result.status === "OK" && result.bars.map((bar) => bar.openTime)).toEqual([T0, T0 + H]);
  });

  it.each([
    ["a misaligned time", { candles: [candle(T0 + 1, "1")] }],
    ["a non-string close", { candles: [candle(T0, 100)] }],
    ["a zero close", { candles: [candle(T0, "0")] }],
    ["a duplicate time", { candles: [candle(T0, "1"), candle(T0, "2")] }],
    ["a missing candles array", { result: "success" }],
  ])("rejects %s", (_label, json) => {
    expect(parseKrakenMarkCandles(json, { instrumentId: "BTC-USD-PERP", fetchedAt }).status).toBe("INVALID");
  });
});

describe("parseKrakenFundingRates", () => {
  const fetchedAt = T0 + 10 * H;
  const rate = (at: number, relative: unknown) => ({ timestamp: new Date(at).toISOString(), fundingRate: "1", relativeFundingRate: relative });

  it("converts hourly relative rates to ppm toward zero and stamps the end of each period", () => {
    const json = { result: "success", rates: [rate(T0, "-0.0000125"), rate(T0 + H, "0.00000199"), rate(T0 + 2 * H, "0.0001")] };
    const result = parseKrakenFundingRates(json, { instrumentId: "BTC-USD-PERP", fetchedAt });
    expect(result).toEqual({ status: "OK", events: [
      { instrumentId: "BTC-USD-PERP", fundingTime: T0 + H, ratePpm: -12n },
      { instrumentId: "BTC-USD-PERP", fundingTime: T0 + 2 * H, ratePpm: 1n },
      { instrumentId: "BTC-USD-PERP", fundingTime: T0 + 3 * H, ratePpm: 100n },
    ] });
  });

  it("drops periods that have not ended by the fetch time", () => {
    const result = parseKrakenFundingRates({ result: "success", rates: [rate(T0 + 8 * H, "0"), rate(T0 + 9 * H, "0")] }, { instrumentId: "BTC-USD-PERP", fetchedAt });
    expect(result.status === "OK" && result.events.map((event) => event.fundingTime)).toEqual([T0 + 9 * H, T0 + 10 * H]);
  });

  it("keeps funding when Kraken skipped an hour; the missing slot falls back in scoring", () => {
    const json = { result: "success", rates: [rate(T0, "0"), rate(T0 + H, "0"), rate(T0 + 4 * H, "0")] };
    const result = parseKrakenFundingRates(json, { instrumentId: "BTC-USD-PERP", fetchedAt });
    expect(result.status === "OK" && result.events.map((event) => event.fundingTime)).toEqual([T0 + H, T0 + 2 * H, T0 + 5 * H]);
  });

  it("reports funding unavailable when the gaps are not whole multiples of the spacing", () => {
    const json = { result: "success", rates: [rate(T0, "0"), rate(T0 + 2 * H, "0"), rate(T0 + 5 * H, "0")] };
    expect(parseKrakenFundingRates(json, { instrumentId: "BTC-USD-PERP", fetchedAt }).status).toBe("UNAVAILABLE");
  });

  it("reads exponent and integer rates exactly", () => {
    const json = { result: "success", rates: [rate(T0, "1.64e-5"), rate(T0 + H, 0), rate(T0 + 2 * H, "-2E-6")] };
    const result = parseKrakenFundingRates(json, { instrumentId: "BTC-USD-PERP", fetchedAt });
    expect(result.status === "OK" && result.events.map((event) => event.ratePpm)).toEqual([16n, 0n, -2n]);
  });

  it("keeps only the recent window of a year-long history", () => {
    const late = T0 + 500 * H;
    const rates = Array.from({ length: 500 }, (_, i) => rate(T0 + i * H, "0.000001"));
    const result = parseKrakenFundingRates({ result: "success", rates }, { instrumentId: "BTC-USD-PERP", fetchedAt: late });
    expect(result.status).toBe("OK");
    const events = result.status === "OK" ? result.events : [];
    expect(events.length).toBe(KRAKEN_FUNDING_LOOKBACK_MS / H + 1);
    expect(events[0].fundingTime).toBe(late - KRAKEN_FUNDING_LOOKBACK_MS);
  });

  it("parses a recorded real Kraken funding response read through the transport's decoder", () => {
    const json = parseKrakenJsonText(RECORDED_FUNDING_BODY);
    const result = parseKrakenFundingRates(json, { instrumentId: "BTC-USD-PERP", fetchedAt: RECORDED_FUNDING_FETCHED_AT });
    expect(result.status).toBe("OK");
    const events = result.status === "OK" ? result.events : [];
    expect(events.length).toBe(29); // the 22:00 period had not ended at 22:37
    expect(events.at(-1)).toEqual({ instrumentId: "BTC-USD-PERP", fundingTime: Date.parse("2026-12-10T22:00:00Z"), ratePpm: 14n });
  });

  it("parses a recorded real Kraken candle response and drops the open candle", () => {
    const result = parseKrakenMarkCandles(parseKrakenJsonText(RECORDED_CANDLES_BODY), { instrumentId: "BTC-USD-PERP", fetchedAt: RECORDED_CANDLES_FETCHED_AT });
    expect(result.status === "OK" && [result.bars.length, result.droppedUnclosed, result.bars.at(-1)!.closePriceAtoms]).toEqual([5, 1, 4733049n]);
  });

  it("reports funding unavailable with fewer than two rates", () => {
    expect(parseKrakenFundingRates({ result: "success", rates: [rate(T0, "0")] }, { instrumentId: "BTC-USD-PERP", fetchedAt }).status).toBe("UNAVAILABLE");
  });

  it.each([
    ["a failed result", { result: "error", rates: [] }],
    ["a fractional JSON number that bypassed the exact decoder", { result: "success", rates: [rate(T0, 1.5e-5), rate(T0 + H, "0")] }],
    ["a bad timestamp", { result: "success", rates: [{ timestamp: "yesterday", relativeFundingRate: "0" }, rate(T0 + H, "0")] }],
  ])("rejects %s", (_label, json) => {
    expect(parseKrakenFundingRates(json, { instrumentId: "BTC-USD-PERP", fetchedAt }).status).toBe("INVALID");
  });
});

describe("parseKrakenMinuteMark", () => {
  const M = Date.UTC(2026, 11, 10, 23, 9);
  const candle = (time: number, open: unknown) => ({ time, open, high: "0", low: "0", close: "0", volume: "0" });
  const parse = (json: unknown, fetchedAt = M + 120_000) => parseKrakenMinuteMark(json, { instrumentId: "BTC-USD-PERP", minuteTime: M, fetchedAt });

  it("takes the open of the requested minute, floored to cents", () => {
    expect(parse({ candles: [candle(M - 60_000, "1.00"), candle(M, "46759.27713275627"), candle(M + 60_000, "2.00")] }))
      .toEqual({ status: "OK", mark: { time: M, priceAtoms: 4_675_927n, priceScale: 2 } });
  });

  it("reports MISSING when Kraken has no candle for that minute or the minute has not started", () => {
    expect(parse({ candles: [candle(M - 60_000, "1.00")] }).status).toBe("MISSING");
    expect(parse({ candles: [candle(M, "1.00")] }, M - 1).status).toBe("MISSING");
  });

  it("rejects a malformed response or price", () => {
    expect(parse({ nope: [] }).status).toBe("INVALID");
    expect(parse({ candles: [candle(M, "1e3")] }).status).toBe("INVALID");
    expect(parse({ candles: [candle(M, "0")] }).status).toBe("INVALID");
    expect(parse({ candles: [candle(M, "1.00"), candle(M, "2.00")] }).status).toBe("INVALID");
  });
});
