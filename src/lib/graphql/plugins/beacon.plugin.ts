import { and, desc, eq, isNull, ne, sql } from "drizzle-orm";
import type { FieldArgs, Step } from "postgraphile/grafast";
import { context, lambda, object } from "postgraphile/grafast";
import { extendSchema, gql } from "postgraphile/utils";
import { computeContentHash } from "../../crypto/hash";
import { type Memory, memories, syncCursors, userPreferences } from "../../db";
import { events } from "../../providers";
import {
  decidePush,
  formatCursor,
  parseCursor,
  parseTimestamp,
} from "../../sync/memorySync";
import { syncWrite } from "../../sync/syncWrite";
import type { Observer } from "../context";

const SYNC_PAGE_SIZE = 100;

/**
 * The most memories one push may carry: what the gateway sends a request,
 * and few enough that a push's lookups fit well inside a sync write's time
 * limit (see `syncWrite`)
 */
const MAX_PUSH_SIZE = 200;

/**
 * How long a change waits before `memoriesSince` hands it out, as a margin.
 * The cursor is already safe without it: every write stamps `changedAt`
 * while it holds its user's lock (see `syncWrite`), which it keeps until it
 * commits, so a user's changes commit in the order of their stamps and no
 * change can become visible behind a cursor that already passed it
 */
const SYNC_SETTLE_SECONDS = 10;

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
 * The server's clock at the moment of a write, for `changedAt`, to the
 * millisecond the pull cursor holds, so the pull can page by the column as
 * stored and use its index
 */
const writeTime = () => sql`date_trunc('milliseconds', clock_timestamp())`;

/** A memory a write tombstoned, for its `beacon.memory.deleted` event */
interface Deleted {
  id: string;
  gatewayMemoryId: string;
}

/** Tell listeners `userId` deleted `memory` */
const emitDeleted = (userId: string, memory: Deleted) => {
  events
    .emit({
      type: "beacon.memory.deleted",
      data: {
        userId,
        memoryId: memory.id,
        gatewayMemoryId: memory.gatewayMemoryId,
      },
      subject: userId,
    })
    .catch((err) => console.warn("[beacon] Event emit failed", err));
};

/**
 * The fields a tombstone keeps: its id and times, enough for every device to
 * apply the delete, and nothing of the memory's content or derived from it
 */
const tombstoneFields = () => {
  const now = new Date();
  return {
    content: "",
    contentHash: null,
    tags: "[]",
    sourceSessionId: null,
    sourceChannel: null,
    deletedAt: now,
    updatedAt: now,
    changedAt: writeTime(),
  };
};

/**
 * `userId`'s memory with `gatewayMemoryId`, tombstone included, locked until
 * the transaction ends. A memory is only ever found by its id: nothing is
 * matched by content
 */
const findByGatewayId = async (
  tx: Tx,
  userId: string,
  gatewayMemoryId: string,
): Promise<Memory | undefined> => {
  const [row] = await tx
    .select()
    .from(memories)
    .where(
      and(
        eq(memories.userId, userId),
        eq(memories.gatewayMemoryId, gatewayMemoryId),
      ),
    )
    .for("update");
  return row;
};

/**
 * `rows` with each content once, keeping the first row that has it. Sync
 * never merges memories, so devices that learned the same fact each keep
 * their own; readers show it once
 */
const dedupeByContent = <M extends { contentHash: string | null }>(
  rows: M[],
): M[] => {
  const seen = new Set<string>();
  return rows.filter((row) => {
    if (row.contentHash === null) return true;
    if (seen.has(row.contentHash)) return false;
    seen.add(row.contentHash);
    return true;
  });
};

/** Only `userId`'s memory `id`, and only while it is live */
const liveRow = (userId: string, id: string) =>
  and(
    eq(memories.id, id),
    eq(memories.userId, userId),
    isNull(memories.deletedAt),
  );

/** Read the current observer + db from the Grafast context as one object step. */
const ctx = () =>
  object({ observer: context().get("observer"), db: context().get("db") });

