import { type SQL, sql } from "drizzle-orm";

/** A database that runs transactions, as Drizzle's does */
interface Transactional<Tx> {
  transaction<R>(work: (tx: Tx) => Promise<R>): Promise<R>;
}

/**
 * Longest a sync write's work may run once it holds its user's lock, so a
 * stuck write gives the lock back instead of holding up the user's other
 * syncs
 */
const WRITE_TIMEOUT_MS = 5000;

/** Longest a sync write waits for a lock before giving up */
const LOCK_TIMEOUT_MS = 4000;

/**
 * Run `work` as one of `userId`'s sync writes, in a transaction that:
 *
 * - holds a lock on the user first, until it commits, so one user's writes
 *   run one at a time: two pushes cannot deadlock on each other's rows or
 *   race to edit, delete or claim the same memory. It also keeps the pull
 *   cursor safe: a write stamps `changedAt` only while it holds the lock, so
 *   a user's changes commit in the order of their stamps
 * - gives up waiting for the lock after `LOCK_TIMEOUT_MS`, and aborts if
 *   its work then runs longer than `timeoutMs`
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
    await tx.execute(sql.raw(`SET LOCAL lock_timeout = '${lock}ms'`));
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 0))`,
    );
    // Set once the lock is held, so the time spent waiting for it does not
    // count against the work. A role or database default would start the
    // timer at BEGIN instead, so none is set
    await tx.execute(sql.raw(`SET LOCAL transaction_timeout = '${total}ms'`));
    return work(tx);
  });
};
