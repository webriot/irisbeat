// SPDX-License-Identifier: AGPL-3.0-only
import { Hono } from "hono";
import { describeRoute, generateSpecs, resolver } from "hono-openapi";
import { z } from "zod";
import { v1Routes } from "../src/api-v1-routes";
import { destinationCreateInput, destinationPatchInput, destinationResponseSchema, destinationsResponseSchema, monitorResponseSchema, statusResponseSchema } from "../src/api-v1";
import { monitorCreateInput, monitorPatchInput } from "../src/monitor-configuration";

const apiDocumentation = {
  openapi: "3.1.0",
  info: {
    title: "Irisbeat automation API",
    version: "1",
    description: "Monitor status and configuration, and notification destinations.",
  },
  components: { securitySchemes: { bearer: { type: "http" as const, scheme: "bearer" } } },
};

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

function apiOperation(summary: string, options: {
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

const operations = {
  readStatus: apiOperation("Read Monitor status", { success: statusResponseSchema }),
  readMonitor: apiOperation("Read a Monitor", { write: true, id: true, success: monitorResponseSchema }),
  createMonitor: apiOperation("Create a Monitor", {
    write: true, body: monitorCreateInput, success: monitorResponseSchema, status: 201, errors: [409],
  }),
  updateMonitor: apiOperation("Update a Monitor", { write: true, id: true, body: monitorPatchInput, success: monitorResponseSchema }),
  deleteMonitor: apiOperation("Delete a Monitor", { write: true, id: true, status: 204 }),
  listDestinations: apiOperation("List notification destinations", { write: true, success: destinationsResponseSchema }),
  createDestination: apiOperation("Create a notification destination", {
    write: true, body: destinationCreateInput, success: destinationResponseSchema, status: 201, errors: [409, 429, 503],
  }),
  readDestination: apiOperation("Read a notification destination", { write: true, id: true, success: destinationResponseSchema }),
  updateDestination: apiOperation("Update a notification destination", {
    write: true, id: true, body: destinationPatchInput, success: destinationResponseSchema, errors: [409, 429, 503],
  }),
  deleteDestination: apiOperation("Delete a notification destination", { write: true, id: true, status: 204 }),
} satisfies Record<keyof typeof v1Routes, ReturnType<typeof apiOperation>>;

export function generateSpec() {
  const app = new Hono();
  for (const key of Object.keys(v1Routes) as (keyof typeof v1Routes)[]) {
    const [method, path] = v1Routes[key];
    app.on(method, path, operations[key]);
  }
  return generateSpecs(app, { documentation: apiDocumentation });
}
