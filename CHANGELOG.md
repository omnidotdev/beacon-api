# @omnidotdev/beacon-api

## 0.2.1

### Patch Changes

- [#16](https://github.com/omnidotdev/beacon-api/pull/16) [`cd27015`](https://github.com/omnidotdev/beacon-api/commit/cd2701523e5049e1b17a9d6d159943ab84f7c96a) Thanks [@coopbri](https://github.com/coopbri)! - Security: dependency update. The GraphQL server now runs GraphQL Yoga 5, the version the API is built and tested against, instead of an older copy with an unpatched dependency advisory. Errors for malformed or invalid GraphQL requests now include an error code (`extensions.code`)

## 0.2.0

### Minor Changes

- [`790a910`](https://github.com/omnidotdev/beacon-api/commit/790a910657402a799418fc2c9fcdd61b1536c82a) Thanks [@coopbri](https://github.com/coopbri)! - GraphQL lists are now capped at 100 rows per request: a `first` or `last` over 100 is refused (fetch more with `after: pageInfo.endCursor`), and a list queried with neither returns its first 100 rows instead of the whole table. Every list is priced at the rows it reads, including a `first` passed as a variable, against a query cost limit; it had no cost limit before and now refuses anything over 10,000.

## 0.1.1

### Patch Changes

- [#9](https://github.com/omnidotdev/beacon-api/pull/9) [`d5a4427`](https://github.com/omnidotdev/beacon-api/commit/d5a442754e1368b4bd910d487c5548f62fdbbc57) Thanks [@coopbri](https://github.com/coopbri)! - Accept only access tokens issued for Beacon: tokens minted for other Omni products are now refused

- [#10](https://github.com/omnidotdev/beacon-api/pull/10) [`2922b54`](https://github.com/omnidotdev/beacon-api/commit/2922b5462b867122d7b157f198f50f216ad56021) Thanks [@coopbri](https://github.com/coopbri)! - The GraphQL API now runs in production mode in production, instead of development mode with its extra checks and slower responses

- [#8](https://github.com/omnidotdev/beacon-api/pull/8) [`1273b15`](https://github.com/omnidotdev/beacon-api/commit/1273b1531df2a0a2bd94e8644569f1bad9a72bf1) Thanks [@coopbri](https://github.com/coopbri)! - Move to the `@omnidotdev/providers` v0.2.0 release.
