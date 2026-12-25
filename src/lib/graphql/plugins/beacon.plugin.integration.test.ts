/**
 * Memory sync through the real schema and a real Postgres: pushes, deletes,
 * and paged pulls as a gateway sends them. Runs when `TEST_DATABASE_URL`
 * names an empty Postgres database (CI provides one), and is skipped
 * otherwise. Each test runs as two users of its own, so tests do not depend
 * on each other or on their order. A memory is its (user, gateway id): sync
 * never matches or merges memories by content.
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
  const LIST = `query List($limit: Int) {
    observer { memories(limit: $limit) { gatewayMemoryId content } }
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

  /** A delete of gateway memory `id` as a gateway pushes it, with no content */
  const pushedDelete = (id: string, at: string) => ({
    ...memory(id, "", at),
    tags: "[]",
    deletedAt: at,
  });

  /** The `beacon.memory.deleted` events `work` sends, by their data */
  const deleteEvents = async (work: () => Promise<unknown>) => {
    const emit = spyOn(events, "emit");
    try {
      await work();
      return emit.mock.calls
        .filter(([event]) => event.type === "beacon.memory.deleted")
        .map(([event]) => event.data);
    } finally {
      emit.mockRestore();
    }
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

  test("a delete keeps nothing of the memory and an old copy cannot bring it back", async () => {
    await gql(PUSH, {
      input: [
        {
          ...memory("mem_gone", "Very private", "2026-12-03 10:00:00"),
          category: "preference",
          pinned: true,
          accessCount: 5,
          sourceSessionId: "session-1",
          sourceChannel: "web",
          originDeviceId: "device-1",
        },
      ],
    });
    const live = await stored("mem_gone");
    await gql(PUSH, {
      input: [pushedDelete("mem_gone", "2026-12-03 11:00:00")],
    });

    // Only its ids and times are left, nothing from its content
    const tombstone = await stored("mem_gone");
    expect(tombstone).toEqual({
      id: live?.id ?? "",
      gatewayMemoryId: "mem_gone",
      userId,
      category: "general",
      content: "",
      contentHash: null,
      tags: "[]",
      pinned: false,
      accessCount: 0,
      sourceSessionId: null,
      sourceChannel: null,
      originDeviceId: null,
      createdAt: live?.createdAt ?? new Date(0),
      updatedAt: expect.any(Date),
      deletedAt: expect.any(Date),
      changedAt: expect.any(Date),
    });

    // A device that missed the delete pushes its copy again, even newer
    const { pushMemories } = await gql(PUSH, {
      input: [memory("mem_gone", "Very private", "2999-01-01 00:00:00")],
    });
    expect(pushMemories).toEqual({ pushed: 0, updated: 0, duplicates: 1 });
    expect((await stored("mem_gone"))?.content).toBe("");

    // The same content learned again is a new memory under a new id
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

  test("two devices that learn the same fact keep a memory each", async () => {
    const { pushMemories } = await gql(PUSH, {
      input: [
        memory("mem_device_a", "Shared fact", "2026-12-08 10:00:00"),
        memory("mem_device_b", "Shared fact", "2026-12-08 11:00:00"),
      ],
    });
    expect(pushMemories).toEqual({ pushed: 2, updated: 0, duplicates: 0 });
    expect((await stored("mem_device_a"))?.content).toBe("Shared fact");
    expect((await stored("mem_device_b"))?.content).toBe("Shared fact");
  });

  test("a pushed delete, such as from clearing a chat, deletes only its own id", async () => {
    await gql(PUSH, {
      input: [
        memory("mem_chat_a", "Learned twice", "2026-12-08 10:00:00"),
        memory("mem_chat_b", "Learned twice", "2026-12-08 10:00:00"),
      ],
    });
    const sent = await deleteEvents(() =>
      gql(PUSH, { input: [pushedDelete("mem_chat_a", "2026-12-08 12:00:00")] }),
    );
    expect((await stored("mem_chat_a"))?.deletedAt).not.toBeNull();
    const other = await stored("mem_chat_b");
    expect(other?.deletedAt).toBeNull();
    expect(other?.content).toBe("Learned twice");
    expect(sent).toEqual([
      {
        userId,
        memoryId: (await stored("mem_chat_a"))?.id,
        gatewayMemoryId: "mem_chat_a",
      },
    ]);
  });

  test("deleting a memory deletes every copy of it, each by its own id", async () => {
    await gql(PUSH, {
      input: [
        memory("mem_copy_a", "Delete me everywhere", "2026-12-09 10:00:00"),
        memory("mem_copy_b", "Delete me everywhere", "2026-12-09 10:00:00"),
        memory("mem_copy_c", "Something else", "2026-12-09 10:00:00"),
      ],
    });
    await gql(
      PUSH,
      {
        input: [
          memory("mem_copy_a", "Delete me everywhere", "2026-12-09 10:00:00"),
        ],
      },
      otherUserId,
    );
    const sent = await deleteEvents(async () => {
      expect((await gql(DELETE, { id: "mem_copy_b" })).deleteMemory).toBe(true);
    });
    for (const id of ["mem_copy_a", "mem_copy_b"]) {
      const row = await stored(id);
      expect(row?.deletedAt).not.toBeNull();
      expect(row?.content).toBe("");
    }
    expect((await stored("mem_copy_c"))?.deletedAt).toBeNull();
    // Another user's copy is theirs
    expect((await stored("mem_copy_a", otherUserId))?.deletedAt).toBeNull();
    expect(
      sent
        .map((data) => (data as { gatewayMemoryId: string }).gatewayMemoryId)
        .sort(),
    ).toEqual(["mem_copy_a", "mem_copy_b"]);

    // Each copy's delete reaches the devices by its own id
    await settle();
    const page = await pull("1970-01-01T00:00:00Z");
    expect(
      page.memories
        .filter((m) => m.deletedAt)
        .map((m) => m.gatewayMemoryId)
        .sort(),
    ).toEqual(["mem_copy_a", "mem_copy_b"]);
  });

  test("the memory list shows each content once", async () => {
    await gql(PUSH, {
      input: [
        memory("mem_list_a", "Listed once", "2026-12-10 10:00:00"),
        memory("mem_list_b", "Listed once", "2026-12-10 11:00:00"),
        memory("mem_list_c", "Listed too", "2026-12-10 12:00:00"),
      ],
    });
    const data = (await gql(LIST)) as {
      observer: { memories: { gatewayMemoryId: string; content: string }[] };
    };
    expect(data.observer.memories).toEqual([
      { gatewayMemoryId: "mem_list_b", content: "Listed once" },
      { gatewayMemoryId: "mem_list_c", content: "Listed too" },
    ]);
    const limited = (await gql(LIST, { limit: 1 })) as typeof data;
    expect(limited.observer.memories).toHaveLength(1);
  });

  test("a delete of a memory the server never had stores nothing", async () => {
    const { pushMemories } = await gql(PUSH, {
      input: [pushedDelete("mem_never_seen", "2026-12-11 10:00:00")],
    });
    expect(pushMemories).toEqual({ pushed: 0, updated: 0, duplicates: 1 });
    expect(await stored("mem_never_seen")).toBeUndefined();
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

  test("a delete and an edit of the same memory at once leave it deleted", async () => {
    for (let n = 0; n < 10; n++) {
      const id = `mem_race_${n}`;
      await gql(PUSH, {
        input: [memory(id, `Racing ${n}`, "2026-12-12 10:00:00")],
      });
      await Promise.all([
        gql(PUSH, { input: [pushedDelete(id, "2026-12-12 11:00:00")] }),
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

    expect((await gql(DELETE, { id: "mem_same_id" })).deleteMemory).toBe(true);
    expect((await stored("mem_same_id"))?.deletedAt).not.toBeNull();
    const theirs = await stored("mem_same_id", otherUserId);
    expect(theirs?.deletedAt).toBeNull();
    expect(theirs?.content).toBe("Same everywhere");

    // Nor can a push, an edit or a delete reach one only the other user has
    await gql(
      PUSH,
      { input: [memory("mem_theirs", "Theirs", "2026-12-13 10:00:00")] },
      otherUserId,
    );
    expect((await gql(DELETE, { id: "mem_theirs" })).deleteMemory).toBe(false);
    expect(
      (await execute(UPDATE, { id: "mem_theirs", pinned: true })).errors,
    ).toBeDefined();
    await gql(PUSH, {
      input: [pushedDelete("mem_theirs", "2026-12-13 11:00:00")],
    });
    expect((await stored("mem_theirs", otherUserId))?.deletedAt).toBeNull();
    expect((await stored("mem_theirs", otherUserId))?.pinned).toBe(false);
  });

  test("updateMemory edits only its own id and refuses a tombstone", async () => {
    await gql(PUSH, {
      input: [
        memory("mem_pin_a", "Pin me", "2026-12-14 10:00:00"),
        memory("mem_pin_b", "Pin me", "2026-12-14 10:00:00"),
      ],
    });
    const { updateMemory } = (await gql(UPDATE, {
      id: "mem_pin_b",
      pinned: true,
    })) as { updateMemory: { gatewayMemoryId: string; pinned: boolean } };
    expect(updateMemory).toEqual({
      gatewayMemoryId: "mem_pin_b",
      pinned: true,
    });
    expect((await stored("mem_pin_a"))?.pinned).toBe(false);

    await gql(DELETE, { id: "mem_pin_b" });
    const refused = await execute(UPDATE, { id: "mem_pin_b", pinned: false });
    expect(refused.errors).toBeDefined();
  });

  test("deleting a deleted memory again sends no second event", async () => {
    await gql(PUSH, {
      input: [memory("mem_once", "Deleted once", "2026-12-15 10:00:00")],
    });
    const sent = await deleteEvents(async () => {
      expect((await gql(DELETE, { id: "mem_once" })).deleteMemory).toBe(true);
      expect((await gql(DELETE, { id: "mem_once" })).deleteMemory).toBe(true);
      await gql(PUSH, {
        input: [pushedDelete("mem_once", "2026-12-15 11:00:00")],
      });
    });
    expect(sent).toEqual([
      {
        userId,
        memoryId: (await stored("mem_once"))?.id,
        gatewayMemoryId: "mem_once",
      },
    ]);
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

  test("the sync contract matches nothing by content", () => {
    const sdl = printSchema(schema);
    expect(sdl).not.toMatch(/memoryAlias|MemoryAlias|memory_alias/);
    expect(sdl).not.toMatch(/cloudId|staleDeletes/);
    const input = sdl.slice(sdl.indexOf("input PushMemoryInput"));
    expect(input.slice(0, input.indexOf("}"))).not.toContain("contentHash");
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

  test("a push of the most memories a push takes fits its time limit", async () => {
    /** Push `input`, failing past a margin well inside the time limit */
    const timed = async (input: unknown[]) => {
      const started = Date.now();
      const { pushMemories } = await gql(PUSH, { input });
      expect(Date.now() - started).toBeLessThan(2500);
      return pushMemories;
    };
    const items = (content: string, at: string) =>
      Array.from({ length: 200 }, (_, n) =>
        memory(`mem_full_${n}`, `${content} ${n}`, at),
      );
    expect(await timed(items("Full", "2026-12-24 10:00:00"))).toEqual({
      pushed: 200,
      updated: 0,
      duplicates: 0,
    });
    expect(await timed(items("Edited", "2026-12-24 11:00:00"))).toEqual({
      pushed: 0,
      updated: 200,
      duplicates: 0,
    });
    const deletes = Array.from({ length: 200 }, (_, n) =>
      pushedDelete(`mem_full_${n}`, "2026-12-24 12:00:00"),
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
});
