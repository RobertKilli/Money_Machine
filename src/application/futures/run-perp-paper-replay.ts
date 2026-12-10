import { money } from "@/domain/financial/money";
import { price, type Price } from "@/domain/financial/price";
import { ceilingDivision, floorDivision } from "@/domain/financial/rounding";
import { createVirtualDepositTransaction } from "@/domain/ledger/ledger";
import { predictDirection } from "@/domain/futures/directional-signal";
import { validateFundingEvents, validateMarkBarSeries, type FundingEvent, type MarkBar } from "@/domain/futures/mark-bars";
import { BAR_INTERVAL_MS, DIRECTIONAL_SIGNAL_PARAMS } from "@/domain/futures/policies";
import { assertPriceUnit, type PerpSide } from "@/domain/futures/perp/perp-math";
import { getPerpInstrument, PERP_EXECUTION_PARAMS, PERP_RISK_PARAMS } from "@/domain/futures/perp/perp-policies";
import { assessPerpProposal, type PerpProposal, type PerpRiskCode } from "@/domain/futures/perp/perp-risk";
import {
  applyFunding,
  applyMark,
  closePosition,
  emptyPerpAccountState,
  openPosition,
  projectAccount,
  type PerpAccountState,
  type PerpClosedPosition,
} from "@/domain/futures/perp/perp-simulator";

export interface PerpPaperReplayInput {
  readonly financialAccountId: string;
  readonly startingCashMinor: bigint;
  readonly bars: readonly MarkBar[];
  readonly funding: readonly FundingEvent[];
  readonly leverage: bigint;
}

export type PerpTradeRecord = PerpClosedPosition;

export interface PerpRejectedProposal {
  readonly at: number;
  readonly side: PerpSide;
  readonly codes: readonly PerpRiskCode[];
}

export interface PerpPaperSummary {
  readonly trades: number;
  readonly wins: number;
  readonly liquidations: number;
  readonly rejectedProposals: number;
  readonly netMinor: bigint;
  readonly maxDrawdownMinor: bigint;
  readonly endingEquityMinor: bigint;
}

export interface PerpPaperReplayResult {
  readonly state: PerpAccountState;
  readonly trades: readonly PerpTradeRecord[];
  readonly rejections: readonly PerpRejectedProposal[];
  readonly summary: PerpPaperSummary;
}

const BPS = 10_000n;
const DAY_MS = 86_400_000;
/** Stop 290 bps from the mark keeps the distance from the (worse) entry execution price under 300 bps. */
const STOP_FROM_MARK_BPS = 290n;
const MAX_PRICE_AGE_MS = 2 * BAR_INTERVAL_MS;

function stopFor(side: PerpSide, mark: Price): Price {
  const atoms = side === "LONG"
    ? floorDivision(mark.priceAtoms * (BPS - STOP_FROM_MARK_BPS), BPS)
    : ceilingDivision(mark.priceAtoms * (BPS + STOP_FROM_MARK_BPS), BPS);
  return price(mark.currencyCode, atoms, mark.priceScale);
}

/** Quantity whose margin at the expected buy price stays just under the per-position share of equity. */
function sizeQuantity(equityMinor: bigint, leverage: bigint, mark: Price, instrumentId: MarkBar["instrumentId"]): bigint {
  const instrument = getPerpInstrument(instrumentId);
  const targetMargin = floorDivision(equityMinor * PERP_RISK_PARAMS.maxPositionMarginBpsOfEquity, BPS) - 1n;
  if (targetMargin <= 0n) return 0n;
  const worstPrice = ceilingDivision(mark.priceAtoms * (BPS + PERP_EXECUTION_PARAMS.halfSpreadBps + PERP_EXECUTION_PARAMS.slippageBps), BPS);
  const divisor = 10n ** BigInt(instrument.quantityScale + instrument.priceScale);
  const raw = floorDivision(targetMargin * leverage * divisor, worstPrice);
  return raw - (raw % instrument.minimumQuantityIncrementAtoms);
}

/**
 * Offline PAPER replay: trades the F1 directional signal on one instrument with the F2 simulator.
 * One decision per bar at its availableAt. No network, database or real order.
 */
