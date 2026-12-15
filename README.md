# local-atproto

Private ATProto records in the browser. Saved in IndexedDB first, synced to the account's Spaces: one space per document, each with a member-list policy.

```sh
pnpm add @atmo-dev/local-atproto
pnpm add @svelte-atproto/local # optional: Svelte stores and sign-in lifecycle
```

```ts
import { openSpaces } from '@atmo-dev/local-atproto';
import { ComExampleNote } from './lexicons';

const data = await openSpaces({ did, spaceType: 'com.example.notes.page' });
await data.connect({ did, client }); // authenticated atcute client

const notes = data.collection(ComExampleNote.mainSchema);
const key = crypto.randomUUID();
await data.batch([
	{ type: 'create-space', key },
	notes.putOp(key, 'self', { title: 'Shopping', text: 'Coffee' })
]);
await notes.list(); // every note in every space, one local read
```

- [Guide](./GUIDE.md): the API, sync and conflicts, scopes, what an app must publish, limits.
- [Read-only sharing](./GUIDE.md#read-only-sharing): share a personal Space with `data.members(key).shareReadOnly(did)`. The viewer selects `joinSpace(uri, { authorityOnly: true })` for verified authority records and offline images. No policy change.
- [Small shared Spaces](./GUIDE.md#small-shared-spaces): set `sharedCollections`, then `await data.joinSpace(uri)` on either side. Use the same `notes.list({ space: uri })`, `put`, `delete` and `data.sync()`. Rows include `author`; only your own contributions are editable. A published private policy is required, not a published member list. Check `unconfirmedWriters` for contributions not confirmed by the authority.
- [`@atmo-dev/local-atproto`](./packages/core/README.md): the framework-neutral core.
- [`@svelte-atproto/local`](./packages/svelte/README.md): Svelte stores and `@svelte-atproto/oauth` integration.
- [atmo notes](https://notes.atmo.works): a real app using the core, one space per page.
- [Private Notes](./examples/private-notes/README.md): a small test fixture for browser and local PDS tests.
- [Development](./docs/development.md): building, tests, and what has been verified.

Pre-1.0. MIT licensed.
