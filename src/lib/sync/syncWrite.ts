import { type SQL, sql } from "drizzle-orm";

/** A database that runs transactions, as Drizzle's does */
interface Transactional<Tx> {
  transaction<R>(work: (tx: Tx) => Promise<R>): Promise<R>;
}

/**
 * Longest a sync write's work may run once it holds its user's lock, so a
 * stuck write gives the lock back instead of holding up the user's other
 * syncs. No write may run longer: the pull's settle window depends on it
 */
export const WRITE_TIMEOUT_MS = 5000;

/**
 * How long a change waits before `memoriesSince` hands it out. A write
 * stamps `changedAt` to the millisecond while it holds its user's lock, but
 * commits later, and changes stamped in the same millisecond are ordered by
 * their random id. Without the wait, a pull could pass a change's place in
 * that order before the change commits, and never send it. Every write
 * commits within `WRITE_TIMEOUT_MS` of its stamp, so a wait longer than
 * that, plus time to commit, means a change is committed before any pull can
 * reach it
 */
export const SYNC_SETTLE_SECONDS = 10;

/** Longest a sync write waits for a lock before giving up */
const LOCK_TIMEOUT_MS = 4000;

/**
 * Run `work` as one of `userId`'s sync writes, in a transaction that:
 *
 * - holds a lock on the user first, until it commits, so one user's writes
 *   run one at a time: two pushes cannot deadlock on each other's rows or
 *   race to edit, delete or claim the same memory
 * - gives up waiting for the lock after `LOCK_TIMEOUT_MS`, and aborts if
 *   its work then runs longer than `timeoutMs` (at most `WRITE_TIMEOUT_MS`,
 *   which keeps the pull's settle window safe; see `SYNC_SETTLE_SECONDS`)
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
  const total = Math.max(1, Math.min(WRITE_TIMEOUT_MS, Math.trunc(timeoutMs)));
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