/**
 * Beacon's curated, sync-oriented GraphQL surface, ported from the previous
 * hand-written graphql-yoga schema onto the Postgraphile/Grafast runtime.
 * Custom logic (per-id last-writer-wins sync, sync cursors, the observer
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
      "Live memories, each content once (devices may each keep a copy)"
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
      "SHA-256 of the content, for dedup when reading. Null on a tombstone"
      contentHash: String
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
      """
      Delete a memory the user chose to delete, and every other copy of it
      the user's devices learned, each by its own id
      """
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

            const rows = await db
              .select()
              .from(memories)
              .where(and(...conditions))
              .orderBy(desc(memories.updatedAt), memories.id);
            // Devices that learned the same fact each keep their own memory;
            // the list shows it once, as its latest copy
            const shown = dedupeByContent(rows).reverse();
            return limit && limit > 0 ? shown.slice(0, limit) : shown;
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

            // Pages run in (changedAt, id) order, by the server's clock, so a
            // page always moves the cursor, even past many memories changed
            // in the same millisecond. Writes store `changedAt` to the
            // millisecond the cursor holds
            const changedAt = memories.changedAt;
            const settled = sql`${memories.changedAt} <= now() - make_interval(secs => ${SYNC_SETTLE_SECONDS})`;
            const startAt = sql`${start.updatedAt.toISOString()}::timestamptz`;
            const after = start.id
              ? sql`(${changedAt}, ${memories.id}) > (${startAt}, ${start.id}::uuid)`
              : sql`${changedAt} >= ${startAt}`;

            const results = await db
              .select()
              .from(memories)
              .where(and(eq(memories.userId, observer.id), after, settled))
              .orderBy(changedAt, memories.id)
              .limit(SYNC_PAGE_SIZE + 1);

            const hasMore = results.length > SYNC_PAGE_SIZE;
            const page = hasMore ? results.slice(0, SYNC_PAGE_SIZE) : results;
            const last = page.at(-1);
            const cursor = last ? formatCursor(last.changedAt, last.id) : since;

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
            if (input.length > MAX_PUSH_SIZE) {
              throw new Error(
                `A push takes at most ${MAX_PUSH_SIZE} memories; send them in batches`,
              );
            }
            const userId = observer.id;
            let pushed = 0;
            let updated = 0;
            let duplicates = 0;
            const deleted: Deleted[] = [];

            // One transaction, so a failed item leaves none of the push
            // applied and the gateway can send it all again
            await syncWrite(db, userId, async (tx) => {
              for (const item of input) {
                const updatedAt = requireTimestamp(item.updatedAt, "updatedAt");
                const createdAt = requireTimestamp(item.createdAt, "createdAt");
                const deletedAt = item.deletedAt
                  ? requireTimestamp(item.deletedAt, "deletedAt")
                  : null;
                // The memory by its id, tombstone included, so an old copy
                // cannot slip past its delete. Never by content: two devices
                // that learn the same fact keep two memories
                const existing = await findByGatewayId(
                  tx,
                  userId,
                  item.gatewayMemoryId,
                );

                switch (decidePush(existing, { updatedAt, deletedAt })) {
                  case "insert": {
                    // The user's lock keeps every other write out, so no row
                    // can appear under this id before the insert
                    await tx.insert(memories).values({
                      gatewayMemoryId: item.gatewayMemoryId,
                      userId,
                      category: item.category,
                      content: item.content,
                      contentHash: await computeContentHash(item.content),
                      tags: item.tags ?? "[]",
                      pinned: item.pinned ?? false,
                      accessCount: item.accessCount ?? 0,
                      sourceSessionId: item.sourceSessionId,
                      sourceChannel: item.sourceChannel,
                      originDeviceId: item.originDeviceId,
                      createdAt,
                      updatedAt,
                      changedAt: writeTime(),
                    });
                    pushed++;
                    break;
                  }
                  case "delete": {
                    if (!existing) break;
                    // Stamped with the server's clock, so devices with a
                    // skewed clock still agree on when it was deleted
                    const [row] = await tx
                      .update(memories)
                      .set(tombstoneFields())
                      .where(liveRow(userId, existing.id))
                      .returning({
                        id: memories.id,
                        gatewayMemoryId: memories.gatewayMemoryId,
                      });
                    if (row) {
                      updated++;
                      deleted.push(row);
                    } else duplicates++;
                    break;
                  }
                  case "update": {
                    if (!existing) break;
                    const [row] = await tx
                      .update(memories)
                      .set({
                        category: item.category,
                        content: item.content,
                        contentHash: await computeContentHash(item.content),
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
                        changedAt: writeTime(),
                      })
                      // A memory deleted meanwhile stays deleted
                      .where(liveRow(userId, existing.id))
                      .returning({ id: memories.id });
                    if (row) updated++;
                    else duplicates++;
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
                        .set({ accessCount: maxAccess, changedAt: writeTime() })
                        .where(liveRow(userId, existing.id));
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

            for (const memory of deleted) emitDeleted(userId, memory);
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
            const outcome = await syncWrite(db, userId, async (tx) => {
              const existing = await findByGatewayId(
                tx,
                userId,
                gatewayMemoryId,
              );
              if (!existing) return "missing" as const;
              // Already a tombstone: its delete time stands, and its event
              // went out when it was deleted
              if (existing.deletedAt) return [];
              const gone = await tx
                .update(memories)
                .set(tombstoneFields())
                .where(liveRow(userId, existing.id))
                .returning({
                  id: memories.id,
                  gatewayMemoryId: memories.gatewayMemoryId,
                });
              // The user deleted the fact, so every copy another device
              // learned goes too, each as a delete of its own id
              const copies =
                existing.contentHash === null
                  ? []
                  : await tx
                      .update(memories)
                      .set(tombstoneFields())
                      .where(
                        and(
                          eq(memories.userId, userId),
                          eq(memories.contentHash, existing.contentHash),
                          ne(memories.id, existing.id),
                          isNull(memories.deletedAt),
                        ),
                      )
                      .returning({
                        id: memories.id,
                        gatewayMemoryId: memories.gatewayMemoryId,
                      });
              return [...gone, ...copies];
            });
            if (outcome === "missing") return false;
            for (const memory of outcome) emitDeleted(userId, memory);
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
            const result = await syncWrite(db, userId, async (tx) => {
              // A tombstone is not edited
              const existing = await findByGatewayId(
                tx,
                userId,
                gatewayMemoryId,
              );
              if (!existing || existing.deletedAt) return undefined;
              const [row] = await tx
                .update(memories)
                .set({
                  updatedAt: new Date(),
                  changedAt: writeTime(),
                  ...(pinned === undefined ? {} : { pinned }),
                })
                .where(liveRow(userId, existing.id))
                .returning();
              return row;
            });
            if (!result) throw new Error("Memory not found");

            events
              .emit({
                type: "beacon.memory.updated",
                data: {
                  userId,
                  memoryId: result.id,
                  gatewayMemoryId: result.gatewayMemoryId,
                  pinned,
                },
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
