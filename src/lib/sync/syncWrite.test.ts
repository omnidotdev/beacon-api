import { expect, test } from "bun:test";

import { SYNC_SETTLE_SECONDS, WRITE_TIMEOUT_MS } from "./syncWrite";

/** Time a write may take to commit after its time limit, and then some */
const COMMIT_MARGIN_MS = 2000;

test("a change waits longer before a pull than any write can take to commit", () => {
  // Otherwise a pull could pass a change stamped in the same millisecond as
  // one it sent, before that change commits, and never send it
  expect(SYNC_SETTLE_SECONDS * 1000).toBeGreaterThanOrEqual(
    WRITE_TIMEOUT_MS + COMMIT_MARGIN_MS,
  );
});
