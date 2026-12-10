import { getCurrentUser } from "@/lib/auth/current-user";
import { getPerpMarketRepository } from "@/infrastructure/postgres/perp-market-repository";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store, max-age=0", Pragma: "no-cache", Vary: "Cookie" };

/** Shared SHADOW market data and predictions (no account data); signed-in users only. */
export async function GET() {
  const user = await getCurrentUser();
  if (!user) return Response.json({ error: "UNAUTHENTICATED" }, { status: 401, headers });
  try {
    const repository = getPerpMarketRepository();
    if (!repository) return Response.json({ error: "FUTURES_SHADOW_UNAVAILABLE" }, { status: 503, headers });
    return Response.json(await repository.loadShadowStatus(Date.now()), { headers });
  } catch {
    console.error("FUTURES_SHADOW_READ_FAILED");
    return Response.json({ error: "FUTURES_SHADOW_READ_FAILED" }, { status: 503, headers });
  }
}
