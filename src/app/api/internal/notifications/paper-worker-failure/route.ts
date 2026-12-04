import { isValidSchedulerBearer } from "@/domain/notifications/scheduler-auth";
import { processPaperWorkerFailureAlertAt } from "@/application/notifications/process-paper-worker-failure-alert";
import { getNotificationOperationalHistory } from "@/infrastructure/postgres/notification-repository";

export const runtime = "nodejs";

export async function POST(request: Request) {
  if (!isValidSchedulerBearer(request.headers.get("authorization"), process.env.PAPER_WORKER_FAILURE_ALERT_SECRET)) {
    return Response.json({ error: "UNAUTHORIZED" }, { status: 401 });
  }

  const adminUserId = process.env.NOTIFICATION_SCHEDULER_ADMIN_USER_ID;
  if (!adminUserId) return Response.json({ error: "OWNER_ALERT_NOT_CONFIGURED" }, { status: 503 });

  let body: unknown;
  try { body = await request.json(); } catch { return Response.json({ error: "INVALID_REQUEST" }, { status: 400 }); }
  if (!body || typeof body !== "object" || Array.isArray(body)) return Response.json({ error: "INVALID_REQUEST" }, { status: 400 });
  const record = body as Record<string, unknown>;
  if (Object.keys(record).length !== 1 || typeof record.workflowRunId !== "string" || !/^\d{1,20}$/.test(record.workflowRunId)) {
    return Response.json({ error: "INVALID_REQUEST" }, { status: 400 });
  }

  const asOf = new Date();
  try {
    const { alertEventId, result } = await processPaperWorkerFailureAlertAt({ adminUserId, workflowRunId: record.workflowRunId, asOf });
    const outcome = result.results[0];
    if (result.sent > 0) return Response.json({ ok: true, delivered: true });
    if (outcome?.reasonCode === "COOLDOWN_ACTIVE") {
      return Response.json({ ok: true, delivered: false, deduplicated: true });
    }
    if (outcome?.reasonCode === "ALREADY_DELIVERED") {
      const history = await getNotificationOperationalHistory(adminUserId);
      if (history.some(record => record.alertEventId === alertEventId && record.status === "SENT" && record.subscriptionId)) {
        return Response.json({ ok: true, delivered: false, deduplicated: true });
      }
    }
    return Response.json({ error: "OWNER_ALERT_NOT_DELIVERED" }, { status: 503 });
  } catch {
    return Response.json({ error: "OWNER_ALERT_PROCESSING_FAILED" }, { status: 503 });
  }
}
