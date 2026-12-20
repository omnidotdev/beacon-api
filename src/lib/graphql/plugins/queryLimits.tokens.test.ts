import { describe, expect, test } from "bun:test";

import { createSchema, createYoga } from "graphql-yoga";

import queryLimitsPlugin, { MAX_TOKENS } from "./queryLimits.plugin";

/**
 * The parse-time token limit, on a one-field schema so it needs no database
 */
const yoga = createYoga({
  schema: createSchema({
    typeDefs: "type Query { id: ID }",
    resolvers: { Query: { id: () => "1" } },
  }),
  plugins: [queryLimitsPlugin],
  logging: false,
});

type Body = { data?: unknown; errors?: { message: string }[] };

const run = async (query: string): Promise<Body> => {
  const res = await yoga.fetch("http://localhost/graphql", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ query }),
  });
  return (await res.json()) as Body;
};

/** A document of `tokens` lexical tokens: `{`, the fields, `}` */
const repeated = (tokens: number) =>
  `{ ${Array.from({ length: tokens - 2 }, () => "id").join(" ")} }`;

describe("query limits token limit", () => {
  test("a document at the token limit runs", async () => {
    const body = await run(repeated(MAX_TOKENS));
    expect(body.errors).toBeUndefined();
    expect(body.data).toEqual({ id: "1" });
  });

  test("a document one token over the limit is refused at parse", async () => {
    const body = await run(repeated(MAX_TOKENS + 1));
    expect(body.errors?.[0]?.message).toContain(`${MAX_TOKENS} tokens`);
  });

  test("a 60 KB run of one repeated field is refused at once", async () => {
    const started = performance.now();
    const body = await run(repeated(20_000));
    expect(body.errors?.[0]?.message).toContain(`${MAX_TOKENS} tokens`);
    // validating this document would take tens of seconds
    expect(performance.now() - started).toBeLessThan(500);
  });
});
