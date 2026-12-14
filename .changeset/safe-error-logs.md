---
"@omnidotdev/beacon-api": patch
---

Server logs no longer record a memory's content or a user's preferences when saving them fails. Failures are logged by their message and the database's own error, without the query's parameters.
