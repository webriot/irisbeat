// SPDX-License-Identifier: AGPL-3.0-only
import { z } from "zod";
import { destinationNameInput } from "./destination-name";

const webhookUrl = z.string().regex(/^\S+$/);
const destinationWebhookInput = webhookUrl.max(2048).meta({ format: "uri" });
const destinationAddressInput = z.string().max(254);
const webhookInput = z.looseObject({ channel: z.literal("webhook").optional(), name: destinationNameInput.optional(), url: destinationWebhookInput });
const emailInput = z.looseObject({ channel: z.literal("email"), name: destinationNameInput.optional(), address: destinationAddressInput });
export const destinationCreateInput = z.union([webhookInput, emailInput]);
export const destinationPatchInput = z.union([
  z.looseObject({ name: destinationNameInput, channel: z.never().optional(), url: z.never().optional(), address: z.never().optional() }),
  webhookInput.extend({ url: webhookUrl.meta({ format: "uri" }) }), emailInput,
]);

const destinationFields = { id: z.string(), name: z.string() };
export const destinationResponseSchema = z.discriminatedUnion("channel", [
  z.strictObject({ ...destinationFields, channel: z.literal("webhook"), url: z.string() }),
  z.strictObject({ ...destinationFields, channel: z.literal("email"), address: z.string(), confirmed: z.boolean() }),
]).meta({ id: "NotificationDestination" });
export const destinationsResponseSchema = z.strictObject({ destinations: z.array(destinationResponseSchema) });

const monitorFields = {
  id: z.string(), name: z.string(), published: z.boolean(), recoveryThreshold: z.int(), destinationIds: z.array(z.string()),
};
const interval = { scheduleMode: z.literal("interval") };
const calendar = { scheduleMode: z.literal("calendar"), cron: z.string(), timezone: z.string() };
const outbound = { intervalSeconds: z.int(), timeoutSeconds: z.int(), failureThreshold: z.int() };
const http = { ...monitorFields, ...outbound, kind: z.literal("http"), url: z.string() };
const tcp = { ...monitorFields, ...outbound, kind: z.literal("tcp"), hostname: z.string(), port: z.int() };
const heartbeat = { ...monitorFields, kind: z.literal("heartbeat") };
export const monitorResponseSchema = z.union([
  z.strictObject({ ...http, ...interval }),
  z.strictObject({ ...http, ...calendar }),
  z.strictObject({ ...tcp, ...interval }),
  z.strictObject({ ...tcp, ...calendar }),
  z.strictObject({ ...heartbeat, ...calendar, graceSeconds: z.int() }),
  z.strictObject({ ...heartbeat, ...interval, intervalSeconds: z.int(), silenceSeconds: z.int(), recoverySpacingSeconds: z.int() }),
]).meta({ id: "MonitorConfiguration" });

const availabilityHistory = z.strictObject({
  days: z.array(z.strictObject({
    date: z.iso.date(), state: z.enum(["up", "down", "degraded", "maintenance", "empty"]),
    successes: z.int(), failures: z.int(), maintenance: z.int(),
  })),
  percentage: z.number().min(0).max(100).nullable(),
  stale: z.literal(true).optional(),
  pending: z.literal(true).optional(),
});
const statusMonitor = z.strictObject({
  id: z.string(), name: z.string(), kind: z.enum(["http", "tcp", "heartbeat"]),
  state: z.enum(["unknown", "up", "down", "paused", "maintenance"]),
  lastSeen: z.int().nullable().optional(),
  lastResult: z.strictObject({ at: z.int(), outcome: z.enum(["success", "failure", "maintenance"]) }).nullable(),
  maintenance: z.strictObject({ startedAt: z.int(), endsAt: z.int() }).nullable(),
  history: availabilityHistory.nullable(),
});
export const statusResponseSchema = z.strictObject({
  pageName: z.string(), paused: z.boolean(), monitors: z.array(statusMonitor), monitor: statusMonitor.nullable(),
  incidents: z.array(z.strictObject({
    id: z.string(), monitorId: z.string(), monitorName: z.string().nullable(), openedAt: z.int(), closedAt: z.int().nullable(),
  })),
});
