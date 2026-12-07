// SPDX-License-Identifier: AGPL-3.0-only
import { calendar, nextOccurrence, type Schedule } from "./calendar";
import { selectableDestination, type NotificationDestination, type NotificationSelection } from "./notification-jobs";
import * as z from "zod/v4";

export const destinationPendingConfirmation = "destination_pending_confirmation";

export const timingDefaults = {
  intervalSeconds: 60,
  timeoutSeconds: 10,
  failureThreshold: 2,
  recoveryThreshold: 2,
  silenceSeconds: 180,
  recoverySpacingSeconds: 60,
  graceSeconds: 30,
};
export const timingBounds = {
  intervalSeconds: [60, 86_400],
  timeoutSeconds: [1, 60],
  failureThreshold: [1, 100],
  recoveryThreshold: [1, 100],
  silenceSeconds: [60, 86_400],
  recoverySpacingSeconds: [60, 86_400],
  graceSeconds: [1, 86_400],
} as const;
const timingInput = Object.fromEntries(Object.entries(timingBounds).map(([key, [min, max]]) =>
  [key, z.int().min(min).max(max).optional()],
)) as Record<keyof typeof timingBounds, z.ZodOptional<z.ZodInt>>;
const monitorName = z.string().max(120).refine(name => !!name.trim());
const destinationIdsInput = z.array(z.string()).refine(ids => new Set(ids).size === ids.length).meta({ uniqueItems: true });
const monitorInput = z.strictObject({
  ...timingInput,
  name: monitorName.optional(),
  kind: z.enum(["http", "tcp", "heartbeat"]).optional(),
  url: z.string().max(2048).optional(),
  hostname: z.string().min(1).max(253).optional(),
  port: z.int().min(1).max(65535).optional(),
  published: z.boolean().optional(),
  scheduleMode: z.enum(["interval", "calendar"]).optional(),
  cron: z.string().max(256).optional(),
  timezone: z.string().max(100).optional(),
  destinationIds: destinationIdsInput.optional(),
});
export const monitorPatchInput = monitorInput.refine(fields => Object.keys(fields).length > 0).meta({ minProperties: 1 });
export const monitorCreateInput = monitorInput.required({ name: true });
const operatorMonitorPatchInput = monitorInput.extend({ destinationChanges: z.unknown().optional() })
  .refine(fields => Object.keys(fields).length > 0);

export function minimumCheckIntervalSeconds(value: string | number | undefined) {
  const [min, max] = timingBounds.intervalSeconds;
  if (value === undefined) return min;
  const seconds = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  if (typeof seconds !== "number" || !Number.isInteger(seconds) || seconds < min || seconds > max)
    throw new Error("MIN_CHECK_INTERVAL_SECONDS must be a whole number from 60 to 86400");
  return seconds;
}
export function configurationName(value: unknown) {
  return typeof value === "string" && value.length <= 120 ? value.trim() : "";
}

type Timing = typeof timingDefaults;
const timingFields = Object.keys(timingDefaults) as (keyof Timing)[];
type Target =
  | { kind: "http"; url: string; hostname?: never; port?: never }
  | { kind: "tcp"; hostname: string; port: number; url?: never }
  | { kind: "heartbeat"; url?: never; hostname?: never; port?: never };
type MonitorConfiguration = { name: string; published?: boolean } & Target & Partial<Timing> & Schedule;
type PreparedMonitorCreate = { configuration: MonitorConfiguration; destinationIds?: string[] };
type ScheduleConfiguration = Pick<MonitorConfiguration, "kind" | "scheduleMode" | "cron" | "timezone" | "graceSeconds">;

type CheckResult = { at: number; outcome: "success" | "failure" | "maintenance" };
export type MaintenanceWindow = { startedAt: number; endsAt: number };
export type Monitor = MonitorConfiguration & Timing & {
  maintenance?: MaintenanceWindow | null;
  published: boolean;
  id: string;
  state: "unknown" | "up" | "down";
  lastResult: CheckResult | null;
  failures: number;
  successes: number;
  nextDue: number;
  lastOutboundCheckAt?: number;
  lastOutboundStartedAt?: number;
  outboundCalendarFloor?: { seconds: number; compatible: boolean };
  createdAt: number;
  lastSeen: number | null;
  recoveryReceiptAt: number | null;
  heartbeatDigest?: ArrayBuffer;
  scheduleRevision?: number;
  historyRevision?: number;
  historyRetryToken?: string;
  historyChangedAt?: number;
  notificationSelections?: NotificationSelection[];
};

