/**
 * Account deletion against a real Postgres: a signed `user.deleted` from
 * Gatekeeper, delivered by Vortex, deletes everything the API keeps for the
 * account. Runs when `TEST_DATABASE_URL` names an empty Postgres database
 * (CI provides one), and is skipped otherwise
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHmac } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import { computeContentHash } from "../crypto/hash";
import * as schema from "../db/schema";
import {
  deletedIdentity,
  memories,
  syncCursors,
  userPreferences,
  users,
} from "../db/schema";
import { createContext, findOrCreateUser } from "../graphql/context";
import { syncWrite } from "../sync/syncWrite";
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
    {
      secret = SECRET,
      configured = SECRET,
      timeoutMs,
    }: { secret?: string; configured?: string; timeoutMs?: number } = {},
  ) => {
    const body = JSON.stringify(event);
    const signature = createHmac("sha256", secret).update(body).digest("hex");
    return createIdpWebhook({ db, secret: configured, timeoutMs }).handle(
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

  test("a deleted account cannot come back with a token still valid", async () => {
    const gone = await seedAccount();
    const sub = gone.identityProviderId;
    await deliver({ eventType: "user.deleted", userId: sub });

    // A request signed in as the deleted account creates nothing
    expect(
      await findOrCreateUser(db, { sub, email: "gone@example.com" }),
    ).toBeUndefined();
    expect(await left(gone.id)).toEqual(nothing);
    expect(
      await db.select().from(users).where(eq(users.identityProviderId, sub)),
    ).toEqual([]);
    // Only a hash of the account's id is kept
    const recorded = await db.select().from(deletedIdentity);
    expect(recorded.map((row) => row.identityHash)).not.toContain(sub);

    // So is an account deleted before this API ever saw it
    const unseen = crypto.randomUUID();
    await deliver({ eventType: "user.deleted", userId: unseen });
    expect(await findOrCreateUser(db, { sub: unseen })).toBeUndefined();

    // Any other account still signs up and signs in
    const fresh = crypto.randomUUID();
    const created = await findOrCreateUser(db, { sub: fresh });
    expect(created?.identityProviderId).toBe(fresh);
    expect((await findOrCreateUser(db, { sub: fresh }))?.id).toBe(created?.id);
  });

  test("a first sign-in racing the deletion leaves no user", async () => {
    const sub = crypto.randomUUID();
    let paused: () => void = () => {};
    const pausing = new Promise<void>((resolve) => {
      paused = resolve;
    });
    let resume: () => void = () => {};
    const resumed = new Promise<void>((resolve) => {
      resume = resolve;
    });

    // The sign-in has read no user and is about to create it
    const signIn = findOrCreateUser(
      db,
      { sub },
      {
        beforeInsert: async () => {
          paused();
          await resumed;
        },
      },
    );
    await pausing;

    // The deletion arrives meanwhile, and waits for the sign-in to commit
    const deletion = deliver({ eventType: "user.deleted", userId: sub });
    await Bun.sleep(300);
    resume();

    expect((await signIn)?.identityProviderId).toBe(sub);
    expect((await deletion).status).toBe(200);
    expect(
      await db.select().from(users).where(eq(users.identityProviderId, sub)),
    ).toEqual([]);
    expect(await findOrCreateUser(db, { sub })).toBeUndefined();
  });

  /** A request signed in as `sub`, verified without Gatekeeper */
  const signedIn = (sub: string) =>
    createContext(
      new Request("http://localhost/graphql", {
        headers: { authorization: "Bearer token" },
      }),
      {
        verify: async (token) =>
          token === "token" ? { sub, iat: 0, exp: 0 } : null,
        database: db,
      },
    );

  test("a request signed in as a deleted account has no observer", async () => {
    const kept = await seedAccount();
    expect((await signedIn(kept.identityProviderId)).observer?.id).toBe(
      kept.id,
    );

    const gone = await seedAccount();
    await deliver({
      eventType: "user.deleted",
      userId: gone.identityProviderId,
    });
    expect((await signedIn(gone.identityProviderId)).observer).toBeNull();
    expect(await left(gone.id)).toEqual(nothing);
  });

  test("a user left behind for a deleted account is deleted when it signs in", async () => {
    const leftover = await seedAccount();
    await db.insert(deletedIdentity).values({
      identityHash: await computeContentHash(leftover.identityProviderId),
    });

    expect((await signedIn(leftover.identityProviderId)).observer).toBeNull();
    expect(await left(leftover.id)).toEqual(nothing);
  });

  /** Hold `userId`'s sync lock for 1.5s, resolving once it is held */
  const holdLock = async (userId: string) => {
    let locked: () => void = () => {};
    const holding = new Promise<void>((resolve) => {
      locked = resolve;
    });
    const held = syncWrite(db, userId, async (tx) => {
      locked();
      await tx.execute(sql`SELECT pg_sleep(1.5)`);
    });
    await holding;
    // Wrapped, so awaiting this waits for the lock, not the whole write
    return { held };
  };

  test("a deletion waits for a sync write the account has in flight", async () => {
    const gone = await seedAccount();
    const { held } = await holdLock(gone.id);
    const started = Date.now();
    const response = await deliver({
      eventType: "user.deleted",
      userId: gone.identityProviderId,
    });
    expect(Date.now() - started).toBeGreaterThan(1000);
    expect(response.status).toBe(200);
    await held;
    expect(await left(gone.id)).toEqual(nothing);
  });

  test("a deletion that cannot get the account's lock fails so Vortex retries it", async () => {
    const account = await seedAccount();
    const event = {
      eventType: "user.deleted",
      userId: account.identityProviderId,
    };
    const { held } = await holdLock(account.id);
    expect((await deliver(event, { timeoutMs: 300 })).status).toBe(500);
    await held;
    expect(await left(account.id)).toEqual(everything);

    // The retry goes through
    expect((await deliver(event)).status).toBe(200);
    expect(await left(account.id)).toEqual(nothing);
  });
});
