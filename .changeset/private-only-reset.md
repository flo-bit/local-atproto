---
'local-atproto': minor
'@svelte-atproto/local': minor
---

Reset the unpublished prototype to one purpose: authenticated-first local private records with owner-only personalspace synchronization.

Each database is permanently bound to a DID and app space type (`main` space key). Keep typed CRUD/local CAS, content-addressed blobs, durable pending mutations, verified complete repo refreshes, record-level server LWW, fenced cross-tab leases, and abort/drain behavior.

Remove public publication/outbox APIs and adapters, anonymous editing/adoption, account scopes/rebinding, memberspace compatibility, public Svelte stores, and obsolete example features. No prototype API/storage/space migration or compatibility aliases are provided.

Add thin private Svelte stores and `createPersonalDataSession` for the existing browser OAuth package (0.4.1): remember a non-secret account selection, reopen cached data offline, retain pending changes on explicit logout, and coordinate account changes/sign-out across tabs. Replace Field Notes with Private Notes.

Uses published October 29, 2026 reference Spaces helpers. Independent consumers still need the documented application-root alpha `@atproto/lex-data` override. Real scoped browser OAuth and the reset's live PDS policy flow remain unverified; retained local data is unencrypted.
