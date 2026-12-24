import { and, eq, isNull, ne, sql } from "drizzle-orm";
import type { FieldArgs, Step } from "postgraphile/grafast";
import { context, lambda, object } from "postgraphile/grafast";
import { extendSchema, gql } from "postgraphile/utils";
import { computeContentHash } from "../../crypto/hash";
import {
  type Memory,
  memories,
  memoryAlias,
  syncCursors,
  userPreferences,
} from "../../db";
import { events } from "../../providers";
import {
  decidePush,
  formatCursor,
  parseCursor,
  parseTimestamp,
  tombstoneHash,
} from "../../sync/memorySync";
import type { Observer } from "../context";

const SYNC_PAGE_SIZE = 100;

type Db = Grafast.Context["db"];
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

interface PushMemoryInput {
  gatewayMemoryId: string;
  category: string;
  content: string;
  tags?: string;
  pinned?: boolean;
  accessCount?: number;
  sourceSessionId?: string;
  sourceChannel?: string;
  originDeviceId?: string;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
}

/** The time in `value`, or an error naming the field it came from */
const requireTimestamp = (value: string, field: string): Date => {
  const date = parseTimestamp(value);
  if (!date) throw new Error(`Invalid ${field}: expected a timestamp`);
  return date;
};

/**
 * The fields a tombstone keeps: enough for every device to apply the delete,
 * and none of the memory's content
 */
const tombstoneFields = (memoryId: string) => {
  const now = new Date();
  return {
    content: "",
    contentHash: tombstoneHash(memoryId),
    tags: "[]",
    sourceSessionId: null,
    sourceChannel: null,
    deletedAt: now,
    updatedAt: now,
  };
};

/**
 * The memory a gateway knows as `gatewayMemoryId`, tombstone included: the
 * memory it created, or one its push merged into (see `memoryAlias`)
 */
const findByGatewayId = async (
  tx: Tx,
  userId: string,
  gatewayMemoryId: string,
): Promise<Memory | undefined> => {
  const [own] = await tx
    .select()
    .from(memories)
    .where(
      and(
        eq(memories.userId, userId),
        eq(memories.gatewayMemoryId, gatewayMemoryId),
      ),
    );
  if (own) return own;
  const [aliased] = await tx
    .select({ memory: memories })
    .from(memoryAlias)
    .innerJoin(memories, eq(memories.id, memoryAlias.memoryId))
    .where(
      and(
        eq(memoryAlias.userId, userId),
        eq(memoryAlias.gatewayMemoryId, gatewayMemoryId),
      ),
    );
  return aliased?.memory;
};

/** Remember that a gateway knows `memory` as `gatewayMemoryId` */
const recordAlias = async (
  tx: Tx,
  memory: Memory,
  gatewayMemoryId: string,
): Promise<void> => {
  if (memory.gatewayMemoryId === gatewayMemoryId) return;
  await tx
    .insert(memoryAlias)
    .values({ memoryId: memory.id, userId: memory.userId, gatewayMemoryId })
    .onConflictDoNothing();
};

/** Read the current observer + db from the Grafast context as one object step. */
const ctx = () =>
  object({ observer: context().get("observer"), db: context().get("db") });

/**
 * Beacon's curated, sync-oriented GraphQL surface, ported from the previous
 * hand-written graphql-yoga schema onto the Postgraphile/Grafast runtime.
 * Custom logic (LWW merge, content-hash dedup, sync cursors, the observer
 * viewer pattern) runs inside `lambda` plan steps that call Drizzle directly.
 */
