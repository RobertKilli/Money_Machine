import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import postgres from "postgres";
import { parseKrakenJsonText } from "../src/application/futures/kraken-json";
import { assertBtcTrendV3WarmupPlanApproved, buildBtcTrendV3WarmupPlan, validateBtcTrendV3WarmupCoverage, type BtcTrendV3WarmupCandle, type BtcTrendV3WarmupPlan } from "../src/domain/futures/btc-trend-v3-warmup-plan";
import { krakenCloseToPriceAtoms, parseKrakenCandleResponse } from "../src/domain/research/kraken-event-study-acquisition";

const args = process.argv.slice(2);
if (args.length !== 2 || args[0] !== "--approved-plan-sha256" || !/^[0-9a-f]{64}$/.test(args[1]!)) {
  throw new Error("USAGE: npm run futures:shadow:v3:activate -- --approved-plan-sha256 <APPROVED-SHA256>");
}
const approvedHash = args[1]!;
const directory = resolve(process.cwd(), ".cache/btc-trend-v3-warmup", approvedHash);
const planPath = resolve(directory, "plan.json");
if (!existsSync(planPath)) throw new Error("WARMUP_PLAN_FILE_MISSING");
const plan = JSON.parse(readFileSync(planPath, "utf8")) as BtcTrendV3WarmupPlan;
assertBtcTrendV3WarmupPlanApproved(plan, approvedHash);
if (JSON.stringify(plan) !== JSON.stringify(buildBtcTrendV3WarmupPlan(new Date(plan.activationHourUtc).toISOString()))) throw new Error("WARMUP_PLAN_CONTENT_TAMPERED");
const candles: BtcTrendV3WarmupCandle[] = [];
for (const request of plan.requests) {
  const path = resolve(directory, "responses", `${createHash("sha256").update(request.url).digest("hex")}.json`);
  if (!existsSync(path)) throw new Error("WARMUP_CACHE_INCOMPLETE");
  const envelope = JSON.parse(readFileSync(path, "utf8")) as { url: string; status: number; body: string; bodySha256: string };
  if (envelope.url !== `https://futures.kraken.com${request.url}` || envelope.status !== 200 ||
      createHash("sha256").update(envelope.body).digest("hex") !== envelope.bodySha256) throw new Error("WARMUP_CACHE_ENVELOPE_INVALID");
  const parsed = parseKrakenCandleResponse(parseKrakenJsonText(envelope.body), { ...request, kind: "HOURLY_MARKS" });
  if (parsed.candles.length !== 24) throw new Error("WARMUP_REQUEST_NOT_24_COMPLETE_HOURS");
  for (const candle of parsed.candles) candles.push({ openTime: candle.time, closeTime: candle.time + 3_600_000, closePriceAtoms: krakenCloseToPriceAtoms(candle.close) });
}
const rowCount = validateBtcTrendV3WarmupCoverage(plan, candles);
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error("DATABASE_UNCONFIGURED");
const db = postgres(databaseUrl, { max: 1, prepare: true, ssl: "require" });
try {
  await db.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext('perp-shadow-v3-activation'))`;
    const [phase] = await tx<{ status: string; activation_time: Date | null }[]>`select status, activation_time from public.perp_shadow_v3_phase where singleton = true for update`;
    if (!phase || phase.status !== "DISABLED" || phase.activation_time !== null) throw new Error("V3_PHASE_NOT_DISABLED");
    const now = Date.now();
    if (plan.activationHourUtc <= now || plan.activationHourUtc - now > 3_600_000) throw new Error("ACTIVATION_HOUR_NOT_NEXT_UTC_HOUR");
    for (const candle of candles) {
      await tx`insert into public.perp_shadow_v3_warmup_bars(open_time, close_time, close_price_atoms, price_scale, plan_sha256)
        values (${new Date(candle.openTime)}, ${new Date(candle.closeTime)}, ${candle.closePriceAtoms.toString()}::numeric, 2, ${approvedHash})`;
    }
    await tx`update public.perp_shadow_v3_phase set status = 'ACTIVE', activation_time = ${new Date(plan.activationHourUtc)},
      warmup_plan_sha256 = ${approvedHash}, warmup_row_count = ${rowCount}, updated_at = now() where singleton = true`;
    await tx`insert into public.perp_shadow_v3_events(event_time, event_type, details)
      values (${new Date(plan.activationHourUtc)}, 'ACTIVATED', ${tx.json({ planSha256: approvedHash, rowCount })})`;
  });
  process.stdout.write(`${JSON.stringify({ phase: "ACTIVE", activationTime: new Date(plan.activationHourUtc).toISOString(), warmupPlanSha256: approvedHash, warmupRows: rowCount })}\n`);
} finally {
  await db.end({ timeout: 5 });
}
