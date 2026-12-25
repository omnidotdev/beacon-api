---
"@omnidotdev/beacon-api": patch
---

Deleting a synced memory now removes its content and keeps it deleted on every device, including when another device learned the same memory. A push now reports the id each memory is kept under and takes at most 200 memories, and memory sync pages reliably through many changes at once, even from a device whose clock is off.