export function monitorSettings(monitor: Monitor) {
  const common = {
    id: monitor.id,
    name: monitor.name,
    published: monitor.published,
    scheduleMode: monitor.scheduleMode ?? "interval",
    recoveryThreshold: monitor.recoveryThreshold,
    ...(monitor.scheduleMode === "calendar"
      ? { cron: monitor.cron, timezone: monitor.timezone ?? "UTC" } : {}),
  };
  if (monitor.kind === "heartbeat") {
    return {
      ...common, kind: monitor.kind,
      ...(monitor.scheduleMode === "calendar" ? { graceSeconds: monitor.graceSeconds } : {
        intervalSeconds: monitor.intervalSeconds,
        silenceSeconds: monitor.silenceSeconds,
        recoverySpacingSeconds: monitor.recoverySpacingSeconds,
      }),
    };
  }
  const outbound = {
    ...common, intervalSeconds: monitor.intervalSeconds,
    timeoutSeconds: monitor.timeoutSeconds, failureThreshold: monitor.failureThreshold,
  };
  return monitor.kind === "tcp"
    ? { ...outbound, kind: monitor.kind, hostname: monitor.hostname, port: monitor.port }
    : { ...outbound, kind: monitor.kind, url: monitor.url };
}

export function monitorResource(monitor: Monitor) {
  return { ...monitorSettings(monitor), destinationIds: (monitor.notificationSelections ?? []).map(selection => selection.destinationId) };
}

// Internal synchronous operations owned by MonitoringContext. Only Calendar validation may yield.
type ConfigurationRuntime<State, Result> = {
  minimumCheckIntervalSeconds(): number;
  read(): State;
  commit(state: State, previousName: string, previous?: Monitor, current?: Monitor): Result;
};

export class MonitorConfigurations<State extends { pageName: string; monitors: Monitor[]; destinations?: NotificationDestination[] }, Result> {
  constructor(private runtime: ConfigurationRuntime<State, Result>) {}

  private validInterval(patch: Partial<MonitorConfiguration>, current?: MonitorConfiguration) {
    if ((patch.kind ?? current?.kind) === "heartbeat" || (patch.scheduleMode ?? current?.scheduleMode) === "calendar") return true;
    const interval = patch.intervalSeconds ?? (patch.scheduleMode === "interval" && current?.scheduleMode === "calendar" ? current.intervalSeconds : undefined);
    return interval === undefined || interval >= this.runtime.minimumCheckIntervalSeconds();
  }

  private scheduleProof(configuration: ScheduleConfiguration, fields: object, current?: Monitor) {
    if (configuration.scheduleMode !== "calendar") return null;
    if (configuration.kind !== "heartbeat") {
      if (current?.scheduleMode === "calendar" && !("scheduleMode" in fields || "cron" in fields || "timezone" in fields)) return null;
      const floor = this.runtime.minimumCheckIntervalSeconds();
      if (current?.outboundCalendarFloor?.compatible && current.outboundCalendarFloor.seconds === floor &&
          current.cron === configuration.cron && current.timezone === configuration.timezone) return null;
      return JSON.stringify([configuration.cron, configuration.timezone, floor]);
    }
    const key = JSON.stringify([configuration.cron, configuration.timezone, configuration.graceSeconds ?? timingDefaults.graceSeconds]);
    return current?.scheduleMode === "calendar" && key === JSON.stringify([current.cron, current.timezone, current.graceSeconds]) ? null : key;
  }

  private acceptsProof(configuration: ScheduleConfiguration) {
    const parsed = calendar(configuration.cron, configuration.timezone);
    return configuration.kind === "heartbeat"
      ? parsed.acceptsGraceAsync(configuration.graceSeconds ?? timingDefaults.graceSeconds, Date.now())
      : parsed.acceptsMinimumGap(this.runtime.minimumCheckIntervalSeconds(), Date.now());
  }

