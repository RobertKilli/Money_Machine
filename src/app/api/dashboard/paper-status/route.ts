import { getCurrentUser } from "@/lib/auth/current-user";
import { logPaperReadFailure } from "@/lib/paper-read-diagnostics";
import { getStandingPaperStatusRepository } from "@/infrastructure/postgres/standing-paper-policy-repository";

export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "private, no-store, max-age=0", Pragma: "no-cache", Vary: "Cookie" };

export async function GET() {
  const user = await getCurrentUser();
  if (!user) return Response.json({ error: "UNAUTHENTICATED" }, { status: 401, headers });
  let stage: "repository_init" | "read" = "repository_init";
  try {
    const repository = getStandingPaperStatusRepository();
    if (!repository) {
      console.error("PAPER_READ_DIAGNOSTIC", { route: "paper-status", stage, code: "DATABASE_URL_MISSING" });
      return Response.json({ error: "PAPER_STATUS_UNAVAILABLE" }, { status: 503, headers });
    }
    stage = "read";
    return Response.json(await repository.loadOwnedStatus(user.id), { headers });
  } catch (error) {
    logPaperReadFailure("paper-status", stage, error);
    return Response.json({ error: "PAPER_STATUS_READ_FAILED" }, { status: 503, headers });
  }
}
