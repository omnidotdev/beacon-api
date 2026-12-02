---
"@omnidotdev/beacon-api": minor
---

GraphQL lists are now capped at 100 rows per request: a `first` or `last` over 100 is refused (fetch more with `after: pageInfo.endCursor`), and a list queried with neither returns its first 100 rows instead of the whole table. Every list is priced at the rows it reads, including a `first` passed as a variable, against a query cost limit; it had no cost limit before and now refuses anything over 10,000.
