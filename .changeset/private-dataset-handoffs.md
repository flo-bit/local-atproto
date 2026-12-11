---
'@atmo-dev/local-atproto': patch
'@svelte-atproto/local': patch
---

Build batch record operations on the same open dataset that applies them. Stale or foreign operations now fail with `invalid-record`. Interrupted explicit sync rejects, mismatched server CIDs leave writes pending, and failed space deletions appear in `errorSpaces` and `failedDeletions`. Sync no longer reads the entire outbox for each space. Missing spaces are checked directly before local removal; an incomplete listing cannot silently cancel a queued delete.

Svelte logout with erasure now waits for an opening dataset and removes the selected account's data even before it is ready. Erasure after session closure or without a selected account rejects.
