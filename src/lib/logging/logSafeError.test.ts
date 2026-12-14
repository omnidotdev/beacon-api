import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { DrizzleQueryError } from "drizzle-orm";
import { GraphQLError } from "graphql";
import { safeYogaLogger } from "../graphql/safeYogaLogger";
import { logSafeError } from "./logSafeError";

const MEMORY = "a private memory";

const failedQuery = () =>
  new DrizzleQueryError(
    'insert into "memories" ("content") values ($1)',
    [MEMORY],
    new Error("deadlock detected"),
  );

describe("logSafeError", () => {
  it("never logs a failed query's parameters", () => {
    const logged = logSafeError(failedQuery());

    expect(logged).toBe("failed query: deadlock detected");
    expect(logged).not.toContain(MEMORY);
  });

  it("never logs a failed query's parameters through a GraphQL error", () => {
    const failed = failedQuery();

    expect(
      logSafeError(new GraphQLError(failed.message, { originalError: failed })),
    ).toBe("failed query: deadlock detected");
  });

  it("names any other error by its message", () => {
    expect(logSafeError(new TypeError("boom"))).toBe("TypeError: boom");
    expect(logSafeError("thrown string")).toBe("unknown error");
  });
});

describe("safeYogaLogger", () => {
  const errorSpy = spyOn(console, "error").mockImplementation(() => {});

  afterEach(() => errorSpy.mockClear());

  it("never logs a failed query's parameters from a located error", () => {
    const failed = failedQuery();

    safeYogaLogger.error(
      new GraphQLError(failed.message, {
        originalError: failed,
        path: ["createMemory"],
      }),
    );

    const logged = JSON.stringify(errorSpy.mock.calls);
    expect(logged).toContain("failed query: deadlock detected at createMemory");
    expect(logged).not.toContain(MEMORY);
  });

  it("keeps other arguments as they are", () => {
    safeYogaLogger.error("plain message");

    expect(JSON.stringify(errorSpy.mock.calls)).toContain("plain message");
  });
});
