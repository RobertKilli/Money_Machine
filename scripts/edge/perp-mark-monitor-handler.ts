import { runMarkMonitorTick, type MarkMonitorDeps } from "../../src/application/futures/run-mark-monitor-tick";

/** Everything the handler needs from outside, so tests can run it without a network or a database. */
export interface MarkMonitorHandlerDeps extends MarkMonitorDeps {
  /** The shared secret from Vault, or null when it is not set. */
  readSecret(): Promise<string | null>;
}

const JSON_HEADERS = { "content-type": "application/json", "cache-control": "no-store" } as const;
const reply = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: JSON_HEADERS });

/** Constant-time comparison: always walks the longer of the two inputs. */
function safeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i += 1) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/**
 * Order matters: method, then the configured secret (503 when absent), then the caller's secret (401), and only then any
 * Kraken call or database write. Errors never carry raw text back to the caller.
 */
export async function handleMarkMonitorRequest(request: Request, deps: MarkMonitorHandlerDeps): Promise<Response> {
  if (request.method !== "POST") return reply(405, { error: "METHOD_NOT_ALLOWED" });
  let secret: string | null;
  try {
    secret = await deps.readSecret();
  } catch {
    return reply(503, { error: "SECRET_UNAVAILABLE" });
  }
  if (!secret) return reply(503, { error: "SECRET_NOT_CONFIGURED" });
  if (!safeEqual(request.headers.get("x-monitor-secret") ?? "", secret)) return reply(401, { error: "UNAUTHORIZED" });
  const result = await runMarkMonitorTick(deps);
  return reply(200, result);
}
