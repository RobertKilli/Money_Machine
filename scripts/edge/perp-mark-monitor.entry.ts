import postgres from "postgres";
import { insertMarkTicks } from "../../src/infrastructure/postgres/perp-mark-tick-repository";
import { handleMarkMonitorRequest, type MarkMonitorHandlerDeps } from "./perp-mark-monitor-handler";
import { createFetchMinuteMarks } from "./perp-mark-monitor-kraken";

// Entry point of the perp-mark-monitor Edge Function. supabase/functions/perp-mark-monitor/index.ts is generated from this
// file by `npm run edge:build:mark-monitor`; do not edit that file by hand.
interface DenoGlobal {
  env: { get(name: string): string | undefined };
  serve(handler: (request: Request) => Promise<Response> | Response): unknown;
}
const deno = (globalThis as unknown as { Deno?: DenoGlobal }).Deno;

let client: ReturnType<typeof postgres> | undefined;
function database() {
  const url = deno?.env.get("SUPABASE_DB_URL");
  if (!url) throw new Error("SUPABASE_DB_URL_MISSING");
  client ??= postgres(url, { max: 1, prepare: false, idle_timeout: 10, onnotice: () => undefined });
  return client;
}

const fetchMinuteMarks = createFetchMinuteMarks();
const deps: MarkMonitorHandlerDeps = {
  now: () => Date.now(),
  fetchMinuteMarks,
  insertTicks: (ticks) => insertMarkTicks(database(), ticks),
  async readSecret() {
    const rows = await database()<{ decrypted_secret: string | null }[]>`
      select decrypted_secret from vault.decrypted_secrets where name = 'mark_monitor_secret' limit 1`;
    return rows[0]?.decrypted_secret ?? null;
  },
};

deno?.serve((request) => handleMarkMonitorRequest(request, deps));
