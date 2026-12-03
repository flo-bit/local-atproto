---
'local-atproto': minor
---

A space's policy is read again whenever the space may have changed: with every download of a changed space, before a write unless it was read in this connection less than an hour ago (on `performance.now()`, and between 0 and an hour on the wall clock), and before the first write into a space that is empty on the server. A refusal holds for every tab until a later reading accepts the space. An edit costs one more request (`getSpace`) the first time per space and connection; a changed space costs one more request, in parallel with its download.

A space with an error is no longer counted in `loadingSpaces`. An answer lost after the server applied a write is no longer turned into a conflict copy when the record was edited again meanwhile. A batch that meets a change twice reports the new error code `conflict` (was `invalid-record`). `putOp` / `deleteOp` return frozen operations. `eraseSpaces` takes a `timeout` and rejects with `busy` instead of waiting forever for a tab that does not close the database.
