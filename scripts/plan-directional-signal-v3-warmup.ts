import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { buildBtcTrendV3WarmupPlan } from "../src/domain/futures/btc-trend-v3-warmup-plan";

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== "--activation-hour") {
  throw new Error("USAGE: npm run futures:shadow:v3:warmup:plan -- --activation-hour YYYY-MM-DDTHH:00:00.000Z");
}
const plan = buildBtcTrendV3WarmupPlan(args[1]!);
const directory = resolve(process.cwd(), ".cache/btc-trend-v3-warmup", plan.requestPlanSha256);
mkdirSync(directory, { recursive: true });
writeFileSync(resolve(directory, "plan.json"), `${JSON.stringify(plan, null, 2)}\n`, "utf8");
process.stdout.write(`${JSON.stringify({
  mode: "PLAN_ONLY_NO_NETWORK",
  activationHourUtc: new Date(plan.activationHourUtc).toISOString(),
  warmupWindowUtc: { from: new Date(plan.fromUtc).toISOString(), toExclusive: new Date(plan.toUtc).toISOString() },
  completeUtcDays: plan.warmupDays,
  plannedUniqueRequests: plan.plannedRequestCount,
  hardRequestCap: plan.hardRequestCap,
  retryAllowance: plan.retryAllowance,
  totalAttemptCap: plan.totalAttemptCap,
  expectedHourlyRows: plan.plannedHourlyRows,
  requestPlanSha256: plan.requestPlanSha256,
  planFile: `.cache/btc-trend-v3-warmup/${plan.requestPlanSha256}/plan.json`,
  networkRequestsMade: 0,
}, null, 2)}\n`);
