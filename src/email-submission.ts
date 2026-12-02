// SPDX-License-Identifier: AGPL-3.0-only
import { withTimeout } from "./with-timeout";
import { parseEmailAddress } from "./notification-jobs";
import type { TransportOutcome } from "./notification-outcomes";

export type EmailBindings = { EMAIL?: SendEmail; EMAIL_FROM?: string };
type EmailContent = { to: string; subject: string; text: string; html: string };

const permanentErrors = new Set([
  "E_VALIDATION_ERROR", "E_FIELD_MISSING", "E_TOO_MANY_RECIPIENTS", "E_TOO_MANY_ATTACHMENTS",
  "E_SENDER_NOT_VERIFIED", "E_SENDER_DOMAIN_NOT_AVAILABLE", "E_SENDER_DOMAIN_NOT_CONFIGURED",
  "E_RECIPIENT_NOT_ALLOWED", "E_RECIPIENT_PLAN_RESTRICTED", "E_RECIPIENT_SUPPRESSED",
  "E_ACCOUNT_SUSPENDED", "E_CONTENT_TOO_LARGE", "E_DELIVERY_FAILED",
  "E_HEADER_NOT_ALLOWED", "E_HEADER_USE_API_FIELD", "E_HEADER_VALUE_INVALID", "E_HEADER_VALUE_TOO_LONG",
  "E_HEADER_NAME_INVALID", "E_HEADERS_TOO_LARGE", "E_HEADERS_TOO_MANY",
]);

export async function submitEmail(env: EmailBindings, email: EmailContent): Promise<TransportOutcome> {
  const from = parseEmailAddress(env.EMAIL_FROM);
  if (!env.EMAIL || !from) return { status: "permanent", reason: "provider_rejected" };
  try {
    await withTimeout(env.EMAIL.send({ ...email, from }), 10_000, "Email submission timed out");
    return { status: "accepted" };
  } catch (error) {
    const code = error && typeof error === "object" && "code" in error ? error.code : undefined;
    if (code === "E_RATE_LIMIT_EXCEEDED" || code === "E_DAILY_LIMIT_EXCEEDED")
      return { status: "temporary", reason: "rate_limited" };
    if (code === "E_INTERNAL_SERVER_ERROR" || code === "E_EMAIL_SENDING_NOT_READY")
      return { status: "temporary", reason: "provider_unavailable" };
    if (error instanceof TypeError || (typeof code === "string" && permanentErrors.has(code)))
      return { status: "permanent", reason: "provider_rejected" };
    return { status: "temporary", reason: "network" };
  }
}
