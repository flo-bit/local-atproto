---
'local-atproto': minor
'@svelte-atproto/local': minor
---

Redesign for many member-list spaces per account on the released Spaces packages (`@atproto/space` 0.1.0).

`openSpaces({ did, spaceType })` replaces `openPersonalData`: one IndexedDB dataset per account and space type holds any number of spaces, each created with `com.atproto.memberspace.policy` and no members. Records are keyed by space, author, collection and record key. Adds `batch`, conflict copies, per-space pending and error state, `spaceScopes()`, a member-list pass-through, and a sync that lists spaces with their commit digests and fetches only the ones that changed. Blob references are ordinary lexicon blob refs with the final CID from the start.

The personal-space API, its storage and the `@atproto/lex-data` override are removed. Nothing is migrated: the packages were never published.

`@svelte-atproto/local`: `createSpacesSession`, `collectionStore`, `recordStore`, `spacesStore`, `conflictsStore`, `syncStore`; needs `@svelte-atproto/oauth` 0.6.
