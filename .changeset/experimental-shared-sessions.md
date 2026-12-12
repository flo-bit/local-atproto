---
'@atmo-dev/local-atproto': minor
---

Add experimental shared sessions for bounded private memberspaces. Join by full URI, discover verified authors, read their entries and queue offline appends to the active viewer's own repo. A separate IndexedDB store isolates shared data and invalidates revoked sessions across tabs. The database upgrades to v2; close older builds before upgrading.
