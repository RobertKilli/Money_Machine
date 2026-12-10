import type { PerpPaperSummary } from "./run-perp-paper-replay";

/** Owner-scoped read model for the PAPER futures dashboard. Money and atoms are decimal strings. */
export interface PerpPaperStatusReadModel {
  readonly mode: "PAPER";
  readonly account: PerpPaperAccountStatus | null;
}

export interface PerpPaperAccountStatus {
  readonly financialAccountId: string;
  readonly currency: "USD";
  readonly cashMinor: string;
  readonly marginPostedMinor: string;
  readonly realizedPnlMinor: string;
  readonly feesMinor: string;
  readonly fundingMinor: string;
  readonly liquidationFeesMinor: string;
  readonly openPositions: readonly PerpPaperOpenPositionView[];
  /** Latest first, at most 50. */
  readonly recentCloses: readonly PerpPaperCloseView[];
  readonly latestRun: { readonly runId: string; readonly recordedAt: string; readonly summary: PerpPaperSummary } | null;
}

export interface PerpPaperOpenPositionView {
  readonly positionId: string;
  readonly instrumentId: string;
  readonly side: "LONG" | "SHORT";
  readonly quantityAtoms: string;
  readonly quantityScale: number;
  readonly entryPriceAtoms: string;
  readonly priceScale: number;
  readonly leverage: number;
  readonly marginMinor: string;
  readonly stopPriceAtoms: string;
  readonly liquidationPriceAtoms: string;
  readonly openedAt: string;
}

export interface PerpPaperCloseView {
  readonly positionId: string;
  readonly instrumentId: string;
  readonly side: "LONG" | "SHORT";
  readonly reason: "HORIZON" | "STOP" | "LIQUIDATION";
  readonly openedAt: string;
  readonly closedAt: string;
  readonly closeMarkAtoms: string;
  readonly fundingMinor: string;
  readonly netMinor: string;
}

export const PERP_PAPER_RECENT_CLOSES_LIMIT = 50;
