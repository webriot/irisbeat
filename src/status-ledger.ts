// SPDX-License-Identifier: AGPL-3.0-only
import type { AvailabilityHistory, Status } from './index';

export const stateLabel = {
  unknown: 'Awaiting check', up: 'Operational', down: 'Unavailable',
  maintenance: 'Maintenance', paused: 'Monitoring paused',
};

function escape(value: string) {
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
}

function timestamp(at: number, crossDay: boolean) {
  const value = new Date(at).toISOString();
  return '<time data-incident-time="' + (crossDay ? 'full' : 'compact') + '" datetime="' + value + '">' + value + '</time>';
}

export function banner(status: Status) {
  if (status.paused) return 'Monitoring paused';
  const states = new Set(status.monitors.map(monitor => monitor.state));
  if (!states.size) return 'No Monitors published';
  if (states.has('down') || status.incidents.some(incident => incident.closedAt === null)) return 'Services unavailable';
  if (states.size === 1 && states.has('maintenance')) return 'Maintenance';
  if (states.size === 1 && states.has('up')) return 'All services operational';
  return states.size === 2 && states.has('maintenance') && states.has('up') ? 'Some services in Maintenance' : 'Awaiting check';
}

export function history(history: AvailabilityHistory | null | undefined, id: string, token = "") {
  const retry = !history || history.stale || history.pending
    ? ' data-history-retry="' + encodeURIComponent(id) + '" data-history-token="' + escape(token) + '"' : '';
  if (!history) return '<p class="history-unavailable"' + retry + '>Bars unavailable</p>';
  return '<div class="availability"' + retry + '><div class="history-head"><span>past 90 days</span><span class="percentage" aria-label="Availability">' +
    (history.percentage === null ? 'No observations' : history.percentage.toFixed(2) + '%') +
    '</span></div>' + (history.stale ? '<p class="history-unavailable" role="status">Availability history is stale</p>' : '') + '<ol class="history" data-monitor="' + encodeURIComponent(id) + '" aria-label="90 UTC days of availability">' +
    history.days.map((day, index) => {
      const label = ({ empty: 'No observations', up: 'Successful checks', down: 'Failed checks', degraded: 'Mixed results', maintenance: 'Maintenance' })[day.state] +
        '; ' + day.successes + ' successes, ' + day.failures + ' failures, ' + day.maintenance + ' Maintenance';
      return '<li class="history-day ' + escape(day.state) + '" data-date="' + escape(day.date) + '" data-detail="' + escape(label) +
        '" data-successes="' + day.successes + '" data-failures="' + day.failures + '" data-maintenance="' + day.maintenance + '" tabindex="' + (index === history.days.length - 1 ? 0 : -1) + '" aria-label="' + escape(day.date + ' UTC: ' + label) + '"></li>';
    }).join('') + '</ol><div class="history-detail"><span class="history-counts" role="status" aria-live="polite" aria-atomic="true"></span><details><summary>Exact time range</summary><p class="utc-range"></p><p class="local-range"></p></details></div></div>';
}

export function incidents(status: Pick<Status, "monitors" | "incidents">, operator = false) {
  if (!status.incidents.length) return '<p>No Incidents</p>';
  const byId = new Map(status.monitors.map(monitor => [monitor.id, monitor]));
  return [true, false].map(ongoing => {
    const records = status.incidents.filter(incident => (incident.closedAt === null) === ongoing);
    if (!records.length) return '';
    const label = ongoing ? 'Ongoing' : 'Resolved';
    return '<section aria-label="' + label + '"><h3>' + label + '</h3><ul class="incidents">' + records.map(incident => {
      const monitor = byId.get(incident.monitorId);
      const crossDay = new Date(incident.openedAt).toISOString().slice(0, 10) !== new Date(incident.closedAt ?? Date.now()).toISOString().slice(0, 10);
      return '<li data-key="' + encodeURIComponent(incident.monitorId) + ':' + incident.openedAt + '"><article class="incident"><div class="incident-top"><h4>' + escape(monitor?.name ?? incident.monitorName ?? incident.monitorId) + '</h4>' + (operator && !monitor ? '<span class="deleted">Deleted Monitor</span>' : '') + '<span class="incident-state" data-state="' + (ongoing ? 'down' : 'up') + '">' + (ongoing ? 'Ongoing' : 'Recovered') + '</span></div><div class="incident-facts"><span>Started ' + timestamp(incident.openedAt, crossDay) + '</span>' + (incident.closedAt === null ? '' : '<span>Recovered ' + timestamp(incident.closedAt, crossDay) + '</span>') + '<span class="incident-duration" data-start="' + incident.openedAt + '"' + (incident.closedAt === null ? '' : ' data-end="' + incident.closedAt + '"') + ' aria-label="Elapsed duration"></span></div></article></li>';
    }).join('') + '</ul></section>';
  }).join('');
}

export function destinationActions(destination: { channel: string; confirmed?: boolean }, emailConfigured: boolean) {
  return destination.channel === 'email' && emailConfigured && !destination.confirmed
    ? ['Resend confirmation', 'Edit', 'Remove']
    : ['Edit', 'Remove'];
}

export function submissionLabel(result: { status: string; reason?: string }) {
  const reasons: Record<string, string> = {
    network: 'Provider connection failed', rate_limited: 'Provider rate limit',
    provider_unavailable: 'Provider unavailable', provider_rejected: 'Provider rejected the submission',
    eligibility_unavailable: 'Eligibility check unavailable', expired: 'Job expired',
    attempts_exhausted: 'Retry limit reached',
  };
  const status = result.status === 'accepted' ? 'Submission accepted'
    : result.status === 'canceled' ? 'Submission canceled'
      : result.status === 'retrying' ? 'Submission failed · Retrying' : 'Submission failed';
  return [status, result.reason && reasons[result.reason]].filter(Boolean).join(' · ');
}

export function monitorActions(monitor: { published?: boolean }) {
  return [
    { key: 'edit', label: 'Edit', icon: 'M13 3l4 4-9 9-5 1 1-5z M11 5l4 4' },
    { key: 'publication', label: monitor.published ? 'Unpublish' : 'Publish', icon: monitor.published ? 'M2 2l16 16 M8 4a10 10 0 0 1 10 6 12 12 0 0 1-3 4 M5 5a12 12 0 0 0-3 5 10 10 0 0 0 10 6 M8 8a3 3 0 0 0 4 4' : 'M2 10s3-6 8-6 8 6 8 6-3 6-8 6-8-6-8-6z M13 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0' },
    { key: 'maintenance', label: 'Maintenance', icon: 'M12 3a5 5 0 0 0-5 6l-5 5a2 2 0 0 0 3 3l5-5a5 5 0 0 0 6-6l-3 3-3-3z' },
    { key: 'delete', label: 'Delete', icon: 'M3 5h14 M7 5V2h6v3 M5 5l1 13h8l1-13 M8 8v7 M12 8v7' },
  ];
}
