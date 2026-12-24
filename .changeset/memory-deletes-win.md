---
"@omnidotdev/beacon-api": patch
---

Deleting a synced memory now removes its content and keeps it deleted on every device, including when another device learned the same memory. Memory sync also pages reliably through many changes made at once, and reads gateway timestamps as UTC.
