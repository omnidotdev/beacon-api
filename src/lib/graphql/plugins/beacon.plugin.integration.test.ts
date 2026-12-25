/**
 * Memory sync through the real schema and a real Postgres: pushes, deletes,
 * and paged pulls as a gateway sends them. Runs when `TEST_DATABASE_URL`
 * names an empty Postgres database (CI provides one), and is skipped
 * otherwise. Each test runs as two users of its own, so tests do not depend
 * on each other or on their order.
 */

import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  spyOn,
  test,
} from "bun:test";
import { sql } from "drizzle-orm";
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
import { syncWrite } from "../../sync/syncWrite";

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
    // A sync write past its time limit ends its connection; as the app's
    // pool does, let its query fail instead of crashing
    pgPool.on("error", () => {});
    pgPool.on("connect", (client) => client.on("error", () => {}));
    db = drizzle(pgPool);
    await migrate(db, { migrationsFolder: "src/generated/drizzle" });

    ({ schema, resolvedPreset } = await makeSchema({
      ...preset,
      pgServices: [makePgService({ connectionString: databaseUrl })],
    }));
  });

  beforeEach(async () => {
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
  const PUSH_IDS = `mutation PushMemories($input: [PushMemoryInput!]!) {
    pushMemories(input: $input) { memories { gatewayMemoryId id deleted } }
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

  /** Age this test's changes past the settle window, so a pull sends them */
  const settle = async () => {
    await pgPool.query(
      "UPDATE memories SET changed_at = changed_at - interval '1 minute' WHERE user_id = ANY($1)",
      [[userId, otherUserId]],
    );
  };

  /** Where a push of `input` put each memory, by the id it was sent under */
  const pushPlaced = async (input: unknown[]) => {
    const data = (await gql(PUSH_IDS, { input })) as {
      pushMemories: {
        memories: { gatewayMemoryId: string; id: string; deleted: boolean }[];
      };
    };
    return data.pushMemories.memories;
  };

  /** The id a push of `input` put each memory under, by the id it was sent as */
  const pushIds = async (input: unknown[]) =>
    Object.fromEntries(
      (await pushPlaced(input)).map((m) => [m.gatewayMemoryId, m.id]),
    );

  /** A delete of gateway memory `id` as a gateway pushes it, with no content */
  const pushedDelete = (id: string, at: string, contentHash?: string) => ({
    ...memory(id, "", at),
    tags: "[]",
    deletedAt: at,
    ...(contentHash ? { contentHash } : {}),
  });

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

  test("a push of more than 200 memories is refused whole", async () => {
    const input = Array.from({ length: 201 }, (_, n) =>
      memory(`mem_too_many_${n}`, `Too many ${n}`, "2026-12-16 10:00:00"),
    );
    const result = await execute(PUSH, { input });
    expect(JSON.stringify(result.errors)).toContain("at most 200");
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
    let since = "1970-01-01T00:00:00Z";
    for (let page = 0; page < 10; page++) {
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
  test("a sync write held open past its time limit aborts instead of committing late", async () => {
    const write = syncWrite(
      db,
      userId,
      async (tx) => {
        await tx.insert(memories).values({
          gatewayMemoryId: "mem_too_slow",
          userId,
          category: "fact",
          content: "Late",
          contentHash: await computeContentHash("Late"),
        });
        await tx.execute(sql`SELECT pg_sleep(2)`);
      },
      500,
    );
    await expect(write).rejects.toThrow();
    expect(await stored("mem_too_slow")).toBeUndefined();
  });

  test("changes are stamped to the millisecond the pull cursor holds", async () => {
    await gql(PUSH, {
      input: [memory("mem_ms", "Millisecond", "2026-12-17 10:00:00")],
    });
    const { rows } = await pgPool.query(
      "SELECT extract(microseconds FROM changed_at)::bigint % 1000 AS sub FROM memories WHERE user_id = $1",
      [userId],
    );
    expect(rows.map((row) => Number(row.sub))).toEqual([0]);
  });

  test("pushes of the same memories in opposite orders all go through", async () => {
    const ids = ["mem_order_a", "mem_order_b", "mem_order_c"];
    await gql(PUSH, {
      input: ids.map((id) => memory(id, `Order ${id}`, "2026-12-18 10:00:00")),
    });
    const edits = (stamp: string, order: string[]) =>
      gql(PUSH, {
        input: order.map((id) => memory(id, `Edited ${id} ${stamp}`, stamp)),
      });
    await Promise.all([
      edits("2026-12-18 11:00:00", ids),
      edits("2026-12-18 12:00:00", [...ids].reverse()),
      edits("2026-12-18 11:30:00", ids),
    ]);
    for (const id of ids) {
      expect((await stored(id))?.content).toBe(
        `Edited ${id} 2026-12-18 12:00:00`,
      );
    }
  });

  test("concurrent edits of one memory keep the newest", async () => {
    for (let n = 0; n < 10; n++) {
      const id = `mem_edit_race_${n}`;
      await gql(PUSH, {
        input: [memory(id, `First ${n}`, "2026-12-19 10:00:00")],
      });
      await Promise.all([
        gql(PUSH, { input: [memory(id, `Older ${n}`, "2026-12-19 11:00:00")] }),
        gql(PUSH, { input: [memory(id, `Newer ${n}`, "2026-12-19 12:00:00")] }),
      ]);
      expect((await stored(id))?.content).toBe(`Newer ${n}`);
    }
  });

  test("a push answers with the id each memory is kept under", async () => {
    const first = await pushIds([
      memory("mem_canon_a", "Canonical", "2026-12-20 10:00:00"),
    ]);
    const canonical = (await stored("mem_canon_a"))?.id;
    expect(first).toEqual({ mem_canon_a: canonical });

    // A second device's copy merges into the first one's memory
    const second = await pushIds([
      memory("mem_canon_b", "Canonical", "2026-12-20 11:00:00"),
    ]);
    expect(second).toEqual({ mem_canon_b: canonical });

    // Its delete names the same memory; one the server never had is left out
    const deletes = await pushIds([
      pushedDelete("mem_canon_b", "2026-12-20 12:00:00"),
      pushedDelete("mem_never_seen", "2026-12-20 12:00:00"),
    ]);
    expect(deletes).toEqual({ mem_canon_b: canonical });
  });

  test("an edit to content another memory holds merges into that memory", async () => {
    await gql(PUSH, {
      input: [
        memory("mem_merge_x", "Before", "2026-12-21 10:00:00"),
        memory("mem_merge_y", "Same now", "2026-12-21 10:00:00"),
      ],
    });
    // Another device knows x under its own id
    await gql(PUSH, {
      input: [memory("mem_merge_x2", "Before", "2026-12-21 10:00:00")],
    });
    const target = await stored("mem_merge_y");
    const emit = spyOn(events, "emit");
    try {
      const placed = await pushIds([
        memory("mem_merge_x", "Same now", "2026-12-21 11:00:00"),
      ]);
      expect(placed).toEqual({ mem_merge_x: target?.id });

      // The edited memory is a tombstone, and its delete went out
      const edited = await stored("mem_merge_x");
      expect(edited?.deletedAt).not.toBeNull();
      expect(edited?.content).toBe("");
      const deletes = emit.mock.calls.filter(
        ([event]) => event.type === "beacon.memory.deleted",
      );
      expect(deletes.map(([event]) => event.data)).toEqual([
        { userId, memoryId: edited?.id, gatewayMemoryId: "mem_merge_x" },
      ]);
    } finally {
      emit.mockRestore();
    }

    // Both of its ids now mean the memory it merged into
    expect(
      await pushIds([
        memory("mem_merge_x2", "Same now", "2026-12-21 12:00:00"),
      ]),
    ).toEqual({
      mem_merge_x2: target?.id,
    });
    // A delete of x's old content, from a device that never saw the edit,
    // is for content that merged away: y stays, and the push says so
    const stale = (await gql(
      `mutation PushMemories($input: [PushMemoryInput!]!) {
        pushMemories(input: $input) {
          duplicates staleDeletes memories { gatewayMemoryId id deleted }
        }
      }`,
      {
        input: [
          pushedDelete(
            "mem_merge_x",
            "2026-12-21 13:00:00",
            await computeContentHash("Before"),
          ),
        ],
      },
    )) as { pushMemories: unknown };
    expect(stale.pushMemories).toEqual({
      duplicates: 0,
      staleDeletes: 1,
      memories: [
        { gatewayMemoryId: "mem_merge_x", id: target?.id, deleted: false },
      ],
    });
    expect((await stored("mem_merge_y"))?.deletedAt).toBeNull();

    // A delete of the content y has, by x, deletes it
    await gql(PUSH, {
      input: [
        pushedDelete(
          "mem_merge_x",
          "2026-12-21 14:00:00",
          await computeContentHash("Same now"),
        ),
      ],
    });
    expect((await stored("mem_merge_y"))?.deletedAt).not.toBeNull();
  });

  test("a delete through a chain of merges keeps a memory whose content moved on", async () => {
    await gql(PUSH, {
      input: [
        memory("mem_chain_x", "Chain x", "2026-12-23 10:00:00"),
        memory("mem_chain_y", "Chain y", "2026-12-23 10:00:00"),
        memory("mem_chain_z", "Chain z", "2026-12-23 10:00:00"),
      ],
    });
    // x is edited into y, then y into z
    await gql(PUSH, {
      input: [memory("mem_chain_x", "Chain y", "2026-12-23 11:00:00")],
    });
    await gql(PUSH, {
      input: [memory("mem_chain_y", "Chain z", "2026-12-23 12:00:00")],
    });
    const z = await stored("mem_chain_z");
    expect(
      await pushIds([memory("mem_chain_x", "Chain z", "2026-12-23 12:00:00")]),
    ).toEqual({ mem_chain_x: z?.id });

    // A device that still has x's first content deletes it
    await gql(PUSH, {
      input: [
        pushedDelete(
          "mem_chain_x",
          "2026-12-23 13:00:00",
          await computeContentHash("Chain x"),
        ),
      ],
    });
    expect((await stored("mem_chain_z"))?.deletedAt).toBeNull();
    expect((await stored("mem_chain_z"))?.content).toBe("Chain z");
  });

  test("a push of the most memories a push takes fits its time limit", async () => {
    /** Push `input`, failing past a margin well inside the time limit */
    const timed = async (input: unknown[]) => {
      const started = Date.now();
      const { pushMemories } = await gql(PUSH, { input });
      expect(Date.now() - started).toBeLessThan(2500);
      return pushMemories;
    };
    const items = (prefix: string, content: string, at: string) =>
      Array.from({ length: 200 }, (_, n) =>
        memory(`mem_${prefix}_${n}`, `${content} ${n}`, at),
      );
    expect(
      await timed(items("full_x", "Full x", "2026-12-24 10:00:00")),
    ).toEqual({ pushed: 200, updated: 0, duplicates: 0 });
    expect(
      await timed(items("full_y", "Full y", "2026-12-24 10:00:00")),
    ).toEqual({ pushed: 200, updated: 0, duplicates: 0 });
    // Each x edited into y's content: the heaviest path, a merge that
    // looks up the target, tombstones x and moves its aliases
    expect(
      await timed(items("full_x", "Full y", "2026-12-24 11:00:00")),
    ).toEqual({ pushed: 0, updated: 200, duplicates: 0 });
    // Deletes by hash under ids the server never saw: a lookup by id, then
    // by content, then an alias, for each
    const deletes = await Promise.all(
      Array.from({ length: 200 }, async (_, n) =>
        pushedDelete(
          `mem_full_other_${n}`,
          "2026-12-24 12:00:00",
          await computeContentHash(`Full y ${n}`),
        ),
      ),
    );
    expect(await timed(deletes)).toEqual({
      pushed: 0,
      updated: 200,
      duplicates: 0,
    });
  });

  test("one user's held sync write holds up only that user's writes", async () => {
    /** Hold a sync write of `asUser` for 1.5s, resolving once it holds the lock */
    const hold = async (asUser: string) => {
      let locked: () => void = () => {};
      const holding = new Promise<void>((resolve) => {
        locked = resolve;
      });
      const held = syncWrite(db, asUser, async (tx) => {
        locked();
        await tx.execute(sql`SELECT pg_sleep(1.5)`);
      });
      await holding;
      // Wrapped, so awaiting this waits for the lock, not the whole write
      return { held };
    };
    const push = (id: string, asUser: string) =>
      gql(
        PUSH,
        { input: [memory(id, `Held ${id}`, "2026-12-24 10:00:00")] },
        asUser,
      );

    // Another user's push goes straight through
    let { held } = await hold(userId);
    let started = Date.now();
    await push("mem_not_held", otherUserId);
    expect(Date.now() - started).toBeLessThan(1000);
    await held;

    // The same user's push waits for the lock
    ({ held } = await hold(userId));
    started = Date.now();
    await push("mem_held", userId);
    expect(Date.now() - started).toBeGreaterThan(1000);
    await held;
  });

  test("a delete sent in a push announces the deleted memory", async () => {
    await gql(PUSH, {
      input: [memory("mem_event", "Announced", "2026-12-22 10:00:00")],
    });
    await gql(PUSH, {
      input: [memory("mem_event_alias", "Announced", "2026-12-22 10:00:00")],
    });
    const canonical = await stored("mem_event");
    const emit = spyOn(events, "emit");
    try {
      await gql(PUSH, {
        input: [pushedDelete("mem_event_alias", "2026-12-22 11:00:00")],
      });
      // Sent again, it announces nothing new
      await gql(PUSH, {
        input: [pushedDelete("mem_event_alias", "2026-12-22 11:00:00")],
      });
      const deletes = emit.mock.calls.filter(
        ([event]) => event.type === "beacon.memory.deleted",
      );
      expect(deletes.map(([event]) => event.data)).toEqual([
        { userId, memoryId: canonical?.id, gatewayMemoryId: "mem_event" },
      ]);
    } finally {
      emit.mockRestore();
    }
  });
  test("a merged copy edited and then deleted before a push deletes the memory", async () => {
    await gql(PUSH, {
      input: [memory("mem_edit_del_m", "Merged copy", "2026-12-24 10:00:00")],
    });
    // Another device's copy merges into it
    await gql(PUSH, {
      input: [memory("mem_edit_del_a1", "Merged copy", "2026-12-24 10:00:00")],
    });
    // That device edits its copy, then deletes it, before its next push:
    // the delete carries the hash of the edit, which the server never saw
    await gql(PUSH, {
      input: [
        pushedDelete(
          "mem_edit_del_a1",
          "2026-12-24 11:00:00",
          await computeContentHash("Edited, never pushed"),
        ),
      ],
    });
    const row = await stored("mem_edit_del_m");
    expect(row?.deletedAt).not.toBeNull();
    expect(row?.content).toBe("");
  });

  test("a push answers whether each memory it names is deleted", async () => {
    await gql(PUSH, {
      input: [memory("mem_state_m", "State", "2026-12-24 10:00:00")],
    });
    const canonical = (await stored("mem_state_m"))?.id;
    expect(
      await pushPlaced([
        memory("mem_state_a1", "State", "2026-12-24 10:00:00"),
      ]),
    ).toEqual([
      { gatewayMemoryId: "mem_state_a1", id: canonical, deleted: false },
    ]);
    // Deleted elsewhere while the answer to a1's push was lost: its retry
    // learns the memory is gone
    await gql(DELETE, { id: "mem_state_m" });
    expect(
      await pushPlaced([
        memory("mem_state_a1", "State", "2026-12-24 10:00:00"),
      ]),
    ).toEqual([
      { gatewayMemoryId: "mem_state_a1", id: canonical, deleted: true },
    ]);
  });

  test("a delete finds its memory by the cloud id the gateway knows", async () => {
    await gql(PUSH, {
      input: [memory("mem_by_cloud", "Changed since", "2026-12-24 10:00:00")],
    });
    const canonical = await stored("mem_by_cloud");
    // A gateway id the server never saw, and content it does not have
    const unknown = {
      ...pushedDelete(
        "mem_cloud_only",
        "2026-12-24 11:00:00",
        await computeContentHash("Something else"),
      ),
    };
    // A cloud id that is not one of the server's is ignored
    await gql(PUSH, { input: [{ ...unknown, cloudId: "not-a-uuid" }] });
    expect((await stored("mem_by_cloud"))?.deletedAt).toBeNull();
    // Another user's memory is never found by its id
    await gql(
      PUSH,
      { input: [{ ...unknown, cloudId: canonical?.id }] },
      otherUserId,
    );
    expect((await stored("mem_by_cloud"))?.deletedAt).toBeNull();

    await gql(PUSH, { input: [{ ...unknown, cloudId: canonical?.id }] });
    expect((await stored("mem_by_cloud"))?.deletedAt).not.toBeNull();
  });
});