  async configure(value: unknown, expectedMonitorId: string | null = null) {
    if (!value || typeof value !== "object") return undefined;
    const fields = value as Record<string, unknown>;
    const renameOnly = Object.keys(fields).length === 1 && "pageName" in fields;
    const proofs = new Set<string>();
    for (;;) {
      const state = this.runtime.read();
      const monitor = state.monitors[0];
      // Calendar validation may yield. A legacy save must still target its original Monitor.
      if (!renameOnly && (monitor?.id ?? null) !== expectedMonitorId) return null;
      const previousName = state.pageName;
      const pageName = configurationName(fields.pageName);
      if (!pageName) return undefined;
      if (renameOnly) {
        state.pageName = pageName;
        return this.runtime.commit(state, previousName);
      }
      const schedule = monitor?.scheduleMode === "calendar" && fields.scheduleMode === undefined
        ? { scheduleMode: monitor.scheduleMode, cron: monitor.cron, timezone: monitor.timezone } : {};
      const grace = monitor?.kind === "heartbeat" && (fields.scheduleMode ?? monitor.scheduleMode) === "calendar" ? { graceSeconds: monitor.graceSeconds } : {};
      const parsed = parseConfiguration({ ...schedule, ...grace, ...fields }, monitor, monitor?.kind);
      if (!parsed || !validKindFields({ ...fields, scheduleMode: parsed.scheduleMode ?? "interval" }, parsed.kind) || (monitor && monitor.kind !== parsed.kind) || !this.validInterval(parsed, monitor)) return undefined;
      const proof = this.scheduleProof(parsed, fields, monitor);
      if (proof && !proofs.has(proof)) {
        if (!await this.acceptsProof(parsed)) return undefined;
        proofs.add(proof);
        continue;
      }
      const previous = monitor && { ...monitor };
      if (monitor) this.applyEdit(monitor, parsed, proof !== null);
      else state.monitors.push(this.newMonitor(parsed));
      state.pageName = pageName;
      return this.runtime.commit(state, previousName, previous, state.monitors[0]);
    }
  }

  private newMonitor(configuration: MonitorConfiguration): Monitor {
    const intervalSeconds = configuration.kind !== "heartbeat" && configuration.scheduleMode !== "calendar"
      ? this.runtime.minimumCheckIntervalSeconds() : timingDefaults.intervalSeconds;
    return { ...timingDefaults, intervalSeconds, scheduleMode: "interval", ...configuration, id: crypto.randomUUID(), published: configuration.published ?? true, state: "unknown", lastResult: null,
      ...(configuration.kind !== "heartbeat" && configuration.scheduleMode === "calendar" ? { outboundCalendarFloor: this.compatibleFloor() } : {}),
      failures: 0, successes: 0, nextDue: configuration.scheduleMode === "calendar" ? nextOccurrence(configuration, Date.now()) : 0, createdAt: Date.now(), lastSeen: null, recoveryReceiptAt: null };
  }

  async prepareCreate(value: unknown): Promise<PreparedMonitorCreate | undefined> {
    const input = monitorCreateInput.safeParse(value);
    if (!input.success) return undefined;
    const fields = input.data;
    const configuration = parseMonitorPatch(fields);
    if (!configuration || !this.validInterval(configuration)) return undefined;
    const destinationIds = fields.destinationIds;
    if ("destinationIds" in fields && destinationIds === undefined) return undefined;
    if (this.scheduleProof(configuration, configuration) && !await this.acceptsProof(configuration)) return undefined;
    return { configuration, destinationIds };
  }

