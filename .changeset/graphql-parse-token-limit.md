---
"@omnidotdev/beacon-api": patch
---

The GraphQL API now refuses a query over 1000 tokens while it is read, so an oversized query can no longer tie up the server.
