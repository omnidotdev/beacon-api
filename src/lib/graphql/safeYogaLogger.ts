import { GraphQLError } from "graphql";
import type { YogaLogger } from "graphql-yoga";
import { createLogger } from "graphql-yoga";
import { logSafeError } from "../logging/logSafeError";

/** Replace an error with its log-safe summary and, for a GraphQL error, the field it failed on */
const logSafeArg = (arg: unknown): unknown => {
  if (!(arg instanceof Error)) return arg;

  const path =
    arg instanceof GraphQLError && arg.path ? ` at ${arg.path.join(".")}` : "";

  return `${logSafeError(arg)}${path}`;
};

const base = createLogger();

/**
 * GraphQL Yoga's logger. Yoga logs every error its masking replaces, and a
 * failed query in a custom plan (saving a memory or preferences) carries the
 * query's parameters in its message, so every level logs errors by their safe
 * summary instead
 */
export const safeYogaLogger: YogaLogger = {
  debug: (...args) => base.debug(...args.map(logSafeArg)),
  info: (...args) => base.info(...args.map(logSafeArg)),
  warn: (...args) => base.warn(...args.map(logSafeArg)),
  error: (...args) => base.error(...args.map(logSafeArg)),
};
