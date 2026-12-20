import { createQueryLimitsPlugin } from "@omnidotdev/providers/graphql-cost";

/** An envelop plugin, as the query limits plugin is typed */
type Plugin = ReturnType<typeof createQueryLimitsPlugin>;

/**
 * Most a GraphQL operation may cost. Lists are priced at the rows they read
 * (`first`/`last`, or the default page size of 100 when left out). 10,000 holds
 * a page of 100 rows with ~40 fields and refuses two nested lists of 100;
 * beacon-api's clients' costliest operation (Memories) costs ~30 at full pages
 */
const MAX_COST = 10_000;

/**
 * Most lexical tokens a GraphQL document may hold. Validation is quadratic in
 * the fields one selection set repeats and runs before the cost check, so
 * without this a document of one field repeated a few thousand times (about
 * 60 KB) costs tens of seconds of CPU. The fleet's largest client operation is
 * about 300 tokens
 */
export const MAX_TOKENS = 1000;

/** Parse every document with the token limit, keeping a lower one if asked */
const tokenLimitPlugin: Plugin = {
  onParse({ params, parseFn, setParseFn }) {
    const requested = params.options?.maxTokens;
    const maxTokens =
      requested === undefined ? MAX_TOKENS : Math.min(requested, MAX_TOKENS);

    setParseFn((source, options) => parseFn(source, { ...options, maxTokens }));
  },
};

/**
 * Query limits: a document over `MAX_TOKENS` is refused while it is parsed,
 * `first`/`last` over 100 is refused, a list queried with neither gets 100
 * rows, and an operation costing more than `MAX_COST` is refused, every list
 * priced at the rows it reads (a `first` passed as a variable included)
 */
const queryLimitsPlugin: Plugin = {
  onPluginInit({ addPlugin }) {
    addPlugin(tokenLimitPlugin);
    addPlugin(createQueryLimitsPlugin({ maxCost: MAX_COST }));
  },
};

export default queryLimitsPlugin;
