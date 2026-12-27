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
 * reach it. The commit margin (see `syncWrite.test.ts`) assumes a commit is
 * not held up by a stalled synchronous standby: the database hosts commit
 * once any one standby confirms (`synchronous: any 1`)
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
export const syncWrite = async <Tx extends Executes, R>(
  db: Transactional<Tx>,
  userId: string,
  work: (tx: Tx) => Promise<R>,
  timeoutMs = WRITE_TIMEOUT_MS,
): Promise<R> =>
  db.transaction(async (tx) => {
    await lockForSync(tx, userId, timeoutMs);
    return work(tx);
  });

/** A transaction that runs raw statements */
interface Executes {
  execute(query: SQL): Promise<unknown>;
}

/** A sync write's time limit, and how long it waits for a lock */
const limits = (timeoutMs: number) => {
  const total = Math.max(1, Math.min(WRITE_TIMEOUT_MS, Math.trunc(timeoutMs)));
  return { total, lock: Math.min(LOCK_TIMEOUT_MS, total) };
};

/**
 * Make every lock `tx` waits for from now give up after a sync write's lock
 * wait, for a write limited to `timeoutMs`
 */
export const setLockTimeout = (tx: Executes, timeoutMs = WRITE_TIMEOUT_MS) =>
  // SET takes no bind parameters; the value is an integer from this file
  tx.execute(sql.raw(`SET LOCAL lock_timeout = '${limits(timeoutMs).lock}ms'`));

/**
 * Turn `tx` into one of `userId`'s sync writes (see `syncWrite`): take the
 * user's lock, then start the time limit
 */
export const lockForSync = async (
  tx: Executes,
  userId: string,
  timeoutMs = WRITE_TIMEOUT_MS,
) => {
  await setLockTimeout(tx, timeoutMs);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${userId}, 0))`,
  );
  // Set once the lock is held, so the time spent waiting for it does not
  // count against the work. A role or database default would start the
  // timer at BEGIN instead, so none is set
  await tx.execute(
    sql.raw(`SET LOCAL transaction_timeout = '${limits(timeoutMs).total}ms'`),
  );
};
