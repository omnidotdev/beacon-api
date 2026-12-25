import { type SQL, sql } from "drizzle-orm";

/** A database that runs transactions, as Drizzle's does */
interface Transactional<Tx> {
  transaction<R>(work: (tx: Tx) => Promise<R>): Promise<R>;
}

/**
 * Longest a sync write may hold its transaction open. Well under the pull's
 * settle window (`SYNC_SETTLE_SECONDS`), so a change stamped inside the
 * transaction commits before any pull can page past its stamp
 */
const WRITE_TIMEOUT_MS = 5000;

/** Longest a sync write waits for a lock before giving up */
const LOCK_TIMEOUT_MS = 4000;

/**
 * Run `work` as one of `userId`'s sync writes, in a transaction that:
 *
 * - aborts if it stays open longer than `timeoutMs` (or waits on a lock
 *   longer than `LOCK_TIMEOUT_MS`), instead of committing a change late
 * - holds a lock on the user first, so one user's writes run one at a time:
 *   two pushes cannot deadlock on each other's rows or race to edit, delete
 *   or claim the same memory
 */
export const syncWrite = async <
  Tx extends { execute(query: SQL): Promise<unknown> },
  R,
>(
  db: Transactional<Tx>,
  userId: string,
  work: (tx: Tx) => Promise<R>,
  timeoutMs = WRITE_TIMEOUT_MS,
): Promise<R> => {
  const total = Math.max(1, Math.trunc(timeoutMs));
  const lock = Math.min(LOCK_TIMEOUT_MS, total);
  return db.transaction(async (tx) => {
    // SET takes no bind parameters; both values are integers from this file
    await tx.execute(sql.raw(`SET LOCAL transaction_timeout = '${total}ms'`));
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${lock}ms'`));
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 0))`,
    );
    return work(tx);
  });
};
