import { and, eq, isNotNull, isNull, ne, sql } from "drizzle-orm";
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
  contentHash?: string;
  cloudId?: string;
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

/** Tell listeners `userId` deleted `memory`, by its canonical ids */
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
    changedAt: writeTime(),
  };
};

/**
 * The memory `userId`'s gateway knows as `gatewayMemoryId`, tombstone
 * included: the memory it created, or one its push merged into (see
 * `memoryAlias`). A live memory under the id comes first, then one it merged
 * into, then its own tombstone: an edit that merged into another memory
 * leaves both, and the id now means the memory it merged into. Locked until
 * the transaction ends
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
    )
    .for("update");
  if (own && !own.deletedAt) return own;
  const [aliased] = await tx
    .select({ memory: memories })
    .from(memoryAlias)
    .innerJoin(
      memories,
      and(eq(memories.id, memoryAlias.memoryId), eq(memories.userId, userId)),
    )
    .where(
      and(
        eq(memoryAlias.userId, userId),
        eq(memoryAlias.gatewayMemoryId, gatewayMemoryId),
      ),
    )
    .for("update");
  return aliased?.memory ?? own;
};

/** A memory id as the server writes them */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `userId`'s memory `id`, tombstone included, locked */
const findById = async (
  tx: Tx,
  userId: string,
  id: string | undefined,
): Promise<Memory | undefined> => {
  if (!id || !UUID.test(id)) return undefined;
  const [row] = await tx
    .select()
    .from(memories)
    .where(and(eq(memories.id, id), eq(memories.userId, userId)))
    .for("update");
  return row;
};

/**
 * Whether `gatewayMemoryId` names a memory of its own that is now a
 * tombstone: an edit merged it into another memory
 */
const hasOwnTombstone = async (
  tx: Tx,
  userId: string,
  gatewayMemoryId: string,
): Promise<boolean> => {
  const [row] = await tx
    .select({ id: memories.id })
    .from(memories)
    .where(
      and(
        eq(memories.userId, userId),
        eq(memories.gatewayMemoryId, gatewayMemoryId),
        isNotNull(memories.deletedAt),
      ),
    );
  return row !== undefined;
};

