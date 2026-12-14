import { DrizzleQueryError } from "drizzle-orm";
import { GraphQLError } from "graphql";

/** The error a GraphQL error located, down to the failure that started it */
const unwrapGraphQLError = (error: unknown): unknown => {
  let current = error;
  while (current instanceof GraphQLError && current.originalError)
    current = current.originalError;
  return current;
};

/**
 * What a failure may log: its name and message, except a failed query's,
 * whose message carries the query's parameters (a memory's content, a user's
 * preferences), so its underlying driver error is named instead. A GraphQL
 * error is named by the error it located, whose message it copies
 */
export const logSafeError = (failure: unknown): string => {
  const error = unwrapGraphQLError(failure);
  if (!(error instanceof Error)) return "unknown error";

  if (error instanceof DrizzleQueryError) {
    return error.cause instanceof Error
      ? `failed query: ${error.cause.message}`
      : "failed query";
  }

  return `${error.name}: ${error.message}`;
};
