import { sql } from "drizzle-orm";
import {
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  unique,
  uuid,
} from "drizzle-orm/pg-core";

export const users = pgTable("users", {
  id: uuid("id").primaryKey().defaultRandom(),
  identityProviderId: text("identity_provider_id").unique().notNull(),
  email: text("email"),
  name: text("name"),
  avatarUrl: text("avatar_url"),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
});

export const userPreferences = pgTable("user_preferences", {
  id: uuid("id").primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .references(() => users.id, { onDelete: "cascade" })
    .notNull()
    .unique(),
  defaultPersona: text("default_persona").default("orin"),
  theme: text("theme").default("system"),
  voiceEnabled: boolean("voice_enabled").default(true),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow(),
});

export const memories = pgTable(
  "memories",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    // Gateway-assigned memory ID (mem_<uuid>). With the user, the memory's
    // identity in sync: memories are never matched or merged by content, so
    // two devices that learn the same fact keep two memories
    gatewayMemoryId: text("gateway_memory_id").notNull(),
    userId: uuid("user_id")
      .references(() => users.id, { onDelete: "cascade" })
      .notNull(),
    category: text("category").notNull(),
    content: text("content").notNull(),
    // SHA-256 of content, for read-time dedup. Null on a tombstone, which
    // keeps nothing derived from the memory's content
    contentHash: text("content_hash"),
    tags: text("tags").notNull().default("[]"),
    pinned: boolean("pinned").notNull().default(false),
    accessCount: integer("access_count").notNull().default(0),
    sourceSessionId: text("source_session_id"),
    sourceChannel: text("source_channel"),
    // Which device created this memory
    originDeviceId: text("origin_device_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    // Soft delete tombstone
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
    // When the server last wrote this row, by its own clock. `memoriesSince`
    // pages by it, so a device with a skewed clock cannot hide its changes
    // behind another device's cursor. `updatedAt` stays the device's time
    // and decides which edit wins. Stored to the millisecond, the precision
    // of the pull cursor
    changedAt: timestamp("changed_at", { withTimezone: true })
      .default(sql`date_trunc('milliseconds', clock_timestamp())`)
      .notNull(),
  },
  (table) => [
    unique("memories_user_gateway_memory_id").on(
      table.userId,
      table.gatewayMemoryId,
    ),
    index("memories_user_changed_at").on(
      table.userId,
      table.changedAt,
      table.id,
    ),
    // Deleting a memory finds the user's other copies of it by content
    index("memories_user_content_hash").on(table.userId, table.contentHash),
  ],
);

/**
 * Gatekeeper accounts that were deleted, by the SHA-256 of their id and
 * nothing else, so a sign-in token still valid after the deletion cannot
 * bring the account back
 */
export const deletedIdentity = pgTable("deleted_identity", {
  identityHash: text("identity_hash").primaryKey(),
  deletedAt: timestamp("deleted_at", { withTimezone: true })
    .defaultNow()
    .notNull(),
});

export const syncCursors = pgTable(
  "sync_cursors",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    userId: uuid("user_id")
      .references(() => users.id, { onDelete: "cascade" })
      .notNull(),
    deviceId: text("device_id").notNull(),
    lastSyncedAt: timestamp("last_synced_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
  },
  (table) => [
    unique("sync_cursors_user_device").on(table.userId, table.deviceId),
  ],
);

export type User = typeof users.$inferSelect;
export type NewUser = typeof users.$inferInsert;
export type UserPreference = typeof userPreferences.$inferSelect;
export type Memory = typeof memories.$inferSelect;
export type NewMemory = typeof memories.$inferInsert;
export type SyncCursor = typeof syncCursors.$inferSelect;
