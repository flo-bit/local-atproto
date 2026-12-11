# @svelte-atproto/local

## 0.1.2

### Patch Changes

- 72af511: Build batch record operations on the same open dataset that applies them. Stale or foreign operations now fail with `invalid-record`. Interrupted explicit sync rejects, mismatched server CIDs leave writes pending, and failed space deletions appear in `errorSpaces` and `failedDeletions`. Sync no longer reads the entire outbox for each space. Missing spaces are checked directly before local removal; an incomplete listing cannot silently cancel a queued delete.

  Svelte logout with erasure now waits for an opening dataset and removes the selected account's data even before it is ready. Erasure after session closure or without a selected account rejects.

- Updated dependencies [72af511]
  - @atmo-dev/local-atproto@0.1.2

## 0.1.1

### Patch Changes

- b0b49cb: README: link the companion packages on npm.
- Updated dependencies [b0b49cb]
  - @atmo-dev/local-atproto@0.1.1

## 0.1.0

First release.

- `createSpacesSession` ties a `@svelte-atproto/oauth/browser` instance (0.6) to the signed-in account's `@atmo-dev/local-atproto` dataset, with offline reopening, sign-out across tabs and `logout({ erase: true })`.
- Readable stores: `collectionStore`, `recordStore`, `spacesStore`, `conflictsStore`, `syncStore`.