/** `userId`'s live memory with `contentHash`, locked like `findByGatewayId` */
const findLiveByContent = async (
  tx: Tx,
  userId: string,
  contentHash: string,
): Promise<Memory | undefined> => {
  const [row] = await tx
    .select()
    .from(memories)
    .where(
      and(
        eq(memories.userId, userId),
        eq(memories.contentHash, contentHash),
        isNull(memories.deletedAt),
      ),
    )
    .for("update");
  return row;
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
      """
      For a delete, the SHA-256 of the content the memory had, so a delete
      under an id the server never saw still finds that memory. Ignored on
      live memories, whose hash the server computes
      """
      contentHash: String
      """
      For a delete, the id of the memory the server keeps it as, when the
      gateway knows it, so a delete still finds that memory after its content
      changed
      """
      cloudId: ID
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

    """
    Where a pushed memory went: the id of the memory the server keeps it as,
    which is another memory's when the push merged it into one with the same
    content
    """
    type PushedMemory {
      gatewayMemoryId: String!
      id: ID!
      "Whether that memory is deleted, here or by an earlier push"
      deleted: Boolean!
    }

    type PushMemoriesResult {
      pushed: Int!
      updated: Int!
      duplicates: Int!
      """
      Deletes left out because they were for content that has since merged
      into another memory, which stays (each is listed in memories, not deleted)
      """
      staleDeletes: Int!
      """
      Each pushed memory the server holds, by the id the push sent. A delete
      of a memory the server never had is left out
      """
      memories: [PushedMemory!]!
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
            let staleDeletes = 0;
            const placed: {
              gatewayMemoryId: string;
              id: string;
              deleted: boolean;
            }[] = [];
            const deleted: Deleted[] = [];
            const place = (
              gatewayMemoryId: string,
              memory?: { id: string; deletedAt?: Date | null },
              isDeleted = Boolean(memory?.deletedAt),
            ) => {
              if (memory) {
                placed.push({
                  gatewayMemoryId,
                  id: memory.id,
                  deleted: isDeleted,
                });
              }
            };

            // One transaction, so a failed item leaves none of the push
            // applied and the gateway can send it all again
            await syncWrite(db, userId, async (tx) => {
              for (const item of input) {
                const updatedAt = requireTimestamp(item.updatedAt, "updatedAt");
                const createdAt = requireTimestamp(item.createdAt, "createdAt");
                const deletedAt = item.deletedAt
                  ? requireTimestamp(item.deletedAt, "deletedAt")
                  : null;
                const contentHash = await computeContentHash(item.content);

                // The same memory by id, tombstone included, so an old copy
                // cannot slip past its delete. Else the same content, live:
                // for a delete, the content it had, which the gateway sends
                // as its hash since a delete carries no content
                const byId = await findByGatewayId(
                  tx,
                  userId,
                  item.gatewayMemoryId,
                );
                // A delete may also name the memory the gateway knows it
                // went into, which finds it after its content changed
                const byCloudId =
                  byId || !deletedAt
                    ? undefined
                    : await findById(tx, userId, item.cloudId);
                const matchHash = deletedAt ? item.contentHash : contentHash;
                const byContent =
                  byId || byCloudId || !matchHash
                    ? undefined
                    : await findLiveByContent(tx, userId, matchHash);
                const found = byCloudId ?? byContent;
                const existing = byId ?? found;
                // A copy that merges into another device's memory: that
                // device's id stays the memory's, and this one becomes an
                // alias, so this device's later deletes and edits find it
                if (!byId && found) {
                  await recordAlias(tx, found, item.gatewayMemoryId);
                }

                switch (decidePush(existing, { updatedAt, deletedAt })) {
                  case "insert": {
                    const [row] = await tx
                      .insert(memories)
                      .values({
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
                        changedAt: writeTime(),
                      })
                      .onConflictDoNothing()
                      .returning({ id: memories.id });
                    if (row) {
                      pushed++;
                      place(item.gatewayMemoryId, row, false);
                      break;
                    }
                    // Stored already under this push's content (a tombstone
                    // keeps none, so this is a live memory): merge into it
                    const winner =
                      (await findByGatewayId(
                        tx,
                        userId,
                        item.gatewayMemoryId,
                      )) ?? (await findLiveByContent(tx, userId, contentHash));
                    // The user's lock keeps every other write out, so the
                    // row the insert ran into is still here
                    if (!winner) {
                      throw new Error(
                        `Memory ${item.gatewayMemoryId} conflicts with a memory that cannot be found`,
                      );
                    }
                    await recordAlias(tx, winner, item.gatewayMemoryId);
                    place(item.gatewayMemoryId, winner);
                    duplicates++;
                    break;
                  }
                  case "delete": {
                    if (!existing) break;
                    // An edit merged this id's own memory into the target
                    // (its own row is a tombstone), and the delete carries
                    // content the target does not have: it is for the
                    // content that merged away, so the target stays. A copy
                    // merged by a push has no row of its own, and its delete
                    // always goes through, whatever it was edited to first
                    const stale =
                      existing.gatewayMemoryId !== item.gatewayMemoryId &&
                      item.contentHash != null &&
                      item.contentHash !== existing.contentHash &&
                      (await hasOwnTombstone(tx, userId, item.gatewayMemoryId));
                    if (stale) {
                      staleDeletes++;
                      place(item.gatewayMemoryId, existing);
                      break;
                    }
                    // Stamped with the server's clock, so devices with a
                    // skewed clock still agree on when it was deleted
                    const [row] = await tx
                      .update(memories)
                      .set(tombstoneFields(existing.id))
                      .where(liveRow(userId, existing.id))
                      .returning({
                        id: memories.id,
                        gatewayMemoryId: memories.gatewayMemoryId,
                      });
                    if (row) {
                      updated++;
                      deleted.push(row);
                    } else duplicates++;
                    place(item.gatewayMemoryId, existing, true);
                    break;
                  }
                  case "update": {
                    if (!existing) break;
                    // Another live memory may already hold the new content
                    const [taken] =
                      contentHash === existing.contentHash
                        ? []
                        : await tx
                            .select()
                            .from(memories)
                            .where(
                              and(
                                eq(memories.userId, userId),
                                eq(memories.contentHash, contentHash),
                                ne(memories.id, existing.id),
                                isNull(memories.deletedAt),
                              ),
                            )
                            .for("update");
                    if (taken) {
                      // The edit made it a copy of that memory: merge into
                      // it. The edited memory becomes a tombstone, and every
                      // id it was known by now means the one it merged into
                      const [gone] = await tx
                        .update(memories)
                        .set(tombstoneFields(existing.id))
                        .where(liveRow(userId, existing.id))
                        .returning({
                          id: memories.id,
                          gatewayMemoryId: memories.gatewayMemoryId,
                        });
                      if (gone) {
                        deleted.push(gone);
                        await tx
                          .update(memoryAlias)
                          .set({ memoryId: taken.id })
                          .where(
                            and(
                              eq(memoryAlias.userId, userId),
                              eq(memoryAlias.memoryId, existing.id),
                            ),
                          );
                        await recordAlias(tx, taken, existing.gatewayMemoryId);
                        await recordAlias(tx, taken, item.gatewayMemoryId);
                        updated++;
                      } else duplicates++;
                      place(item.gatewayMemoryId, taken);
                      break;
                    }
                    const [row] = await tx
                      .update(memories)
                      .set({
                        // The id stays the first device's, so a delete sent
                        // by that id still finds the memory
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
                        changedAt: writeTime(),
                      })
                      // A memory deleted meanwhile stays deleted
                      .where(liveRow(userId, existing.id))
                      .returning({ id: memories.id });
                    if (row) updated++;
                    else duplicates++;
                    place(item.gatewayMemoryId, existing);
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
                    place(item.gatewayMemoryId, existing);
                    duplicates++;
                    break;
                  }
                  case "skip": {
                    place(item.gatewayMemoryId, existing);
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

            return {
              pushed,
              updated,
              duplicates,
              staleDeletes,
              memories: placed,
            };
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
              if (existing.deletedAt) return "already" as const;
              const [row] = await tx
                .update(memories)
                .set(tombstoneFields(existing.id))
                .where(liveRow(userId, existing.id))
                .returning();
              return row ?? ("already" as const);
            });
            if (outcome === "missing") return false;
            if (outcome === "already") return true;
            emitDeleted(userId, outcome);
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
              // By any id a gateway knows it by; a tombstone is not found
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
