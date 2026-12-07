// SPDX-License-Identifier: AGPL-3.0-only
import { customType, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import * as z from "zod/v4";

const roles = ["read", "write"] as const;
const digest = customType<{ data: ArrayBuffer }>({ dataType: () => "blob" });

export const apiKeys = sqliteTable("api_keys", {
  id: text().primaryKey(),
  name: text().notNull(),
  role: text({ enum: roles }).notNull(),
  createdAt: integer().notNull(),
  expiresAt: integer(),
  digest: digest().notNull().unique(),
});

export const apiKeyMetadata = {
  id: apiKeys.id, name: apiKeys.name, role: apiKeys.role,
  createdAt: apiKeys.createdAt, expiresAt: apiKeys.expiresAt,
};

export const apiKeyInput = z.object({
  name: z.string().trim().min(1).max(120),
  role: z.enum(roles),
  expiresAt: z.int().optional(),
});
