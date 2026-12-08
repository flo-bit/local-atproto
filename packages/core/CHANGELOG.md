# @atmo-dev/local-atproto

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