  createPrepared({ configuration, destinationIds }: PreparedMonitorCreate, limit?: number,
    commit = (state: State, monitor: Monitor) => this.runtime.commit(state, state.pageName, undefined, monitor),
  ) {
    const state = this.runtime.read();
    // No await between allowance check and synchronous persistence: concurrent RPCs serialize.
    if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 0 || state.monitors.length >= limit)) return null;
    const monitor = this.newMonitor(configuration);
    if (destinationIds !== undefined) {
      const selections = replacementSelections(destinationIds, state.destinations);
      if (!Array.isArray(selections)) return selections;
      monitor.notificationSelections = selections;
    }
    state.monitors.push(monitor);
    const ack = commit(state, monitor);
    return { ack, monitor };
  }

  async edit(id: string, value: unknown) {
    // Validation yields: re-read and reparse before committing, retaining this request’s proofs.
    const proofs = new Set<string>();
    const input = operatorMonitorPatchInput.safeParse(value);
    for (;;) {
      const state = this.runtime.read();
      const monitor = state.monitors.find(monitor => monitor.id === id);
      if (!monitor) return null;
      if (!input.success) return undefined;
      const fields = input.data;
      const patch = parseMonitorPatch(fields, monitor);
      if (!patch || !this.validInterval(patch, monitor)) return undefined;
      const configuration = { ...monitor, ...patch };
      const proof = this.scheduleProof(configuration, fields, monitor);
      if (proof && !proofs.has(proof)) {
        if (!await this.acceptsProof(configuration)) return undefined;
        proofs.add(proof);
        continue;
      }
      const previous = { ...monitor };
      if ("destinationChanges" in fields) {
        const changes = fields.destinationChanges;
        if ("destinationIds" in fields || !changes || typeof changes !== "object" || Array.isArray(changes)) return undefined;
        const entries = Object.entries(changes);
        if (entries.some(([id, selected]) => typeof selected !== "boolean" ||
            (selected && !state.destinations?.some(destination => destination.id === id && selectableDestination(destination))))) return undefined;
        const selections = new Map(monitor.notificationSelections?.map(selection => [selection.destinationId, selection]));
        for (const [destinationId, selected] of entries) {
          if (!selected) selections.delete(destinationId);
          else if (!selections.has(destinationId)) selections.set(destinationId, newSelection(destinationId));
        }
        monitor.notificationSelections = [...selections.values()];
      }
      if ("destinationIds" in fields) {
        const destinationIds = fields.destinationIds;
        if (!destinationIds) return undefined;
        const selections = replacementSelections(destinationIds, state.destinations, monitor.notificationSelections);
        if (!Array.isArray(selections)) return selections;
        monitor.notificationSelections = selections;
      }
      this.applyEdit(monitor, patch, proof !== null);
      const ack = this.runtime.commit(state, state.pageName, previous, monitor);
      return { ack, monitor };
    }
  }

  private compatibleFloor() {
    return { seconds: this.runtime.minimumCheckIntervalSeconds(), compatible: true };
  }

  private applyEdit(monitor: Monitor, patch: Partial<MonitorConfiguration>, validatedSchedule: boolean) {
    const resume = validatedSchedule && monitor.outboundCalendarFloor?.compatible === false;
    if (validatedSchedule && monitor.kind !== "heartbeat") monitor.outboundCalendarFloor = this.compatibleFloor();
    const changed = resume || (["scheduleMode", "cron", "timezone", "graceSeconds"] as const).some(key => patch[key] !== undefined && patch[key] !== monitor[key]);
    if (changed) {
      Object.assign(monitor, patch);
      if (monitor.scheduleMode === "interval") { delete monitor.cron; delete monitor.timezone; delete monitor.outboundCalendarFloor; }
      monitor.recoveryReceiptAt = null;
      monitor.scheduleRevision = (monitor.scheduleRevision ?? 0) + 1;
      monitor.nextDue = monitor.scheduleMode === "calendar" ? nextOccurrence(monitor, Date.now()) : Date.now() + monitor.intervalSeconds * 1000;
      monitor.failures = 0;
      monitor.successes = 0;
      return;
    }
    // Preserve #3's last-dispatch anchor, including a running attempt.
    if (monitor.scheduleMode !== "calendar" && monitor.nextDue && patch.intervalSeconds !== undefined)
      monitor.nextDue += (patch.intervalSeconds - monitor.intervalSeconds) * 1000;
    Object.assign(monitor, patch);
  }
}

function replacementSelections(ids: string[], destinations: NotificationDestination[] = [], existing: NotificationSelection[] = []) {
  const assigned = ids.map(id => destinations.find(destination => destination.id === id));
  if (!assigned.every(destination => destination !== undefined)) return undefined;
  if (!assigned.every(selectableDestination)) return destinationPendingConfirmation;
  return assigned.map(({ id: destinationId }) =>
    existing.find(selection => selection.destinationId === destinationId) ??
    newSelection(destinationId));
}

function newSelection(destinationId: string): NotificationSelection {
  return { destinationId, generation: crypto.randomUUID() };
}

