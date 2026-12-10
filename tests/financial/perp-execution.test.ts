import { describe, expect, it } from "vitest";
import { price } from "@/domain/financial/price";
import { fillClose, fillOpen, fundingPaymentMinor, realizedPnlMinor } from "@/domain/futures/perp/perp-execution";
import { liquidationPrice, type PerpPosition, type PerpSide } from "@/domain/futures/perp/perp-math";
import { getPerpInstrument } from "@/domain/futures/perp/perp-policies";

const BTC = getPerpInstrument("BTC-USD-PERP");
const ETH = getPerpInstrument("ETH-USD-PERP");
const MARK = price("USD", 1_000_000_000n, 2); // $100,000.00
const QTY = 1_000n; // 0.1 BTC

function openPosition(side: PerpSide, entry = MARK, instrumentId: "BTC-USD-PERP" | "ETH-USD-PERP" = "BTC-USD-PERP", qty = QTY): PerpPosition {
  const instrument = instrumentId === "BTC-USD-PERP" ? BTC : ETH;
  return {
    positionId: "p1", instrumentId, side, quantityAtoms: qty, entryPrice: entry, leverage: 3n, marginMinor: 333_567n,
    stopPrice: entry, liquidationPrice: liquidationPrice(side, qty, entry, 333_567n, instrument), openedAt: 0,
  };
}

describe("perp-execution/v1 fills", () => {
  it("opens a long with a BUY at mark + 7 bps, rounded up", () => {
    const fill = fillOpen("LONG", QTY, MARK, BTC);
    expect(fill.side).toBe("BUY");
    expect(fill.executionPrice).toEqual(price("USD", 1_000_700_000n, 2));
    expect(fill.notionalMinor).toBe(1_000_700n);
    expect(fill.feeMinor).toBe(601n); // ceil(1_000_700 × 6 / 10_000)
  });

  it("opens a short with a SELL at mark − 7 bps, rounded down", () => {
    const fill = fillOpen("SHORT", QTY, MARK, BTC);
    expect(fill.side).toBe("SELL");
    expect(fill.executionPrice).toEqual(price("USD", 999_300_000n, 2));
  });

  it("charges at least one cent of fee", () => {
    const tiny = fillOpen("LONG", 1n, price("USD", 1_000n, 2), BTC);
    expect(tiny.feeMinor).toBe(1n);
  });

  it("closes with the opposite side and computes realized P&L, rounded down", () => {
    const long = openPosition("LONG", price("USD", 1_000_700_000n, 2));
    const close = fillClose(long, price("USD", 1_010_000_000n, 2), BTC);
    expect(close.side).toBe("SELL");
    expect(close.executionPrice).toEqual(price("USD", 1_009_293_000n, 2));
    expect(realizedPnlMinor(long, close, BTC)).toBe(8_593n);
    const short = openPosition("SHORT", price("USD", 999_300_000n, 2));
    expect(fillClose(short, MARK, BTC).side).toBe("BUY");
    expect(realizedPnlMinor(short, fillClose(short, MARK, BTC), BTC)).toBe(-1_400n);
  });
});

describe("perp-execution/v1 funding", () => {
  it("makes longs pay and shorts receive a positive rate", () => {
    expect(fundingPaymentMinor(openPosition("LONG"), MARK, 100n, BTC)).toBe(100n);
    expect(fundingPaymentMinor(openPosition("SHORT"), MARK, 100n, BTC)).toBe(-100n);
  });

  it("reverses for a negative rate", () => {
    expect(fundingPaymentMinor(openPosition("LONG"), MARK, -100n, BTC)).toBe(-100n);
    expect(fundingPaymentMinor(openPosition("SHORT"), MARK, -100n, BTC)).toBe(100n);
  });

  it("rounds the notional up when the position pays", () => {
    const mark = price("USD", 100_005n, 2); // 1 atom of ETH (0.001) → 1.00005 cents notional
    const long = openPosition("LONG", mark, "ETH-USD-PERP", 1n);
    const short = openPosition("SHORT", mark, "ETH-USD-PERP", 1n);
    expect(fundingPaymentMinor(long, mark, 1_000_000n, ETH)).toBe(2n);
    expect(fundingPaymentMinor(short, mark, 1_000_000n, ETH)).toBe(-1n);
  });

  it("rounds payments up and receipts down", () => {
    const ethMark = price("USD", 3_333_300n, 2); // 33,333 cents per ETH
    const long = openPosition("LONG", ethMark, "ETH-USD-PERP", 1_000n); // 1 ETH, notional 33,333 cents
    const short = openPosition("SHORT", ethMark, "ETH-USD-PERP", 1_000n);
    expect(fundingPaymentMinor(long, ethMark, 150n, ETH)).toBe(5n);
    expect(fundingPaymentMinor(short, ethMark, 150n, ETH)).toBe(-4n);
  });
});
