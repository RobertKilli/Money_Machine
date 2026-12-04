import "server-only";
import { createPaperWorkerFailureAlert } from "@/domain/notifications/alerts";
import { processAdminNotificationAlertsAt, type AlertCandidateSource } from "@/application/notifications/process-admin-notification-alerts";

/** Delivers one fixed, idempotent alert through the existing admin Web Push
 * processor. The caller must supply the server-configured admin and a
 * validated GitHub Actions workflow run ID. */
export async function processPaperWorkerFailureAlertAt(input: {
  readonly adminUserId: string;
  readonly workflowRunId: string;
  readonly asOf: Date;
}) {
  const candidate = createPaperWorkerFailureAlert({ workflowRunId: input.workflowRunId, occurredAt: input.asOf });
  const deriveCandidates: AlertCandidateSource = async () => [candidate];
  const result = await processAdminNotificationAlertsAt({ adminUserId: input.adminUserId, asOf: input.asOf, deriveCandidates });
  return { alertEventId: candidate.alertEventId, result };
}
