import type { Price } from "@/domain/financial/price";
import { calculateAccountBalance, type LedgerTransaction } from "@/domain/ledger/ledger";
import type { DirectionalInstrumentId } from "../policies";
import { fillClose, fillOpen, fundingPaymentMinor, realizedPnlMinor } from "./perp-execution";
import { closeJournal, createPerpLedgerAccounts, fundingJournal, liquidationJournal, openJournal, type PerpLedgerAccounts } from "./perp-ledger";
import { assertPriceUnit, initialMarginMinor, isLiquidated, liquidationPrice, unrealizedPnlMinor, type PerpPosition } from "./perp-math";
import { getPerpInstrument } from "./perp-policies";
import type { PerpProposal, PerpRiskDecision } from "./perp-risk";

export type PerpCloseReason = "HORIZON" | "STOP" | "LIQUIDATION";

export interface PerpOpenPosition extends PerpPosition {
  readonly openFeeMinor: bigint;
  /** Net funding so far: positive paid, negative received. */
  readonly fundingMinor: bigint;
}

export interface PerpClosedPosition {
  readonly positionId: string;
  readonly instrumentId: DirectionalInstrumentId;
  readonly side: PerpPosition["side"];
  readonly openedAt: number;
  readonly closedAt: number;
  readonly reason: PerpCloseReason;
  readonly closeMark: Price;
  /** Realized P&L minus open fee, close or liquidation fee, and net funding. */
  readonly netMinor: bigint;
  /** The position as it was when it closed (entry, size, margin, stops, open fee, funding). */
  readonly position: PerpOpenPosition;
}

export interface PerpAccountState {
  readonly financialAccountId: string;
  readonly accounts: PerpLedgerAccounts;
  readonly journals: readonly LedgerTransaction[];
  readonly positions: readonly PerpOpenPosition[];
  readonly closed: readonly PerpClosedPosition[];
}

export function emptyPerpAccountState(financialAccountId: string): PerpAccountState {
  return Object.freeze({
    financialAccountId,
    accounts: createPerpLedgerAccounts(financialAccountId),
    journals: Object.freeze([]),
    positions: Object.freeze([]),
    closed: Object.freeze([]),
  });
}

function withChanges(state: PerpAccountState, changes: Partial<PerpAccountState>): PerpAccountState {
  return Object.freeze({ ...state, ...changes });
}

function hasJournal(state: PerpAccountState, id: string): boolean {
  return state.journals.some((journal) => journal.id === id);
}

export function openPosition(state: PerpAccountState, proposal: PerpProposal, approval: PerpRiskDecision, at: number): PerpAccountState {
  if (approval.disposition !== "APPROVE") throw new Error("NOT_RISK_APPROVED: only risk-approved proposals can be filled");
  const positionId = `${proposal.instrumentId}:${at}`;
  if (state.positions.some((p) => p.positionId === positionId) || state.closed.some((p) => p.positionId === positionId)) return state;

  const instrument = getPerpInstrument(proposal.instrumentId);
  assertPriceUnit(proposal.referenceMark, instrument);
  assertPriceUnit(proposal.stopPrice, instrument);
  const fill = fillOpen(proposal.side, proposal.quantityAtoms, proposal.referenceMark, instrument);
  const marginMinor = initialMarginMinor(fill.notionalMinor, proposal.leverage);
  const position: PerpOpenPosition = Object.freeze({
    positionId,
    instrumentId: proposal.instrumentId,
    side: proposal.side,
    quantityAtoms: proposal.quantityAtoms,
    entryPrice: fill.executionPrice,
    leverage: proposal.leverage,
    marginMinor,
    stopPrice: proposal.stopPrice,
    liquidationPrice: liquidationPrice(proposal.side, proposal.quantityAtoms, fill.executionPrice, marginMinor, instrument),
    openedAt: at,
    openFeeMinor: fill.feeMinor,
    fundingMinor: 0n,
  });
  const journal = openJournal({ id: `${positionId}:open`, accounts: state.accounts, occurredAt: new Date(at), marginMinor, feeMinor: fill.feeMinor });
  return withChanges(state, {
    journals: Object.freeze([...state.journals, journal]),
    positions: Object.freeze([...state.positions, position]),
  });
}

function finish(state: PerpAccountState, position: PerpOpenPosition, journal: LedgerTransaction, record: Omit<PerpClosedPosition, "positionId" | "instrumentId" | "side" | "openedAt" | "position">): PerpAccountState {
  return withChanges(state, {
    journals: Object.freeze([...state.journals, journal]),
    positions: Object.freeze(state.positions.filter((p) => p.positionId !== position.positionId)),
    closed: Object.freeze([...state.closed, Object.freeze({
      positionId: position.positionId,
      instrumentId: position.instrumentId,
      side: position.side,
      openedAt: position.openedAt,
      position,
      ...record,
    })]),
  });
}

/**
 * Liquidation consumes the whole posted margin: the loss at the liquidation price is booked as
 * realized P&L (capped at the margin) and the remainder as liquidation fee. Nothing is returned to cash.
 */
