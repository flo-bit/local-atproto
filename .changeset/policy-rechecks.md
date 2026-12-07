---
'@atmo-dev/local-atproto': minor
---

A space's policy is read again right before every write, in parallel with the check of the space's state (`getSpace` with `getLatestCommit`), and with every download of a changed space. A refusal, from whichever request, holds for every tab until a later reading accepts the space. An edit costs 3 requests in 2 round trips; a changed space costs one more request, in parallel with its download. Deleting a space reads its policy first and leaves a space that is not private untouched. A space deleted and made again empty is told apart from one that is gone, errors that resolved themselves clear at the next full pass, and a pass that lost its sync lease can no longer record a space's outcome.

A space with an error is no longer counted in `loadingSpaces`. An answer lost after the server applied a write is no longer turned into a conflict copy when the record was edited again meanwhile. A batch that meets a change twice reports the new error code `conflict` (was `invalid-record`). `putOp` / `deleteOp` return frozen operations. `eraseSpaces` takes a `timeout` and rejects with `busy` instead of waiting forever for a tab that does not close the database.
