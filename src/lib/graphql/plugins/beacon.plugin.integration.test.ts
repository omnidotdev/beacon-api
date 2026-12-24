/**
 * Memory sync through the real schema and a real Postgres: pushes, deletes,
 * and paged pulls as a gateway sends them. Runs when `TEST_DATABASE_URL`
 * names an empty Postgres database (CI provides one), and is skipped
 * otherwise.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { type GraphQLSchema, printSchema } from "graphql";
import { Pool } from "pg";
import { makeSchema } from "postgraphile";
import { makePgService } from "postgraphile/adaptors/pg";
import { grafast as run } from "postgraphile/grafast";

import preset from "../../config/graphile.config";
import { computeContentHash } from "../../crypto/hash";
import { memories, users } from "../../db/schema";
import { events } from "../../providers";

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("memory sync against Postgres", () => {
  // Its own pool and service, since the app's read DATABASE_URL on import
  let pgPool: Pool;
  let db: ReturnType<typeof drizzle>;
  let schema: GraphQLSchema;
  let resolvedPreset: GraphileConfig.ResolvedPreset;
  let userId: string;
  let otherUserId: string;

  beforeAll(async () => {
    pgPool = new Pool({ connectionString: databaseUrl });
    db = drizzle(pgPool);
    await migrate(db, { migrationsFolder: "src/generated/drizzle" });

    ({ schema, resolvedPreset } = await makeSchema({
      ...preset,
      pgServices: [makePgService({ connectionString: databaseUrl })],
    }));

    const [user] = await db
      .insert(users)
      .values({ identityProviderId: `sync-test-${crypto.randomUUID()}` })
      .returning();
    userId = user.id;
    const [other] = await db
      .insert(users)
      .values({ identityProviderId: `sync-test-${crypto.randomUUID()}` })
      .returning();
    otherUserId = other.id;
  });

  afterAll(async () => {
    await pgPool?.end();
  });

  /** Run `source` as `asUser`, the test user unless named */
  const execute = async (
    source: string,
    variableValues: Record<string, unknown> = {},
    asUser = userId,
  ) =>
    (await run({
      schema,
      source,
      variableValues,
      resolvedPreset,
      requestContext: {},
      contextValue: {
        observer: {
          id: asUser,
          email: null,
          name: null,
          avatarUrl: null,
          identityProviderId: "sync-test",
        },
        db,
      },
    })) as { data?: Record<string, unknown>; errors?: unknown[] };

  /** Run `source` as the test user, failing on any GraphQL error */
  const gql = async (
    source: string,
    variableValues: Record<string, unknown> = {},
    asUser = userId,
  ) => {
    const result = await execute(source, variableValues, asUser);
    expect(result.errors).toBeUndefined();
    return result.data ?? {};
  };

  const PUSH = `mutation PushMemories($input: [PushMemoryInput!]!) {
    pushMemories(input: $input) { pushed updated duplicates }
  }`;
  const DELETE = `mutation Delete($id: String!) {
    deleteMemory(gatewayMemoryId: $id)
  }`;
  const UPDATE = `mutation Update($id: String!, $pinned: Boolean) {
    updateMemory(gatewayMemoryId: $id, pinned: $pinned) { gatewayMemoryId pinned }
  }`;
  const SINCE = `query MemoriesSince($since: String!, $deviceId: String!) {
    observer {
      memoriesSince(since: $since, deviceId: $deviceId) {
        memories { gatewayMemoryId content contentHash deletedAt }
        cursor
        hasMore
      }
    }
  }`;

  const memory = (id: string, content: string, updatedAt: string) => ({
    gatewayMemoryId: id,
    category: "fact",
    content,
    tags: '["t"]',
    createdAt: "2026-12-01 10:00:00",
    updatedAt,
  });

  /** `asUser`'s stored row for gateway memory `id` */
  const stored = async (id: string, asUser = userId) => {
    const { and, eq } = await import("drizzle-orm");
    const [row] = await db
      .select()
      .from(memories)
      .where(
        and(eq(memories.userId, asUser), eq(memories.gatewayMemoryId, id)),
      );
    return row;
  };

  /** Age every change past the settle window, so `memoriesSince` sends it */
  const settle = async () => {
    await pgPool.query(
      "UPDATE memories SET changed_at = changed_at - interval '1 minute'",
    );
  };

  /** The page `memoriesSince` sends from `since` */
  const pull = async (since: string) => {
    const data = (await gql(SINCE, { since, deviceId: "test-device" })) as {
      observer: {
        memoriesSince: {
          memories: { gatewayMemoryId: string; deletedAt: string | null }[];
          cursor: string;
          hasMore: boolean;
        };
      };
    };
    return data.observer.memoriesSince;
  };

  test("a zone-less gateway timestamp is stored as UTC", async () => {
    await gql(PUSH, {
      input: [memory("mem_utc", "Stored in UTC", "2026-12-02 10:00:00")],
    });
    expect((await stored("mem_utc"))?.updatedAt.toISOString()).toBe(
      "2026-12-02T10:00:00.000Z",
    );
  });

  test("a delete clears the content and an old copy cannot bring it back", async () => {
    await gql(PUSH, {
      input: [memory("mem_gone", "Very private", "2026-12-03 10:00:00")],
    });
    const { deleteMemory } = await gql(DELETE, { id: "mem_gone" });
    expect(deleteMemory).toBe(true);

    const tombstone = await stored("mem_gone");
    expect(tombstone?.deletedAt).not.toBeNull();
    expect(tombstone?.content).toBe("");
    expect(tombstone?.contentHash).not.toContain("Very private");

    // A device that missed the delete pushes its copy again
    const { pushMemories } = await gql(PUSH, {
      input: [memory("mem_gone", "Very private", "2026-12-03 10:00:00")],
    });
    expect(pushMemories).toEqual({ pushed: 0, updated: 0, duplicates: 1 });
    expect((await stored("mem_gone"))?.deletedAt).not.toBeNull();

    // The same content learned again is a new memory, not the tombstone
    const relearned = await gql(PUSH, {
      input: [memory("mem_again", "Very private", "2026-12-04 10:00:00")],
    });
    expect(relearned.pushMemories).toEqual({
      pushed: 1,
      updated: 0,
      duplicates: 0,
    });
    expect((await stored("mem_again"))?.deletedAt).toBeNull();
  });

  test("a pushed delete tombstones the memory by its id", async () => {
    await gql(PUSH, {
      input: [memory("mem_pushed_delete", "Gone soon", "2026-12-05 10:00:00")],
    });
    await gql(PUSH, {
      input: [
        {
          ...memory("mem_pushed_delete", "Gone soon", "2026-12-05 10:00:00"),
          deletedAt: "2026-12-05 11:00:00",
        },
      ],
    });
    const row = await stored("mem_pushed_delete");
    expect(row?.deletedAt).not.toBeNull();
    expect(row?.content).toBe("");
  });

  test("not even a newer edit brings a deleted memory back", async () => {
    await gql(PUSH, {
      input: [memory("mem_stays_gone", "Forgotten", "2026-12-07 10:00:00")],
    });
    await gql(DELETE, { id: "mem_stays_gone" });

    const { pushMemories } = await gql(PUSH, {
      input: [memory("mem_stays_gone", "Forgotten", "2999-01-01 00:00:00")],
    });
    expect(pushMemories).toEqual({ pushed: 0, updated: 0, duplicates: 1 });
    const row = await stored("mem_stays_gone");
    expect(row?.deletedAt).not.toBeNull();
    expect(row?.content).toBe("");
  });

  test("a delete from a second device's id deletes the memory both share", async () => {
    // Two devices learn the same thing, each under its own id
    await gql(PUSH, {
      input: [memory("mem_device_a", "Shared fact", "2026-12-08 10:00:00")],
    });
    const second = await gql(PUSH, {
      input: [memory("mem_device_b", "Shared fact", "2026-12-08 11:00:00")],
    });
    expect(second.pushMemories).toEqual({
      pushed: 0,
      updated: 1,
      duplicates: 0,
    });

    // The second device deletes it, sending no content, as gateways do
    await gql(PUSH, {
      input: [
        {
          ...memory("mem_device_b", "", "2026-12-08 12:00:00"),
          tags: "[]",
          deletedAt: "2026-12-08 12:00:00",
        },
      ],
    });
    const row = await stored("mem_device_a");
    expect(row?.deletedAt).not.toBeNull();
    expect(row?.content).toBe("");

    // Its old copy cannot bring the memory back either
    const stale = await gql(PUSH, {
      input: [memory("mem_device_b", "Shared fact", "2999-01-01 00:00:00")],
    });
    expect(stale.pushMemories).toEqual({
      pushed: 0,
      updated: 0,
      duplicates: 1,
    });
  });

  test("deleteMemory finds a memory by a second device's id", async () => {
    await gql(PUSH, {
      input: [memory("mem_device_c", "Also shared", "2026-12-09 10:00:00")],
    });
    await gql(PUSH, {
      input: [memory("mem_device_d", "Also shared", "2026-12-09 10:00:00")],
    });
    const { deleteMemory } = await gql(DELETE, { id: "mem_device_d" });
    expect(deleteMemory).toBe(true);
    expect((await stored("mem_device_c"))?.deletedAt).not.toBeNull();
  });

  test("a push that fails part way stores none of it", async () => {
    const result = await execute(PUSH, {
      input: [
        memory("mem_batch_ok", "Fine", "2026-12-10 10:00:00"),
        memory("mem_batch_bad", "Broken", "not a time"),
      ],
    });
    expect(result.errors).toBeDefined();
    expect(await stored("mem_batch_ok")).toBeUndefined();
  });

  test("a delete under an id the server never saw finds the memory by its hash", async () => {
    await gql(PUSH, {
      input: [memory("mem_known", "Only by hash", "2026-12-11 10:00:00")],
    });
    // Another device learned it too, but never pushed it, then deleted it
    const { pushMemories } = await gql(PUSH, {
      input: [
        {
          ...memory("mem_never_pushed", "", "2026-12-11 11:00:00"),
          tags: "[]",
          contentHash: await computeContentHash("Only by hash"),
          deletedAt: "2026-12-11 11:00:00",
        },
      ],
    });
    expect(pushMemories).toEqual({ pushed: 0, updated: 1, duplicates: 0 });
    const row = await stored("mem_known");
    expect(row?.deletedAt).not.toBeNull();
    expect(row?.content).toBe("");
  });

  test("a delete and an edit of the same memory at once leave it deleted", async () => {
    for (let n = 0; n < 10; n++) {
      const id = `mem_race_${n}`;
      await gql(PUSH, {
        input: [memory(id, `Racing ${n}`, "2026-12-12 10:00:00")],
      });
      await Promise.all([
        gql(PUSH, {
          input: [
            {
              ...memory(id, "", "2026-12-12 11:00:00"),
              tags: "[]",
              deletedAt: "2026-12-12 11:00:00",
            },
          ],
        }),
        gql(PUSH, {
          input: [memory(id, `Edited ${n}`, "2999-01-01 00:00:00")],
        }),
      ]);
      const row = await stored(id);
      expect(row?.deletedAt).not.toBeNull();
      expect(row?.content).toBe("");
    }
  });

  test("two users with the same ids and content never touch each other's memories", async () => {
    const both = memory(
      "mem_same_id",
      "Same everywhere",
      "2026-12-13 10:00:00",
    );
    await gql(PUSH, { input: [both] });
    await gql(PUSH, { input: [both] }, otherUserId);
    // The other user's second device merges into the other user's memory
    await gql(
      PUSH,
      {
        input: [
          memory("mem_other_alias", "Same everywhere", "2026-12-13 10:00:00"),
        ],
      },
      otherUserId,
    );

    // This user cannot find, edit or delete it by the other user's alias
    expect((await gql(DELETE, { id: "mem_other_alias" })).deleteMemory).toBe(
      false,
    );
    const edit = await execute(UPDATE, { id: "mem_other_alias", pinned: true });
    expect(edit.errors).toBeDefined();
    const pushedDelete = await gql(PUSH, {
      input: [
        {
          ...memory("mem_other_alias", "", "2026-12-13 11:00:00"),
          tags: "[]",
          deletedAt: "2026-12-13 11:00:00",
        },
      ],
    });
    expect(pushedDelete.pushMemories).toEqual({
      pushed: 0,
      updated: 0,
      duplicates: 1,
    });
    expect((await stored("mem_same_id", otherUserId))?.deletedAt).toBeNull();

    // Deleting this user's copy leaves the other user's live
    expect((await gql(DELETE, { id: "mem_same_id" })).deleteMemory).toBe(true);
    expect((await stored("mem_same_id"))?.deletedAt).not.toBeNull();
    const theirs = await stored("mem_same_id", otherUserId);
    expect(theirs?.deletedAt).toBeNull();
    expect(theirs?.content).toBe("Same everywhere");

    // The other user still finds it by the alias
    expect(
      (await gql(DELETE, { id: "mem_other_alias" }, otherUserId)).deleteMemory,
    ).toBe(true);
    expect(
      (await stored("mem_same_id", otherUserId))?.deletedAt,
    ).not.toBeNull();
  });

  test("updateMemory finds a memory by an alias and refuses a tombstone", async () => {
    await gql(PUSH, {
      input: [memory("mem_pin_a", "Pin me", "2026-12-14 10:00:00")],
    });
    await gql(PUSH, {
      input: [memory("mem_pin_b", "Pin me", "2026-12-14 10:00:00")],
    });
    const { updateMemory } = (await gql(UPDATE, {
      id: "mem_pin_b",
      pinned: true,
    })) as { updateMemory: { gatewayMemoryId: string; pinned: boolean } };
    expect(updateMemory).toEqual({
      gatewayMemoryId: "mem_pin_a",
      pinned: true,
    });

    await gql(DELETE, { id: "mem_pin_a" });
    const refused = await execute(UPDATE, { id: "mem_pin_b", pinned: false });
    expect(refused.errors).toBeDefined();
    const row = await stored("mem_pin_a");
    expect(row?.deletedAt).not.toBeNull();
    expect(row?.content).toBe("");
  });

  test("deleting a deleted memory again sends no second event", async () => {
    await gql(PUSH, {
      input: [memory("mem_once", "Deleted once", "2026-12-15 10:00:00")],
    });
    await gql(PUSH, {
      input: [memory("mem_once_alias", "Deleted once", "2026-12-15 10:00:00")],
    });
    const emit = spyOn(events, "emit");
    try {
      expect((await gql(DELETE, { id: "mem_once_alias" })).deleteMemory).toBe(
        true,
      );
      expect((await gql(DELETE, { id: "mem_once" })).deleteMemory).toBe(true);
      const deletes = emit.mock.calls.filter(
        ([event]) => event.type === "beacon.memory.deleted",
      );
      expect(deletes).toHaveLength(1);
      const canonical = await stored("mem_once");
      expect(deletes[0]?.[0].data).toEqual({
        userId,
        memoryId: canonical?.id,
        gatewayMemoryId: "mem_once",
      });
    } finally {
      emit.mockRestore();
    }
  });

  test("a push of more than 500 memories is refused whole", async () => {
    const input = Array.from({ length: 501 }, (_, n) =>
      memory(`mem_too_many_${n}`, `Too many ${n}`, "2026-12-16 10:00:00"),
    );
    const result = await execute(PUSH, { input });
    expect(JSON.stringify(result.errors)).toContain("at most 500");
    expect(await stored("mem_too_many_0")).toBeUndefined();
  });

  test("the pull cursor follows the server's clock, not the device's", async () => {
    await settle();
    let since = "1970-01-01T00:00:00Z";
    for (;;) {
      const page = await pull(since);
      since = page.cursor;
      if (!page.hasMore) break;
    }
    // A device with a clock years behind pushes after that pull
    await gql(PUSH, {
      input: [memory("mem_slow_clock", "From the past", "2020-01-01 00:00:00")],
    });
    expect((await pull(since)).memories).toHaveLength(0);

    await settle();
    const page = await pull(since);
    expect(page.memories.map((m) => m.gatewayMemoryId)).toEqual([
      "mem_slow_clock",
    ]);
  });

  test("the memory alias table stays out of the GraphQL schema", () => {
    const sdl = printSchema(schema);
    expect(sdl).not.toMatch(/memoryAlias|MemoryAlias|memory_alias/);
  });

  test("pages move past many memories changed in the same millisecond", async () => {
    const same = "2026-12-06 10:00:00";
    const input = Array.from({ length: 150 }, (_, n) =>
      memory(`mem_burst_${n}`, `Burst ${n}`, same),
    );
    await gql(PUSH, { input });
    await settle();

    const seen = new Set<string>();
    let since = "2026-12-06T10:00:00Z";
    for (let page = 0; page < 5; page++) {
      const data = (await gql(SINCE, { since, deviceId: "test-device" })) as {
        observer: {
          memoriesSince: {
            memories: { gatewayMemoryId: string }[];
            cursor: string;
            hasMore: boolean;
          };
        };
      };
      const result = data.observer.memoriesSince;
      for (const m of result.memories) seen.add(m.gatewayMemoryId);
      if (!result.hasMore) break;
      expect(result.cursor).not.toBe(since);
      since = result.cursor;
    }
    for (let n = 0; n < 150; n++) expect(seen.has(`mem_burst_${n}`)).toBe(true);
  });
});
