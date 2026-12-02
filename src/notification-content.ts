// SPDX-License-Identifier: AGPL-3.0-only
import type { NotificationEvent } from "./notification-jobs";

export function notificationName(event: NotificationEvent) {
  return event.monitorName.replace(/\s+/g, " ").replace(/[\p{Cc}\p{Bidi_Control}]/gu, "");
}

export function describeNotification(event: NotificationEvent) {
  const iso = (at: number) => new Date(at).toISOString();
  const message = (summary: string, ...details: string[]) => ({ summary, lines: [iso(event.at), ...details] });
  switch (event.kind) {
    case "incident.opened":
      return message("Incident opened");
    case "incident.recovered":
      return message("Incident recovered", "Opened " + iso(event.openedAt));
    case "maintenance.started":
      return message("Maintenance started", "Scheduled end " + iso(event.endsAt));
    case "maintenance.updated":
      return message("Maintenance end time changed", "Previous end " + iso(event.previousEndsAt), "Scheduled end " + iso(event.endsAt));
    case "maintenance.ended": {
      const started = "Started " + iso(event.startedAt);
      return event.reason === "early" ? message("Maintenance ended early", started, "Scheduled end " + iso(event.endsAt))
        : message("Maintenance expired", started);
    }
  }
}
