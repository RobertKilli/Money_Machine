import { describe, expect, it } from "vitest";
import { price } from "@/domain/financial/price";
import {
  initialMarginMinor,
  isLiquidated,
  liquidationPrice,
  maintenanceMarginMinor,
  notionalMinor,
  unrealizedPnlMinor,
  type PerpPosition,
} from "@/domain/futures/perp/perp-math";
import { getPerpInstrument } from "@/domain/futures/perp/perp-policies";

const BTC = getPerpInstrument("BTC-USD-PERP");
// priceAtoms / 10^2 = USD cents per 1 BTC, so 1_000_000_000 = $100,000.00
const ENTRY = price("USD", 1_000_000_000n, 2);
const QTY = 1_000n; // 0.1 BTC at quantity scale 4

function position(side: "LONG" | "SHORT"): PerpPosition {
  const marginMinor = 333_334n;
  return {
    positionId: `BTC-USD-PERP:${side}`,
    instrumentId: "BTC-USD-PERP",
    side,
    quantityAtoms: QTY,
    entryPrice: ENTRY,
    leverage: 3n,
    marginMinor,
    stopPrice: price("USD", side === "LONG" ? 971_000_000n : 1_029_000_000n, 2),
    liquidationPrice: liquidationPrice(side, QTY, ENTRY, marginMinor, BTC),
    openedAt: 0,
  };
}

describe("perp-margin/v1 math", () => {
  it("computes notional in USD cents", () => {
    expect(notionalMinor(QTY, ENTRY, BTC, "FLOOR")).toBe(1_000_000n);
    // 0.0001 BTC at $100,000.00 + 1 atom = 1000.000001 cents
    expect(notionalMinor(1n, price("USD", 1_000_000_001n, 2), BTC, "FLOOR")).toBe(1_000n);
    expect(notionalMinor(1n, price("USD", 1_000_000_001n, 2), BTC, "CEIL")).toBe(1_001n);
  });

  it("rounds initial margin up", () => {
    expect(initialMarginMinor(1_000_000n, 3n)).toBe(333_334n);
    expect(initialMarginMinor(1_000_000n, 1n)).toBe(1_000_000n);
  });

  it("computes unrealized P&L for long and short", () => {
    const up = price("USD", 1_010_000_000n, 2);
    expect(unrealizedPnlMinor(position("LONG"), up, BTC)).toBe(10_000n);
    expect(unrealizedPnlMinor(position("SHORT"), up, BTC)).toBe(-10_000n);
  });

  it("computes maintenance margin at the mark", () => {
    expect(maintenanceMarginMinor(position("LONG"), ENTRY, BTC)).toBe(5_000n);
  });

  it("puts a long's liquidation price below entry, rounded up", () => {
    expect(liquidationPrice("LONG", QTY, ENTRY, 333_334n, BTC)).toEqual(price("USD", 670_016_081n, 2));
  });

  it("puts a short's liquidation price above entry, rounded down", () => {
    expect(liquidationPrice("SHORT", QTY, ENTRY, 333_334n, BTC)).toEqual(price("USD", 1_326_700_497n, 2));
  });

  it("liquidates exactly at the boundary price and not one atom before", () => {
    const long = position("LONG");
    expect(isLiquidated(long, long.liquidationPrice)).toBe(true);
    expect(isLiquidated(long, price("USD", long.liquidationPrice.priceAtoms + 1n, 2))).toBe(false);
    const short = position("SHORT");
    expect(isLiquidated(short, short.liquidationPrice)).toBe(true);
    expect(isLiquidated(short, price("USD", short.liquidationPrice.priceAtoms - 1n, 2))).toBe(false);
  });

  it("clamps a fully margined (1x) long to the smallest positive price", () => {
    expect(liquidationPrice("LONG", QTY, ENTRY, 1_000_000n, BTC)).toEqual(price("USD", 1n, 2));
  });
});
