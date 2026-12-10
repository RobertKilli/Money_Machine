import { runShadowReplay } from "../src/application/futures/run-shadow-replay";
import { DIRECTIONAL_COST_VERSION, DIRECTIONAL_SIGNAL_VERSION } from "../src/domain/futures/policies";
import type { FundingEvent } from "../src/domain/futures/mark-bars";
import { barsFromCloses, FIXTURE_START_PRICE_ATOMS } from "../tests/fixtures/futures/mark-bar-fixtures";

// Local, offline demo on synthetic fixture data. No network, database, scheduler or position.
const T0 = Date.UTC(2026, 0, 1);
const closes: bigint[] = [];
let priceAtoms = FIXTURE_START_PRICE_ATOMS;
for (let i = 0; i < 500; i += 1) {
  const segment = Math.floor(i / 100);
  const step = [10_000n, -12_000n, 0n, 15_000n, -8_000n][segment];
  const wobble = i % 7 === 0 ? 30_000n : i % 5 === 0 ? -25_000n : 0n;
  priceAtoms += step + wobble;
  closes.push(priceAtoms);
}
const bars = barsFromCloses("BTC-USD-PERP", T0, closes);
const funding: FundingEvent[] = bars
  .filter((_, index) => index % 8 === 7)
  .map((bar, index) => ({ instrumentId: "BTC-USD-PERP", fundingTime: bar.closeTime, ratePpm: index % 3 === 0 ? -40n : 80n }));

const { scoreboard } = runShadowReplay({ bars, funding, asOf: bars[bars.length - 1].availableAt });

const lines = [
  "SHADOW – simulated, not a forecast. Synthetic fixture data.",
  "The synthetic series has trends built in, so these numbers say nothing about real markets.",
  `Policies: ${DIRECTIONAL_SIGNAL_VERSION}, ${DIRECTIONAL_COST_VERSION}. Instrument: BTC-USD-PERP, ${bars.length} hourly bars.`,
  "",
  `Predictions:           ${scoreboard.total} (pending ${scoreboard.pending}, flat ${scoreboard.scoredFlat}, directional ${scoreboard.scoredDirectional})`,
  `Hits (net > 0):        ${scoreboard.hits}`,
  `Hit rate:              ${scoreboard.hitRateBps === null ? "n/a" : `${scoreboard.hitRateBps} bps`}`,
  `Net sum:               ${scoreboard.sumNetBps} bps`,
  `Net per prediction:    ${scoreboard.netExpectancyBps === null ? "n/a" : `${scoreboard.netExpectancyBps} bps`}`,
  `Max drawdown:          ${scoreboard.maxDrawdownBps} bps`,
  `F1 gate criteria met:  ${scoreboard.gateCriteriaMet ? "yes" : "no"} (owner decides)`,
];
console.log(lines.join("\n"));