function liquidate(state: PerpAccountState, position: PerpOpenPosition, mark: Price, at: number): PerpAccountState {
  const instrument = getPerpInstrument(position.instrumentId);
  const lossAtLiquidation = -unrealizedPnlMinor(position, position.liquidationPrice, instrument);
  const lossMinor = lossAtLiquidation < 0n ? 0n : lossAtLiquidation > position.marginMinor ? position.marginMinor : lossAtLiquidation;
  const liquidationFeeMinor = position.marginMinor - lossMinor;
  const journal = liquidationJournal({
    id: `${position.positionId}:liquidation`, accounts: state.accounts, occurredAt: new Date(at),
    marginMinor: position.marginMinor, lossMinor, liquidationFeeMinor,
  });
  return finish(state, position, journal, {
    closedAt: at, reason: "LIQUIDATION", closeMark: mark,
    netMinor: -(position.marginMinor + position.openFeeMinor + position.fundingMinor),
  });
}

export function closePosition(state: PerpAccountState, positionId: string, mark: Price, at: number, reason: "HORIZON" | "STOP"): PerpAccountState {
  const position = state.positions.find((p) => p.positionId === positionId);
  if (!position) return state;
  const instrument = getPerpInstrument(position.instrumentId);
  assertPriceUnit(mark, instrument);
  const fill = fillClose(position, mark, instrument);
  const pnl = realizedPnlMinor(position, fill, instrument);
  if (-pnl + fill.feeMinor > position.marginMinor) return liquidate(state, position, mark, at);
  const journal = closeJournal({
    id: `${positionId}:close`, accounts: state.accounts, occurredAt: new Date(at),
    marginMinor: position.marginMinor, realizedPnlMinor: pnl, feeMinor: fill.feeMinor,
  });
  return finish(state, position, journal, {
    closedAt: at, reason, closeMark: mark,
    netMinor: pnl - position.openFeeMinor - fill.feeMinor - position.fundingMinor,
  });
}

export function applyMark(state: PerpAccountState, instrumentId: DirectionalInstrumentId, mark: Price, at: number): PerpAccountState {
  assertPriceUnit(mark, getPerpInstrument(instrumentId));
  let next = state;
  for (const position of state.positions.filter((p) => p.instrumentId === instrumentId)) {
    if (isLiquidated(position, mark)) {
      next = liquidate(next, position, mark, at);
      continue;
    }
    const stopped = position.side === "LONG"
      ? mark.priceAtoms <= position.stopPrice.priceAtoms
      : mark.priceAtoms >= position.stopPrice.priceAtoms;
    if (stopped) next = closePosition(next, position.positionId, mark, at, "STOP");
  }
  return next;
}

/** Funding is paid from cash; a payment larger than the available cash fails closed (INSUFFICIENT_CASH_FOR_FUNDING). */
export function applyFunding(state: PerpAccountState, instrumentId: DirectionalInstrumentId, ratePpm: bigint, mark: Price, at: number): PerpAccountState {
  assertPriceUnit(mark, getPerpInstrument(instrumentId));
  let next = state;
  for (const position of state.positions.filter((p) => p.instrumentId === instrumentId)) {
    const id = `${position.positionId}:funding:${at}`;
    if (hasJournal(next, id)) continue;
    const amount = fundingPaymentMinor(position, mark, ratePpm, getPerpInstrument(instrumentId));
    if (amount === 0n) continue;
    const cash = calculateAccountBalance(next.journals.flatMap((journal) => journal.entries), next.accounts.cash);
    if (amount > cash) throw new Error(`INSUFFICIENT_CASH_FOR_FUNDING: ${position.positionId} owes ${amount} with ${cash} cash`);
    const journal = fundingJournal({ id, accounts: next.accounts, occurredAt: new Date(at), fundingMinor: amount });
    next = withChanges(next, {
      journals: Object.freeze([...next.journals, journal]),
      positions: Object.freeze(next.positions.map((p) =>
        p.positionId === position.positionId ? Object.freeze({ ...p, fundingMinor: p.fundingMinor + amount }) : p)),
    });
  }
  return next;
}

export interface PerpAccountProjection {
  readonly cashMinor: bigint;
  readonly marginPostedMinor: bigint;
  readonly unrealizedPnlMinor: bigint;
  readonly equityMinor: bigint;
}

export function projectAccount(state: PerpAccountState, marks: Partial<Record<DirectionalInstrumentId, Price>>): PerpAccountProjection {
  const entries = state.journals.flatMap((journal) => journal.entries);
  const cashMinor = calculateAccountBalance(entries, state.accounts.cash);
  const marginPostedMinor = calculateAccountBalance(entries, state.accounts.marginPosted);
  let unrealized = 0n;
  for (const position of state.positions) {
    const mark = marks[position.instrumentId];
    if (!mark) throw new Error(`MISSING_MARK: no mark for ${position.instrumentId}`);
    unrealized += unrealizedPnlMinor(position, mark, getPerpInstrument(position.instrumentId));
  }
  return Object.freeze({ cashMinor, marginPostedMinor, unrealizedPnlMinor: unrealized, equityMinor: cashMinor + marginPostedMinor + unrealized });
}
