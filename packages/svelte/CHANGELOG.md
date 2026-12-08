# @svelte-atproto/local

## 0.1.1

### Patch Changes

- b0b49cb: README: link the companion packages on npm.
- Updated dependencies [b0b49cb]
  - @atmo-dev/local-atproto@0.1.1

## 0.1.0

First release.

- `createSpacesSession` ties a `@svelte-atproto/oauth/browser` instance (0.6) to the signed-in account's `@atmo-dev/local-atproto` dataset, with offline reopening, sign-out across tabs and `logout({ erase: true })`.
- Readable stores: `collectionStore`, `recordStore`, `spacesStore`, `conflictsStore`, `syncStore`.
