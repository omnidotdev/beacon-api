import { describe, expect, test } from "bun:test";

import {
  decidePush,
  formatCursor,
  parseCursor,
  parseTimestamp,
  tombstoneHash,
} from "./memorySync";

const at = (iso: string) => new Date(iso);
const live = (updatedAt: string) => ({
  updatedAt: at(updatedAt),
  deletedAt: null,
});
const deleted = (updatedAt: string, deletedAt: string) => ({
  updatedAt: at(updatedAt),
  deletedAt: at(deletedAt),
});

describe("decidePush", () => {
  test("a new memory is stored, a delete for an unknown one is not", () => {
    expect(decidePush(undefined, live("2026-12-01T00:00:00Z"))).toBe("insert");
    expect(
      decidePush(
        undefined,
        deleted("2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z"),
      ),
    ).toBe("skip");
  });

  test("newer edits win between live copies", () => {
    const stored = live("2026-12-02T00:00:00Z");
    expect(decidePush(stored, live("2026-12-03T00:00:00Z"))).toBe("update");
    expect(decidePush(stored, live("2026-12-02T00:00:00Z"))).toBe("keep");
    expect(decidePush(stored, live("2026-12-01T00:00:00Z"))).toBe("keep");
  });

  test("a delete wins over the live copy, whatever its clock says", () => {
    const stored = live("2026-12-05T00:00:00Z");
    expect(
      decidePush(
        stored,
        deleted("2026-12-01T00:00:00Z", "2026-12-01T00:00:00Z"),
      ),
    ).toBe("delete");
  });

  test("an old copy never brings a deleted memory back", () => {
    const stored = deleted("2026-12-03T00:00:00Z", "2026-12-03T00:00:00Z");
    expect(decidePush(stored, live("2026-12-02T00:00:00Z"))).toBe("keep");
    expect(decidePush(stored, live("2026-12-03T00:00:00Z"))).toBe("keep");
    expect(
      decidePush(
        stored,
        deleted("2026-12-04T00:00:00Z", "2026-12-04T00:00:00Z"),
      ),
    ).toBe("keep");
  });

  test("not even a newer edit brings a deleted memory back", () => {
    const stored = deleted("2026-12-03T00:00:00Z", "2026-12-03T00:00:00Z");
    expect(decidePush(stored, live("2026-12-04T00:00:00Z"))).toBe("keep");
  });
});

describe("parseTimestamp", () => {
  test("a stamp without a zone is UTC, not the server's local time", () => {
    expect(parseTimestamp("2026-12-24 10:00:00")?.toISOString()).toBe(
      "2026-12-24T10:00:00.000Z",
    );
    expect(parseTimestamp("2026-12-24T10:00:00")?.toISOString()).toBe(
      "2026-12-24T10:00:00.000Z",
    );
  });

  test("a stamp with a zone keeps it", () => {
    expect(parseTimestamp("2026-12-24T12:00:00+02:00")?.toISOString()).toBe(
      "2026-12-24T10:00:00.000Z",
    );
    expect(parseTimestamp("2026-12-24T10:00:00.250Z")?.toISOString()).toBe(
      "2026-12-24T10:00:00.250Z",
    );
  });

  test("anything else is not a time", () => {
    expect(parseTimestamp("")).toBeNull();
    expect(parseTimestamp("yesterday")).toBeNull();
  });
});

describe("cursors", () => {
  const id = "0b6f2b8e-2f43-4f7e-9d43-6c1f3a0a9e11";

  test("a cursor round-trips with its memory id", () => {
    const updatedAt = at("2026-12-24T10:00:00.123Z");
    expect(parseCursor(formatCursor(updatedAt, id))).toEqual({ updatedAt, id });
  });

  test("a bare time still starts a page", () => {
    expect(parseCursor("1970-01-01T00:00:00Z")).toEqual({
      updatedAt: at("1970-01-01T00:00:00Z"),
      id: null,
    });
  });

  test("a malformed cursor is refused", () => {
    expect(parseCursor("soon")).toBeNull();
    expect(parseCursor("2026-12-24T10:00:00Z|not-an-id")).toBeNull();
    expect(parseCursor(`2026-12-24T10:00:00Z|${id}|more`)).toBeNull();
  });
});

test("tombstone hashes are unique per memory and carry no content", () => {
  expect(tombstoneHash("a")).not.toBe(tombstoneHash("b"));
  expect(tombstoneHash("a")).toBe("deleted:a");
});
