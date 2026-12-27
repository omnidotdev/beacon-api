# @omnidotdev/beacon-api

## 0.2.1

### Patch Changes

- [#20](https://github.com/omnidotdev/beacon-api/pull/20) [`2308370`](https://github.com/omnidotdev/beacon-api/commit/2308370a4e3528ed677455371926adb5917f0671) Thanks [@coopbri](https://github.com/coopbri)! - The GraphQL API now refuses a query over 1000 tokens while it is read, so an oversized query can no longer tie up the server.

- [#16](https://github.com/omnidotdev/beacon-api/pull/16) [`cd27015`](https://github.com/omnidotdev/beacon-api/commit/cd2701523e5049e1b17a9d6d159943ab84f7c96a) Thanks [@coopbri](https://github.com/coopbri)! - Security: dependency update. The GraphQL server now runs GraphQL Yoga 5, the version the API is built and tested against, instead of an older copy with an unpatched dependency advisory. Errors for malformed or invalid GraphQL requests now include an error code (`extensions.code`)

- [#24](https://github.com/omnidotdev/beacon-api/pull/24) [`22067a8`](https://github.com/omnidotdev/beacon-api/commit/22067a868f9fbdad0e18a69f88732f1e75d524f0) Thanks [@coopbri](https://github.com/coopbri)! - Deleting your Omni account now deletes the memories Beacon synced for it, as intended. Before this fix, the deletion request from Omni was refused.

- [#23](https://github.com/omnidotdev/beacon-api/pull/23) [`adfe70c`](https://github.com/omnidotdev/beacon-api/commit/adfe70cff9b54f4459243853caf59e93dd44a9fa) Thanks [@coopbri](https://github.com/coopbri)! - Deleted memories now stay deleted on every device and keep none of their content, deleting a memory removes every copy your devices learned, and deleting your Omni account now deletes the memories and settings Beacon keeps for it. Memory sync also pages reliably through many changes at once, even from a device whose clock is off, and takes at most 200 memories a push.

- [#19](https://github.com/omnidotdev/beacon-api/pull/19) [`0cc5203`](https://github.com/omnidotdev/beacon-api/commit/0cc5203e12c79ac8af52147b8a2df28006aaff57) Thanks [@coopbri](https://github.com/coopbri)! - Rate limits now apply per client instead of being shared by everyone behind the proxy.

- [#18](https://github.com/omnidotdev/beacon-api/pull/18) [`ed54949`](https://github.com/omnidotdev/beacon-api/commit/ed549494882024d98cfb76697e1b27f249121759) Thanks [@coopbri](https://github.com/coopbri)! - Server logs describe an error by its name and codes instead of its full message, which can repeat a request's data.

## 0.2.0

### Minor Changes

- [`790a910`](https://github.com/omnidotdev/beacon-api/commit/790a910657402a799418fc2c9fcdd61b1536c82a) Thanks [@coopbri](https://github.com/coopbri)! - GraphQL lists are now capped at 100 rows per request: a `first` or `last` over 100 is refused (fetch more with `after: pageInfo.endCursor`), and a list queried with neither returns its first 100 rows instead of the whole table. Every list is priced at the rows it reads, including a `first` passed as a variable, against a query cost limit; it had no cost limit before and now refuses anything over 10,000.

## 0.1.1

### Patch Changes

- [#9](https://github.com/omnidotdev/beacon-api/pull/9) [`d5a4427`](https://github.com/omnidotdev/beacon-api/commit/d5a442754e1368b4bd910d487c5548f62fdbbc57) Thanks [@coopbri](https://github.com/coopbri)! - Accept only access tokens issued for Beacon: tokens minted for other Omni products are now refused

- [#10](https://github.com/omnidotdev/beacon-api/pull/10) [`2922b54`](https://github.com/omnidotdev/beacon-api/commit/2922b5462b867122d7b157f198f50f216ad56021) Thanks [@coopbri](https://github.com/coopbri)! - The GraphQL API now runs in production mode in production, instead of development mode with its extra checks and slower responses

- [#8](https://github.com/omnidotdev/beacon-api/pull/8) [`1273b15`](https://github.com/omnidotdev/beacon-api/commit/1273b1531df2a0a2bd94e8644569f1bad9a72bf1) Thanks [@coopbri](https://github.com/coopbri)! - Move to the `@omnidotdev/providers` v0.2.0 release.