const BeaconPlugin = extendSchema({
  typeDefs: gql`
    type Observer {
      id: ID!
      email: String
      name: String
      avatarUrl: String
      preferences: UserPreferences
      memories(category: String, limit: Int): [Memory!]!
      memoriesSince(since: String!, deviceId: String!): MemorySyncPayload!
    }

    type UserPreferences {
      id: ID!
      defaultPersona: String!
      theme: String!
      voiceEnabled: Boolean!
    }

    input UpdatePreferencesInput {
      defaultPersona: String
      theme: String
      voiceEnabled: Boolean
    }

    type GatewaySession {
      sessionId: String!
      websocketUrl: String!
      expiresAt: String!
    }

    type Memory {
      id: ID!
      gatewayMemoryId: String!
      category: String!
      content: String!
      contentHash: String!
      tags: String!
      pinned: Boolean!
      accessCount: Int!
      sourceSessionId: String
      sourceChannel: String
      originDeviceId: String
      createdAt: String!
      updatedAt: String!
      deletedAt: String
    }

    type MemorySyncPayload {
      memories: [Memory!]!
      cursor: String!
      hasMore: Boolean!
    }

    input PushMemoryInput {
      gatewayMemoryId: String!
      category: String!
      content: String!
      tags: String
      pinned: Boolean
      accessCount: Int
      sourceSessionId: String
      sourceChannel: String
      originDeviceId: String
      createdAt: String!
      updatedAt: String!
      deletedAt: String
    }

    type PushMemoriesResult {
      pushed: Int!
      updated: Int!
      duplicates: Int!
    }

    extend type Query {
      """
      The currently authenticated user. Returns null if not authenticated.
      """
      observer: Observer
    }

    extend type Mutation {
      updatePreferences(input: UpdatePreferencesInput!): UserPreferences!
      createGatewaySession: GatewaySession!
      pushMemories(input: [PushMemoryInput!]!): PushMemoriesResult!
      deleteMemory(gatewayMemoryId: String!): Boolean!
      updateMemory(gatewayMemoryId: String!, pinned: Boolean): Memory!
    }
  `,
  plans: {
    Query: {
      observer: () => context().get("observer"),
    },

    Observer: {
      preferences: ($observer: Step<Observer | null>) =>
        lambda(
          object({ observer: $observer, db: context().get("db") }),
          async ({ observer, db }: { observer: Observer | null; db: Db }) => {
            if (!observer) return null;
            const [prefs] = await db
              .select()
              .from(userPreferences)
              .where(eq(userPreferences.userId, observer.id));
            return prefs ?? null;
          },
        ),

      memories: ($observer: Step<Observer | null>, fieldArgs: FieldArgs) =>
        lambda(
          object({
            observer: $observer,
            db: context().get("db"),
            category: fieldArgs.getRaw("category"),
            limit: fieldArgs.getRaw("limit"),
          }),
          async ({
            observer,
            db,
            category,
            limit,
          }: {
            observer: Observer | null;
            db: Db;
            category?: string;
            limit?: number;
          }) => {
            if (!observer) return [];
            const conditions = [
              eq(memories.userId, observer.id),
              isNull(memories.deletedAt),
            ];
            if (category) conditions.push(eq(memories.category, category));

            const query = db
              .select()
              .from(memories)
              .where(and(...conditions))
              .orderBy(memories.updatedAt);

            if (limit && limit > 0) query.limit(limit);
            return query;
          },
        ),

      memoriesSince: ($observer: Step<Observer | null>, fieldArgs: FieldArgs) =>
        lambda(
          object({
            observer: $observer,
            db: context().get("db"),
            since: fieldArgs.getRaw("since"),
            deviceId: fieldArgs.getRaw("deviceId"),
          }),
          async ({
            observer,
            db,
            since,
            deviceId,
          }: {
            observer: Observer | null;
            db: Db;
            since: string;
            deviceId: string;
          }) => {
            if (!observer) {
              return { memories: [], cursor: since, hasMore: false };
            }
            const start = parseCursor(since);
            if (!start) throw new Error("Invalid since: expected a cursor");

            // Pages run in (updatedAt, id) order, so a page always moves the
            // cursor, even past many memories changed in the same
            // millisecond. The cursor holds milliseconds, so compare at that
            // precision
            const changedAt = sql`date_trunc('milliseconds', ${memories.updatedAt})`;
            const startAt = sql`${start.updatedAt.toISOString()}::timestamptz`;
            const after = start.id
              ? sql`(${changedAt}, ${memories.id}) > (${startAt}, ${start.id}::uuid)`
              : sql`${changedAt} >= ${startAt}`;

            const results = await db
              .select()
              .from(memories)
              .where(and(eq(memories.userId, observer.id), after))
              .orderBy(changedAt, memories.id)
              .limit(SYNC_PAGE_SIZE + 1);

            const hasMore = results.length > SYNC_PAGE_SIZE;
            const page = hasMore ? results.slice(0, SYNC_PAGE_SIZE) : results;
            const last = page.at(-1);
            const cursor = last ? formatCursor(last.updatedAt, last.id) : since;

            const [existingCursor] = await db
              .select()
              .from(syncCursors)
              .where(
                and(
                  eq(syncCursors.userId, observer.id),
                  eq(syncCursors.deviceId, deviceId),
                ),
              );

            if (existingCursor) {
              await db
                .update(syncCursors)
                .set({ lastSyncedAt: new Date() })
                .where(eq(syncCursors.id, existingCursor.id));
            } else {
              await db
                .insert(syncCursors)
                .values({ userId: observer.id, deviceId });
            }

            return { memories: page, cursor, hasMore };
          },
        ),
    },

    Memory: {
      createdAt: ($mem: Step<Memory>) =>
        lambda($mem, (mem) => mem.createdAt.toISOString()),
      updatedAt: ($mem: Step<Memory>) =>
        lambda($mem, (mem) => mem.updatedAt.toISOString()),
      deletedAt: ($mem: Step<Memory>) =>
        lambda($mem, (mem) => mem.deletedAt?.toISOString() ?? null),
    },

    Mutation: {
      updatePreferences: (_$root: Step, fieldArgs: FieldArgs) =>
        lambda(
          object({
            observer: context().get("observer"),
            db: context().get("db"),
            input: fieldArgs.getRaw("input"),
          }),
          async ({
            observer,
            db,
            input,
          }: {
            observer: Observer | null;
            db: Db;
            input: {
              defaultPersona?: string;
              theme?: string;
              voiceEnabled?: boolean;
            };
          }) => {
            if (!observer) throw new Error("Unauthorized");
            const userId = observer.id;

            const [existing] = await db
              .select()
              .from(userPreferences)
              .where(eq(userPreferences.userId, userId));

            let result: typeof userPreferences.$inferSelect;
            if (existing) {
              [result] = await db
                .update(userPreferences)
                .set({ ...input, updatedAt: new Date() })
                .where(eq(userPreferences.id, existing.id))
                .returning();
            } else {
              [result] = await db
                .insert(userPreferences)
                .values({ userId, ...input })
                .returning();
            }

            events
              .emit({
                type: "beacon.preferences.updated",
                data: { userId, ...input },
                subject: userId,
              })
              .catch((err) => console.warn("[beacon] Event emit failed", err));

            return result;
          },
        ),

      createGatewaySession: (_$root: Step) =>
        lambda(ctx(), ({ observer }: { observer: Observer | null }) => {
          if (!observer) throw new Error("Unauthorized");
          const sessionId = crypto.randomUUID();
          const expiresAt = new Date(Date.now() + 60 * 60 * 1000);
          return {
            sessionId,
            websocketUrl: `wss://gateway.beacon.omni.dev/ws/chat?session=${sessionId}`,
            expiresAt: expiresAt.toISOString(),
          };
        }),

      pushMemories: (_$root: Step, fieldArgs: FieldArgs) =>
        lambda(
          object({
            observer: context().get("observer"),
            db: context().get("db"),
            input: fieldArgs.getRaw("input"),
          }),
          async ({
            observer,
            db,
            input,
          }: {
            observer: Observer | null;
            db: Db;
            input: PushMemoryInput[];
          }) => {
            if (!observer) throw new Error("Unauthorized");
            const userId = observer.id;
            let pushed = 0;
            let updated = 0;
            let duplicates = 0;

            // One transaction, so a failed item leaves none of the push
            // applied and the gateway can send it all again
            await db.transaction(async (tx) => {
              for (const item of input) {
                const updatedAt = requireTimestamp(item.updatedAt, "updatedAt");
                const createdAt = requireTimestamp(item.createdAt, "createdAt");
                const deletedAt = item.deletedAt
                  ? requireTimestamp(item.deletedAt, "deletedAt")
                  : null;
                const contentHash = await computeContentHash(item.content);

                // The same memory by id, tombstone included, so an old copy
                // cannot slip past its delete; else the same content, live
                const byId = await findByGatewayId(
                  tx,
                  userId,
                  item.gatewayMemoryId,
                );
                const [byContent] =
                  byId || deletedAt
                    ? []
                    : await tx
                        .select()
                        .from(memories)
                        .where(
                          and(
                            eq(memories.userId, userId),
                            eq(memories.contentHash, contentHash),
                            isNull(memories.deletedAt),
                          ),
                        );
                const existing = byId ?? byContent;
                // A live copy that merges into another device's memory: that
                // device's id stays the memory's, and this one becomes an alias
                if (!byId && byContent) {
                  await recordAlias(tx, byContent, item.gatewayMemoryId);
                }

                switch (decidePush(existing, { updatedAt, deletedAt })) {
                  case "insert": {
                    await tx.insert(memories).values({
                      gatewayMemoryId: item.gatewayMemoryId,
                      userId,
                      category: item.category,
                      content: item.content,
                      contentHash,
                      tags: item.tags ?? "[]",
                      pinned: item.pinned ?? false,
                      accessCount: item.accessCount ?? 0,
                      sourceSessionId: item.sourceSessionId,
                      sourceChannel: item.sourceChannel,
                      originDeviceId: item.originDeviceId,
                      createdAt,
                      updatedAt,
                    });
                    pushed++;
                    break;
                  }
                  case "delete": {
                    if (!existing) break;
                    // Stamped with the server's clock, so devices with a
                    // skewed clock still agree on when it was deleted
                    await tx
                      .update(memories)
                      .set(tombstoneFields(existing.id))
                      .where(eq(memories.id, existing.id));
                    updated++;
                    break;
                  }
                  case "update": {
                    if (!existing) break;
                    // Another live memory may already hold the new content
                    const [taken] =
                      contentHash === existing.contentHash
                        ? []
                        : await tx
                            .select({ id: memories.id })
                            .from(memories)
                            .where(
                              and(
                                eq(memories.userId, userId),
                                eq(memories.contentHash, contentHash),
                                ne(memories.id, existing.id),
                              ),
                            );
                    if (taken) {
                      duplicates++;
                      break;
                    }
                    await tx
                      .update(memories)
                      .set({
                        // The id stays the first device's, so a delete sent by
                        // that id still finds the memory
                        category: item.category,
                        content: item.content,
                        contentHash,
                        tags: item.tags ?? existing.tags,
                        pinned: item.pinned ?? existing.pinned,
                        accessCount: Math.max(
                          item.accessCount ?? 0,
                          existing.accessCount,
                        ),
                        sourceSessionId:
                          item.sourceSessionId ?? existing.sourceSessionId,
                        sourceChannel:
                          item.sourceChannel ?? existing.sourceChannel,
                        originDeviceId:
                          item.originDeviceId ?? existing.originDeviceId,
                        updatedAt,
                      })
                      .where(eq(memories.id, existing.id));
                    updated++;
                    break;
                  }
                  case "keep": {
                    const maxAccess = Math.max(
                      item.accessCount ?? 0,
                      existing?.accessCount ?? 0,
                    );
                    if (
                      existing &&
                      !existing.deletedAt &&
                      maxAccess > existing.accessCount
                    ) {
                      await tx
                        .update(memories)
                        .set({ accessCount: maxAccess })
                        .where(eq(memories.id, existing.id));
                    }
                    duplicates++;
                    break;
                  }
                  case "skip": {
                    duplicates++;
                    break;
                  }
                }
              }
            });

            events
              .emit({
                type: "beacon.memories.synced",
                data: { userId, pushed, updated, duplicates },
                subject: userId,
              })
              .catch((err) => console.warn("[beacon] Event emit failed", err));

            return { pushed, updated, duplicates };
          },
        ),

      deleteMemory: (_$root: Step, fieldArgs: FieldArgs) =>
        lambda(
          object({
            observer: context().get("observer"),
            db: context().get("db"),
            gatewayMemoryId: fieldArgs.getRaw("gatewayMemoryId"),
          }),
          async ({
            observer,
            db,
            gatewayMemoryId,
          }: {
            observer: Observer | null;
            db: Db;
            gatewayMemoryId: string;
          }) => {
            if (!observer) throw new Error("Unauthorized");
            const userId = observer.id;
            const deleted = await db.transaction(async (tx) => {
              const existing = await findByGatewayId(
                tx,
                userId,
                gatewayMemoryId,
              );
              if (!existing) return false;
              // Already a tombstone: its delete time stands
              if (existing.deletedAt) return true;
              await tx
                .update(memories)
                .set(tombstoneFields(existing.id))
                .where(eq(memories.id, existing.id));
              return true;
            });
            if (!deleted) return false;

            events
              .emit({
                type: "beacon.memory.deleted",
                data: { userId, gatewayMemoryId },
                subject: userId,
              })
              .catch((err) => console.warn("[beacon] Event emit failed", err));

            return true;
          },
        ),

      updateMemory: (_$root: Step, fieldArgs: FieldArgs) =>
        lambda(
          object({
            observer: context().get("observer"),
            db: context().get("db"),
            gatewayMemoryId: fieldArgs.getRaw("gatewayMemoryId"),
            pinned: fieldArgs.getRaw("pinned"),
          }),
          async ({
            observer,
            db,
            gatewayMemoryId,
            pinned,
          }: {
            observer: Observer | null;
            db: Db;
            gatewayMemoryId: string;
            pinned?: boolean;
          }) => {
            if (!observer) throw new Error("Unauthorized");
            const userId = observer.id;
            const [existing] = await db
              .select()
              .from(memories)
              .where(
                and(
                  eq(memories.userId, userId),
                  eq(memories.gatewayMemoryId, gatewayMemoryId),
                  isNull(memories.deletedAt),
                ),
              );
            if (!existing) throw new Error("Memory not found");

            const updates: Record<string, unknown> = { updatedAt: new Date() };
            if (pinned !== undefined) updates.pinned = pinned;

            const [result] = await db
              .update(memories)
              .set(updates)
              .where(eq(memories.id, existing.id))
              .returning();

            events
              .emit({
                type: "beacon.memory.updated",
                data: { userId, gatewayMemoryId, pinned },
                subject: userId,
              })
              .catch((err) => console.warn("[beacon] Event emit failed", err));

            return result;
          },
        ),
    },
  },
});

export default BeaconPlugin;
