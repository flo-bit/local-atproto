# @atmo-dev/local-atproto

## 0.2.0

### Minor Changes

- 901172f: Load confirmed spaces while discovery continues. Use `Spaces.prioritize(keys)` to prefer queued spaces and try bounded, verified early reads of uncached keys during a full sync.
- 901172f: Use the existing collection API, offline queue, subscriptions and sync for explicitly joined small private Spaces. Configure `sharedCollections` and call `joinSpace(fullUri)` per instance. Verified incremental reads require a published private policy, not a published member list. Check `unconfirmedWriters` for discovery status and `data.drafts.list()` for recoverable unsent work after loss. Personal defaults and scopes are unchanged. Close old builds before upgrading to IndexedDB v4.
- 901172f: Grant read-only membership without replacing the owner's policy. Select verified authority records and cache referenced blobs offline, with separate personal sync counts. Reconcile interrupted sends, preserve uncertain drafts and retire explicitly withdrawn writer projections.

## 0.1.2

### Patch Changes

- 72af511: Build batch record operations on the same open dataset that applies them. Stale or foreign operations now fail with `invalid-record`. Interrupted explicit sync rejects, mismatched server CIDs leave writes pending, and failed space deletions appear in `errorSpaces` and `failedDeletions`. Sync no longer reads the entire outbox for each space. Missing spaces are checked directly before local removal; an incomplete listing cannot silently cancel a queued delete.

  Svelte logout with erasure now waits for an opening dataset and removes the selected account's data even before it is ready. Erasure after session closure or without a selected account rejects.

## 0.1.1

### Patch Changes

- b0b49cb: README: link the companion packages on npm.

## 0.1.0

First release, on `@atproto/space` 0.1.0.

- `openSpaces({ did, spaceType })`: one IndexedDB dataset per account and space type, holding any number of spaces, each created with `com.atproto.memberspace.policy` and no members. `eraseSpaces` deletes a dataset from the device.
- Typed records from atcute schemas, keyed by space, author, collection and record key; `batch`; blobs as ordinary lexicon blob refs with their final CID.
- Sync lists spaces with their commit digests and fetches only the ones that changed. A space's policy is checked before it is first used and read again before every write, before a space is deleted, and with every download of a changed space; spaces that are not private are refused.
- Last server write wins per record; the local loser is kept as a conflict copy. Per-space pending and error state.
- `spaceScopes()` for the OAuth scopes, a member-list pass-through, and `@atmo-dev/local-atproto/testing` with an in-memory server.
