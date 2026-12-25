/**
 * Account deletion against a real Postgres: a signed `user.deleted` from
 * Gatekeeper, delivered by Vortex, deletes everything the API keeps for the
 * account. Runs when `TEST_DATABASE_URL` names an empty Postgres database
 * (CI provides one), and is skipped otherwise
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";

import * as schema from "../db/schema";
import { memories, syncCursors, userPreferences, users } from "../db/schema";
import { createIdpWebhook } from "./idpWebhook";

const databaseUrl = process.env.TEST_DATABASE_URL;
const SECRET = "test-idp-secret";

describe.skipIf(!databaseUrl)("account deletion webhook", () => {
  let pgPool: Pool;
  let db: ReturnType<typeof drizzle<typeof schema>>;

  beforeAll(async () => {
    pgPool = new Pool({ connectionString: databaseUrl });
    pgPool.on("error", () => {});
    db = drizzle(pgPool, { schema });
    await migrate(db, { migrationsFolder: "src/generated/drizzle" });
  });

  afterAll(async () => {
    await pgPool?.end();
  });

  /** A user with a memory, preferences and a sync cursor */
  const seedAccount = async () => {
    const identityProviderId = crypto.randomUUID();
    const [user] = await db
      .insert(users)
      .values({ identityProviderId })
      .returning();
    if (!user) throw new Error("no user");
    await db.insert(memories).values({
      gatewayMemoryId: `mem_${crypto.randomUUID()}`,
      userId: user.id,
      category: "fact",
      content: "Kept until the account goes",
      contentHash: "h",
    });
    await db.insert(userPreferences).values({ userId: user.id });
    await db.insert(syncCursors).values({ userId: user.id, deviceId: "d" });
    return { identityProviderId, id: user.id };
  };

  /** What the account `id` still has, table by table */
  const left = async (id: string) => ({
    users: (await db.select().from(users).where(eq(users.id, id))).length,
    memories: (await db.select().from(memories).where(eq(memories.userId, id)))
      .length,
    preferences: (
      await db
        .select()
        .from(userPreferences)
        .where(eq(userPreferences.userId, id))
    ).length,
    cursors: (
      await db.select().from(syncCursors).where(eq(syncCursors.userId, id))
    ).length,
  });
  const nothing = { users: 0, memories: 0, preferences: 0, cursors: 0 };
  const everything = { users: 1, memories: 1, preferences: 1, cursors: 1 };

  /** Deliver `event` as Vortex does, signed with `secret` */
  const deliver = (
    event: unknown,
    { secret = SECRET, configured = SECRET } = {},
  ) => {
    const body = JSON.stringify(event);
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    return createIdpWebhook({ db, secret: configured }).handle(
      new Request("http://localhost/webhooks/idp", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-idp-signature": signature,
        },
        body,
      }),
    );
  };

  test("a deleted account's data is all deleted, and only that account's", async () => {
    const gone = await seedAccount();
    const kept = await seedAccount();
    const response = await deliver({
      eventType: "user.deleted",
      userId: gone.identityProviderId,
    });
    expect(response.status).toBe(200);
    expect(await left(gone.id)).toEqual(nothing);
    expect(await left(kept.id)).toEqual(everything);
  });

  test("a deletion delivered again, or for an account with no data, is acknowledged", async () => {
    const gone = await seedAccount();
    const event = {
      eventType: "user.deleted",
      userId: gone.identityProviderId,
    };
    expect((await deliver(event)).status).toBe(200);
    expect((await deliver(event)).status).toBe(200);
    expect(
      (await deliver({ eventType: "user.deleted", userId: "never-seen" }))
        .status,
    ).toBe(200);
    expect(await left(gone.id)).toEqual(nothing);
  });

  test("an unsigned, wrongly signed or unverifiable delivery deletes nothing", async () => {
    const account = await seedAccount();
    const event = {
      eventType: "user.deleted",
      userId: account.identityProviderId,
    };
    expect((await deliver(event, { secret: "wrong" })).status).toBe(401);
    expect((await deliver(event, { configured: "" })).status).toBe(503);
    const unsigned = await createIdpWebhook({ db, secret: SECRET }).handle(
      new Request("http://localhost/webhooks/idp", {
        method: "POST",
        body: JSON.stringify(event),
      }),
    );
    expect(unsigned.status).toBe(401);
    expect(await left(account.id)).toEqual(everything);
  });

  test("other events are ignored and a bad user id is refused", async () => {
    const account = await seedAccount();
    expect(
      (
        await deliver({
          eventType: "organization.deleted",
          organizationId: "o1",
        })
      ).status,
    ).toBe(200);
    expect(
      (await deliver({ eventType: "user.deleted", userId: "a b; drop" }))
        .status,
    ).toBe(400);
    expect(await left(account.id)).toEqual(everything);
  });

  test("every table that holds user data goes with the user", async () => {
    // A new table keyed by user must cascade, or a deleted account's rows
    // would outlive it
    const { rows } = await pgPool.query<{ table: string; rule: string }>(
      `SELECT tc.table_name AS table, rc.delete_rule AS rule
         FROM information_schema.referential_constraints rc
         JOIN information_schema.table_constraints tc
           ON tc.constraint_name = rc.constraint_name
         JOIN information_schema.constraint_column_usage ccu
           ON ccu.constraint_name = rc.unique_constraint_name
        WHERE ccu.table_name = 'users'`,
    );
    expect(rows.length).toBeGreaterThan(0);
    for (const { table, rule } of rows) {
      expect([table, rule]).toEqual([table, "CASCADE"]);
    }
    const keyed = rows.map((row) => row.table).sort();
    expect(keyed).toEqual(["memories", "sync_cursors", "user_preferences"]);
  });
});
