// SPDX-License-Identifier: AGPL-3.0-only
import { describeRoute, resolver } from "hono-openapi";
import { z } from "zod";

export const apiSpecPath = "/api/v1/openapi.json";
export const apiDocumentation = {
  openapi: "3.1.0",
  info: {
    title: "Irisbeat automation API",
    version: "1",
    description: "Monitor status and configuration, and notification destinations.",
  },
  components: { securitySchemes: { bearer: { type: "http" as const, scheme: "bearer" } } },
};

export const destinationNameInput = z.string().refine(value => {
  const name = value.trim();
  return name.length > 0 && name.length <= 120 && !/[\r\n]/.test(name);
}).describe("Trimmed to a single line of 1 to 120 characters.");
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

function json(schema: z.ZodType) {
  return { "application/json": { schema: resolver(schema) } };
}
const error = json(z.strictObject({ error: z.string(), code: z.string().optional() }).meta({ id: "Error" }));
const failures = {
  400: { description: "Invalid request", content: error },
  401: {
    description: "Missing or invalid credentials", content: error,
    headers: { "WWW-Authenticate": { schema: { type: "string", const: "Bearer" } } },
  },
  403: { description: "Write credentials required", content: error },
  404: { description: "Resource or hosted installation unavailable", content: { ...error, "text/plain": { schema: { type: "string" } } } },
  409: { description: "Conflict with existing configuration or Create receipt", content: error },
  413: { description: "Request body too large" },
  415: { description: "Use application/json", content: error },
  429: { description: "Confirmation cooldown", content: error },
  503: { description: "Email sending is unavailable", content: error },
} as const;

export function apiOperation(summary: string, options: {
  write?: true; id?: true; body?: z.ZodType; success?: z.ZodType; status?: 200 | 201 | 204;
  errors?: (keyof typeof failures)[];
}) {
  const { write, id, body, success, status = 200, errors = [] } = options;
  return describeRoute({
    summary,
    description: write ? "Requires a Write API key or the installation secret." : "Requires a Read or Write API key or the installation secret.",
    security: [{ bearer: [] }],
    parameters: [
      ...(id ? [{ in: "path" as const, name: "id", required: true, schema: { type: "string" as const } }] : []),
      ...(status === 201 ? [{
        in: "header" as const, name: "Idempotency-Key",
        schema: { type: "string" as const, minLength: 1, maxLength: 128, pattern: "^[!-+\\x2D-~]+$" },
      }] : []),
    ],
    ...(body && { requestBody: { required: true, content: json(body) } }),
    responses: {
      ...Object.fromEntries([401, 404, ...(write ? [403] : []), ...(body ? [400, 413, 415] : []), ...errors]
        .map(code => [code, failures[code as keyof typeof failures]])),
      [status]: {
        description: status === 204 ? "Deleted" : status === 201 ? "Created" : "Success",
        ...(success && { content: json(success) }),
        ...(status === 201 && { headers: { Location: { schema: { type: "string", format: "uri-reference" } } } }),
      },
    },
  });
}
