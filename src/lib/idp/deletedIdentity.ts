import { eq, type SQL, sql } from "drizzle-orm";

import { computeContentHash } from "../crypto/hash";
import { deletedIdentity } from "../db/schema";

/** A transaction that runs raw statements and Drizzle queries */
type Tx = {
  execute(query: SQL): Promise<unknown>;
  select: typeof import("../db").db.select;
  insert: typeof import("../db").db.insert;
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
export const recordDeletedIdentity = async (
  tx: Tx,
  identityProviderId: string,
) => {
  await tx
    .insert(deletedIdentity)
    .values({ identityHash: await identityHash(identityProviderId) })
    .onConflictDoNothing();
};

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
