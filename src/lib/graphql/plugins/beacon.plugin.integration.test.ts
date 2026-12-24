/**
 * Memory sync through the real schema and a real Postgres: pushes, deletes,
 * and paged pulls as a gateway sends them. Runs when `TEST_DATABASE_URL`
 * names an empty Postgres database (CI provides one), and is skipped
 * otherwise.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import type { GraphQLSchema } from "graphql";
import { Pool } from "pg";
import { makeSchema } from "postgraphile";
import { makePgService } from "postgraphile/adaptors/pg";
import { grafast as run } from "postgraphile/grafast";

import preset from "../../config/graphile.config";
import { memories, users } from "../../db/schema";

const databaseUrl = process.env.TEST_DATABASE_URL;

describe.skipIf(!databaseUrl)("memory sync against Postgres", () => {
  // Its own pool and service, since the app's read DATABASE_URL on import
  let pgPool: Pool;
  let db: ReturnType<typeof drizzle>;
  let schema: GraphQLSchema;
  let resolvedPreset: GraphileConfig.ResolvedPreset;
  let userId: string;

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
  });

  afterAll(async () => {
    await pgPool?.end();
  });

  /** Run `source` as the test user */
  const execute = async (
    source: string,
    variableValues: Record<string, unknown> = {},
  ) =>
    (await run({
      schema,
      source,
      variableValues,
      resolvedPreset,
      requestContext: {},
      contextValue: {
        observer: {
          id: userId,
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
  ) => {
    const result = await execute(source, variableValues);
    expect(result.errors).toBeUndefined();
    return result.data ?? {};
  };

  const PUSH = `mutation PushMemories($input: [PushMemoryInput!]!) {
    pushMemories(input: $input) { pushed updated duplicates }
  }`;
  const DELETE = `mutation Delete($id: String!) {
    deleteMemory(gatewayMemoryId: $id)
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

  /** The stored row for gateway memory `id` */
  const stored = async (id: string) => {
    const { and, eq } = await import("drizzle-orm");
    const [row] = await db
      .select()
      .from(memories)
      .where(
        and(eq(memories.userId, userId), eq(memories.gatewayMemoryId, id)),
      );
    return row;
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

  test("pages move past many memories changed in the same millisecond", async () => {
    const same = "2026-12-06 10:00:00";
    const input = Array.from({ length: 150 }, (_, n) =>
      memory(`mem_burst_${n}`, `Burst ${n}`, same),
    );
    await gql(PUSH, { input });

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
