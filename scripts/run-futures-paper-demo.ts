import { runPerpPaperReplay } from "../src/application/futures/run-perp-paper-replay";
import type { FundingEvent } from "../src/domain/futures/mark-bars";
import { PERP_INSTRUMENT_REGISTRY_VERSION, PERP_RISK_POLICY_VERSION } from "../src/domain/futures/perp/perp-policies";
import { barsFromCloses } from "../tests/fixtures/futures/mark-bar-fixtures";

// Local, offline demo on synthetic fixture data. No network, database, scheduler, exchange or real order.
const T0 = Date.UTC(2026, 0, 1);
const closes: bigint[] = [];
let priceAtoms = 1_000_000_000n; // $100,000.00 per BTC
for (let i = 0; i < 500; i += 1) {
  const segment = Math.floor(i / 100);
  const stepBps = [8n, -10n, 0n, 12n, -6n][segment];
  const wobbleBps = i % 7 === 0 ? 25n : i % 5 === 0 ? -20n : 0n;
  priceAtoms = (priceAtoms * (10_000n + stepBps + wobbleBps)) / 10_000n;
  closes.push(priceAtoms);
}
const bars = barsFromCloses("BTC-USD-PERP", T0, closes);
const funding: FundingEvent[] = bars.map((bar, index) => ({
  instrumentId: "BTC-USD-PERP",
  fundingTime: bar.closeTime,
  ratePpm: index % 4 === 0 ? -10n : 12n,
}));

const { summary } = runPerpPaperReplay({ financialAccountId: "paper-futures-demo", startingCashMinor: 10_000_000n, bars, funding, leverage: 3n });

const usd = (minor: bigint) => `${minor < 0n ? "-" : ""}$${(minor < 0n ? -minor : minor) / 100n}.${String((minor < 0n ? -minor : minor) % 100n).padStart(2, "0")}`;
console.log([
  "PAPER – simulated, not a forecast. Synthetic fixture data and synthetic instrument values.",
  "The synthetic series has trends built in, so these numbers say nothing about real markets.",
  `Policies: ${PERP_INSTRUMENT_REGISTRY_VERSION}, ${PERP_RISK_POLICY_VERSION}. BTC-USD-PERP, 3x, ${bars.length} hourly bars, starting $100,000.00 virtual.`,
  "",
  `Trades:               ${summary.trades} (wins ${summary.wins}, liquidations ${summary.liquidations})`,
  `Rejected proposals:   ${summary.rejectedProposals}`,
  `Net of closed trades: ${usd(summary.netMinor)}`,
  `Max drawdown:         ${usd(summary.maxDrawdownMinor)}`,
  `Ending equity:        ${usd(summary.endingEquityMinor)}`,
].join("\n"));