function parseConfiguration(fields: Record<string, unknown>, current?: MonitorConfiguration, defaultKind: MonitorConfiguration["kind"] = "http"): MonitorConfiguration | null {
  const { url, kind = defaultKind, hostname, port } = fields;
  const name = configurationName(fields.name);
  if (!name) return null;
  try {
    let target: Target;
    if (kind === "tcp") {
      if (typeof hostname !== "string" || !hostname || hostname.length > 253 ||
          !Number.isInteger(port) || typeof port !== "number" || port < 1 || port > 65535)
        return null;
      const host = hostname.toLowerCase();
      if (host.includes(":")) {
        if (host.startsWith("[") && !host.endsWith("]")) return null;
        const literal = host.startsWith("[") ? host.slice(1, -1) : host;
        if (!/^[0-9a-f:.]+$/.test(literal)) return null;
        const parsed = new URL(`http://[${literal}]/`);
        target = { kind, hostname: parsed.hostname.slice(1, -1), port, url: undefined };
      } else {
        if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*\.?$/.test(host))
          return null;
        target = { kind, hostname: host, port, url: undefined };
      }
    } else if (kind === "http") {
      if (typeof url !== "string" || url.length > 2048) return null;
      const parsed = new URL(url);
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password)
        return null;
      parsed.hash = "";
      target = { kind, url: parsed.href, hostname: undefined, port: undefined };
    } else if (kind === "heartbeat") {
      target = { kind };
    } else return null;
    const timing: Partial<Timing> = {};
    for (const key of timingFields) {
      if (!(key in fields)) continue;
      const input = fields[key];
      const [min, max] = timingBounds[key];
      if (typeof input !== "number" || !Number.isInteger(input) || input < min || input > max)
        return null;
      timing[key] = input;
    }
    const schedule: Schedule = {};
    if (fields.scheduleMode !== undefined) {
      if (!["interval", "calendar"].includes(fields.scheduleMode as string)) return null;
      schedule.scheduleMode = fields.scheduleMode as Schedule["scheduleMode"];
    }
    if (fields.scheduleMode === "calendar") {
      if (current?.scheduleMode === "calendar" && fields.cron === current.cron &&
          (fields.timezone === undefined ? "UTC" : fields.timezone) === current.timezone &&
          (kind !== "heartbeat" || (timing.graceSeconds ?? timingDefaults.graceSeconds) === current.graceSeconds)) {
        schedule.cron = current.cron; schedule.timezone = current.timezone;
      } else {
        const parsed = calendar(fields.cron, fields.timezone);
        parsed.next(Date.now());
        schedule.cron = parsed.cron; schedule.timezone = parsed.timezone;
      }
    } else if ("cron" in fields || "timezone" in fields) return null;
    return { name, ...target, ...timing, ...schedule };
  } catch {
    return null;
  }
}

function validKindFields(fields: Record<string, unknown>, kind: MonitorConfiguration["kind"]) {
  return (fields.scheduleMode !== "interval" || !("graceSeconds" in fields)) &&
    (kind !== "heartbeat" || fields.scheduleMode !== "calendar" || !("intervalSeconds" in fields || "silenceSeconds" in fields || "recoverySpacingSeconds" in fields)) && (kind === "http" || !("url" in fields)) &&
    (kind === "tcp" || !("hostname" in fields || "port" in fields)) &&
    (kind === "heartbeat"
      ? !("timeoutSeconds" in fields || "failureThreshold" in fields)
      : !("silenceSeconds" in fields || "recoverySpacingSeconds" in fields || "graceSeconds" in fields));
}

type MonitorPatchFields = z.infer<typeof operatorMonitorPatchInput>;
function parseMonitorPatch(fields: MonitorPatchFields): MonitorConfiguration | null;
function parseMonitorPatch(fields: MonitorPatchFields, current: MonitorConfiguration): Partial<MonitorConfiguration> | null;
function parseMonitorPatch(fields: MonitorPatchFields, current?: MonitorConfiguration): Partial<MonitorConfiguration> | null {
  const merged: Record<string, unknown> = { name: "Monitor", ...current, ...fields };
  if (fields.scheduleMode === "interval") {
    if ("cron" in fields || "timezone" in fields) return null;
    delete merged.cron; delete merged.timezone;
  }
  const configuration = parseConfiguration(merged, current);
  if (!configuration || (current && configuration.kind !== current.kind) || !validKindFields({ ...fields, scheduleMode: merged.scheduleMode ?? "interval" }, configuration.kind)) return null;
  if (!current) return { ...configuration, published: fields.published as boolean | undefined };
  const patch: Record<string, unknown> = {};
  for (const key of ["name", "published", ...timingFields]) {
    if (key in fields) patch[key] = key === "published" ? fields[key] : configuration[key as keyof MonitorConfiguration];
  }
  for (const key of ["scheduleMode", "cron", "timezone"] as const) {
    if (key in fields || (fields.scheduleMode === "calendar" && key === "timezone")) patch[key] = configuration[key];
  }
  if (["kind", "url", "hostname", "port"].some(key => key in fields)) {
    Object.assign(patch, configuration.kind === "tcp"
      ? { kind: "tcp", hostname: configuration.hostname, port: configuration.port, url: undefined }
      : configuration.kind === "http" ? { kind: "http", url: configuration.url, hostname: undefined, port: undefined }
      : { kind: "heartbeat" });
  }
  return patch as Partial<MonitorConfiguration>;
}