export function runPerpPaperReplay(input: PerpPaperReplayInput): PerpPaperReplayResult {
  const bars = validateMarkBarSeries(input.bars);
  const funding = [...validateFundingEvents(input.funding)].sort((a, b) => a.fundingTime - b.fundingTime);
  const instrumentId = bars[0].instrumentId;
  assertPriceUnit(bars[0].close, getPerpInstrument(instrumentId)); // the series is validated to one price unit
  const horizonMs = DIRECTIONAL_SIGNAL_PARAMS.horizonBars * BAR_INTERVAL_MS;

  let state = emptyPerpAccountState(input.financialAccountId);
  state = Object.freeze({
    ...state,
    journals: Object.freeze([createVirtualDepositTransaction({
      id: `${input.financialAccountId}:starting-deposit`,
      financialAccountId: input.financialAccountId,
      occurredAt: new Date(bars[0].openTime),
      amount: money("USD", input.startingCashMinor),
      idempotencyRecordId: `${input.financialAccountId}:starting-deposit`,
      cashAccount: state.accounts.cash,
      contributedCapitalAccount: state.accounts.contributedCapital,
    })]),
  });

  const rejections: PerpRejectedProposal[] = [];
  let fundingIndex = 0;
  let highWater = input.startingCashMinor;
  let maxDrawdown = 0n;
  let currentDay = -1;
  let dayStartEquity = input.startingCashMinor;
  /** Equity after the previous bar was processed: the baseline for a new UTC day, before this bar's events. */
  let equityBeforeBar = input.startingCashMinor;

  for (const bar of bars) {
    const at = bar.availableAt;
    const mark = bar.close;
    const day = Math.floor(at / DAY_MS);
    if (day !== currentDay) {
      currentDay = day;
      dayStartEquity = equityBeforeBar;
    }

    while (fundingIndex < funding.length && funding[fundingIndex].fundingTime <= at) {
      const event = funding[fundingIndex];
      if (event.instrumentId === instrumentId) state = applyFunding(state, instrumentId, event.ratePpm, mark, event.fundingTime);
      fundingIndex += 1;
    }
    state = applyMark(state, instrumentId, mark, at);
    for (const position of state.positions) {
      if (at - position.openedAt >= horizonMs) state = closePosition(state, position.positionId, mark, at, "HORIZON");
    }

    const projection = projectAccount(state, { [instrumentId]: mark });
    equityBeforeBar = projection.equityMinor;
    if (projection.equityMinor > highWater) highWater = projection.equityMinor;
    if (highWater - projection.equityMinor > maxDrawdown) maxDrawdown = highWater - projection.equityMinor;

    if (state.positions.some((position) => position.instrumentId === instrumentId)) continue;
    const prediction = predictDirection(bars, at);
    if (prediction.direction === "FLAT") continue;

    const side: PerpSide = prediction.direction;
    const proposal: PerpProposal = {
      instrumentId,
      side,
      quantityAtoms: sizeQuantity(projection.equityMinor, input.leverage, mark, instrumentId),
      leverage: input.leverage,
      referenceMark: mark,
      markAvailableAt: bar.availableAt,
      stopPrice: stopFor(side, mark),
      decisionTimestamp: at,
    };
    const decision = assessPerpProposal(proposal, {
      paperOnly: true,
      accountActive: true,
      equityMinor: projection.equityMinor,
      cashMinor: projection.cashMinor,
      marginInUseMinor: projection.marginPostedMinor,
      openInstrumentIds: state.positions.map((position) => position.instrumentId),
      dayStartEquityMinor: dayStartEquity,
      highWaterEquityMinor: highWater,
      maxPriceAgeMs: MAX_PRICE_AGE_MS,
    });
    if (decision.disposition === "APPROVE") state = openPosition(state, proposal, decision, at);
    else rejections.push(Object.freeze({ at, side, codes: Object.freeze(decision.violations.map((violation) => violation.code)) }));
  }

  const lastMark = bars[bars.length - 1].close;
  const ending = projectAccount(state, { [instrumentId]: lastMark });
  const trades = state.closed;
  return Object.freeze({
    state,
    trades,
    rejections: Object.freeze(rejections),
    summary: Object.freeze({
      trades: trades.length,
      wins: trades.filter((trade) => trade.netMinor > 0n).length,
      liquidations: trades.filter((trade) => trade.reason === "LIQUIDATION").length,
      rejectedProposals: rejections.length,
      netMinor: trades.reduce((sum, trade) => sum + trade.netMinor, 0n),
      maxDrawdownMinor: maxDrawdown,
      endingEquityMinor: ending.equityMinor,
    }),
  });
}
