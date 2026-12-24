/**
 * Rules for merging memories pushed by gateways, and the cursor
 * `memoriesSince` pages with. Kept free of the database so they can be
 * tested on their own.
 */

/** What a push does with one incoming memory */
type PushDecision =
  /** Store it as a new memory */
  | "insert"
  /** Write its fields over the stored memory (a newer edit) */
  | "update"
  /** Turn the stored memory into a tombstone */
  | "delete"
  /** Leave the stored memory as it is */
  | "keep"
  /** Store nothing: a delete for a memory the server never had */
  | "skip";

/** The parts of a stored memory the merge reads */
interface StoredState {
  updatedAt: Date;
  deletedAt: Date | null;
}

/** The parts of an incoming memory the merge reads */
interface IncomingState {
  updatedAt: Date;
  deletedAt: Date | null;
}

/**
 * Decide what a push does with `incoming`, given the memory already stored
 * for it, if any.
 *
 * Deletes always win, and a deleted memory stays deleted for its id: no push
 * brings it back, however new, so a device that has not heard about a delete
 * cannot restore its old copy. Content learned again becomes a new memory
 * with a new id, which a tombstone never blocks because its hash is
 * `deleted:<id>`. The gateway keeps the same rule. Otherwise newer edits win.
 */
export function decidePush(
  stored: StoredState | undefined,
  incoming: IncomingState,
): PushDecision {
  if (!stored) return incoming.deletedAt ? "skip" : "insert";
  if (incoming.deletedAt) return stored.deletedAt ? "keep" : "delete";
  if (stored.deletedAt) return "keep";
  return incoming.updatedAt > stored.updatedAt ? "update" : "keep";
}

/**
 * The time in `value`, or `null` when it is not a time.
 *
 * Gateways store `YYYY-MM-DD HH:MM:SS` in UTC with no zone, which `Date`
 * would read as the server's local time, so a stamp without a zone is read
 * as UTC.
 */
export function parseTimestamp(value: string): Date | null {
  const trimmed = value.trim();
  if (!trimmed) return null;
  const zoned = /([zZ]|[+-]\d{2}:?\d{2})$/.test(trimmed)
    ? trimmed
    : `${trimmed.replace(" ", "T")}Z`;
  const date = new Date(zoned);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Where a `memoriesSince` page starts */
interface SyncCursor {
  /** Changes at or after this time (to the millisecond) */
  updatedAt: Date;
  /** With `updatedAt`, the last memory already sent: only later ones follow */
  id: string | null;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Read a cursor: `<time>|<memory id>` as `memoriesSince` hands out, or a bare
 * time (a first sync, or a client from before cursors carried an id).
 */
export function parseCursor(since: string): SyncCursor | null {
  const [time, id, ...rest] = since.split("|");
  if (rest.length > 0) return null;
  const updatedAt = parseTimestamp(time ?? "");
  if (!updatedAt) return null;
  if (id === undefined) return { updatedAt, id: null };
  return UUID.test(id) ? { updatedAt, id } : null;
}

/** The cursor after the memory updated at `updatedAt` with id `id` */
export function formatCursor(updatedAt: Date, id: string): string {
  return `${updatedAt.toISOString()}|${id}`;
}

/** The content hash a tombstone gets: unique per row, derived from nothing */
export function tombstoneHash(memoryId: string): string {
  return `deleted:${memoryId}`;
}
