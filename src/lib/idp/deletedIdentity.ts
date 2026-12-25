import { eq, type SQL, sql } from "drizzle-orm";

import { computeContentHash } from "../crypto/hash";
import type { db as appDb } from "../db";
import { deletedIdentity, users } from "../db/schema";
import { lockForSync, setLockTimeout } from "../sync/syncWrite";

type Db = typeof appDb;

/** A transaction that runs raw statements and Drizzle queries */
type Tx = {
  execute(query: SQL): Promise<unknown>;
  select: Db["select"];
  insert: Db["insert"];
};

/** How a deleted Gatekeeper account is recorded: the SHA-256 of its id */
const identityHash = (identityProviderId: string) =>
  computeContentHash(identityProviderId);

/**
 * Hold the lock on Gatekeeper account `identityProviderId` until `tx` ends,
 * so creating its user and recording its deletion never interleave. Its own
 * key space (seed 1), apart from the per-user sync lock's (seed 0)
 */
export const lockIdentity = (tx: Tx, identityProviderId: string) =>
  tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${identityProviderId}, 1))`,
  );

/** Record, in `tx`, that Gatekeeper account `identityProviderId` was deleted */
const recordDeletedIdentity = async (tx: Tx, identityProviderId: string) => {
  await tx
    .insert(deletedIdentity)
    .values({ identityHash: await identityHash(identityProviderId) })
    .onConflictDoNothing();
};

/**
 * Delete everything Beacon's API keeps for the Gatekeeper account
 * `identityProviderId`: its user row, and with it (by cascade) its memories,
 * preferences and sync cursors, and record the account as deleted, so a
 * sign-in token still valid afterwards cannot create the user again.
 *
 * One transaction, which takes the account's lock first: a first sign-in
 * either commits its new user before the user is looked up here, so it is
 * deleted, or finds the account recorded as deleted. The user's sync lock
 * comes next (see `syncWrite`), so a push in flight finishes first. Locks
 * are always taken in that order, and pushes and sign-ins each take only
 * one of them, so they never deadlock. Deleting an account with no user
 * only records it, and is `false`
 */
export const deleteAccount = (
  db: Db,
  identityProviderId: string,
  timeoutMs?: number,
): Promise<boolean> =>
  db.transaction(async (tx) => {
    await setLockTimeout(tx, timeoutMs);
    await lockIdentity(tx, identityProviderId);
    await recordDeletedIdentity(tx, identityProviderId);
    const [user] = await tx
      .select({ id: users.id })
      .from(users)
      .where(eq(users.identityProviderId, identityProviderId));
    if (!user) return false;
    await lockForSync(tx, user.id, timeoutMs);
    await tx.delete(users).where(eq(users.id, user.id));
    return true;
  });

/** Whether Gatekeeper account `identityProviderId` was deleted */
export const isDeletedIdentity = async (
  tx: Tx,
  identityProviderId: string,
): Promise<boolean> => {
  const [row] = await tx
    .select({ identityHash: deletedIdentity.identityHash })
    .from(deletedIdentity)
    .where(
      eq(deletedIdentity.identityHash, await identityHash(identityProviderId)),
    );
  return row !== undefined;
};
