import { createQueryLimitsPlugin } from "@omnidotdev/providers/graphql-cost";

/**
 * Most a GraphQL operation may cost. Lists are priced at the rows they read
 * (`first`/`last`, or the default page size of 100 when left out). 10,000 holds
 * a page of 100 rows with ~40 fields and refuses two nested lists of 100;
 * beacon-api's clients' costliest operation (Memories) costs ~30 at full pages
 */
const MAX_COST = 10_000;

/**
 * Query limits: `first`/`last` over 100 is refused, a list queried with
 * neither gets 100 rows, and an operation costing more than `MAX_COST` is
 * refused, every list priced at the rows it reads (a `first` passed as a
 * variable included)
 */
const queryLimitsPlugin = createQueryLimitsPlugin({ maxCost: MAX_COST });

export default queryLimitsPlugin;
