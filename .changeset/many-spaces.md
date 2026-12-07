---
'@atmo-dev/local-atproto': minor
'@svelte-atproto/local': minor
---

Redesign for many member-list spaces per account on the released Spaces packages (`@atproto/space` 0.1.0).

`openSpaces({ did, spaceType })` replaces `openPersonalData` (and `eraseSpaces` deletes a dataset from the device): one IndexedDB dataset per account and space type holds any number of spaces, each created with `com.atproto.memberspace.policy` and no members. Records are keyed by space, author, collection and record key. Spaces the dataset did not create are used only after their policy was checked to be a private member list. Adds `batch`, conflict copies, per-space pending and error state, `spaceScopes()`, a member-list pass-through, and a sync that lists spaces with their commit digests and fetches only the ones that changed. Blob references are ordinary lexicon blob refs with the final CID from the start.

The personal-space API, its storage and the `@atproto/lex-data` override are removed. Nothing is migrated: the packages were never published.

`@svelte-atproto/local`: `createSpacesSession`, `collectionStore`, `recordStore`, `spacesStore`, `conflictsStore`, `syncStore`; needs `@svelte-atproto/oauth` 0.6.
