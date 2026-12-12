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
- [Experimental shared sessions](./GUIDE.md#experimental-shared-sessions): join a full Space URI, read verified contributions and queue append-only entries offline. Use `@atmo-dev/local-atproto/shared` when you don't need owner sync.
- [`@atmo-dev/local-atproto`](./packages/core/README.md): the framework-neutral core.
- [`@svelte-atproto/local`](./packages/svelte/README.md): Svelte stores and `@svelte-atproto/oauth` integration.
- [atmo notes](https://notes.atmo.works): a real app using the core, one space per page.
- [Private Notes](./examples/private-notes/README.md): a small test fixture for browser and local PDS tests.
- [Development](./docs/development.md): building, tests, and what has been verified.

Pre-1.0. MIT licensed.
