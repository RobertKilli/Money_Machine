import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseV3ActivationApproval, type V3ActivationApprovalState } from "../src/domain/futures/btc-trend-v3-auto-activation";
import { runFuturesShadowTick } from "../src/application/futures/run-futures-shadow-tick";
import { DIRECTIONAL_INSTRUMENTS } from "../src/domain/futures/policies";
import { createKrakenPerpSource } from "../src/infrastructure/futures/kraken-perp-transport";
import { PerpMarketRepository } from "../src/infrastructure/postgres/perp-market-repository";

const AMENDMENT_2 = "docs/superpowers/specs/2026-12-20-directional-signal-v3-amendment-2.md";
const APPROVAL_FILE = "config/futures/v3-activation-approval.json";

/** Reads the repo's owner-approval file. A missing or unreadable file is "not approved"; nothing here can approve anything. */
function readV3Approval(): V3ActivationApprovalState {
  const approvalPath = resolve(process.cwd(), APPROVAL_FILE);
  if (!existsSync(approvalPath)) return { status: "NOT_APPROVED" };
  try {
    const amendment = readFileSync(resolve(process.cwd(), AMENDMENT_2), "utf8").replace(/\r\n/g, "\n");
    return parseV3ActivationApproval(JSON.parse(readFileSync(approvalPath, "utf8")) as unknown, createHash("sha256").update(amendment).digest("hex"));
  } catch {
    return { status: "INVALID", code: "APPROVAL_UNREADABLE" };
  }
}

// One hourly SHADOW tick: public Kraken mark candles and funding in, predictions and scores out.
// No orders, no account, no money. Refuses to run unless the gated workflow authorizes it.
async function main(): Promise<void> {
  if (process.env.FUTURES_SHADOW_RUNTIME !== "AUTHORIZED") {
    console.error(JSON.stringify({ status: "REFUSED", code: "FUTURES_SHADOW_RUNTIME_NOT_AUTHORIZED" }));
    process.exitCode = 2;
    return;
  }
  const databaseUrl = process.env.DATABASE_URL;
  if (!databaseUrl) {
    console.error(JSON.stringify({ status: "FAILED", code: "DATABASE_URL_MISSING" }));
    process.exitCode = 1;
    return;
  }
  const store = new PerpMarketRepository(databaseUrl, { ssl: "require" });
  try {
    const report = await runFuturesShadowTick({
      source: createKrakenPerpSource(),
      store,
      now: Date.now,
      instruments: DIRECTIONAL_INSTRUMENTS,
      v3ActivationApproval: readV3Approval(),
    });
    console.log(JSON.stringify({ status: report.outcome, instruments: report.instruments }));
    // PARTIAL fails the job too, so a blocked instrument is visible in Actions instead of a green run.
    if (report.outcome !== "OK") process.exitCode = 1;
  } catch {
    console.error(JSON.stringify({ status: "FAILED", code: "FUTURES_SHADOW_TICK_FAILED" }));
    process.exitCode = 1;
  } finally {
    await store.close();
  }
}

void main();
