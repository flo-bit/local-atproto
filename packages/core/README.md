# @atmo-dev/local-atproto

Local-first private ATProto records in the browser: any number of spaces of one app-defined type per account, each with a member-list policy, saved in IndexedDB first and synced to the account's server.

```sh
pnpm add @atmo-dev/local-atproto
```

```ts
import { openSpaces, spaceScopes } from '@atmo-dev/local-atproto';
import { ComExampleNote } from './lexicons';

const data = await openSpaces({ did, spaceType: 'com.example.notes.page' });
await data.connect({ did, client }); // authenticated atcute client from your OAuth integration

const notes = data.collection(ComExampleNote.mainSchema);
const key = crypto.randomUUID();
await data.batch([
	{ type: 'create-space', key }, // one space per note
	notes.putOp(key, 'self', { title: 'Shopping', text: 'Coffee' })
]);

await notes.list(); // every note in every space, one local read
await notes.put(key, 'self', { title: 'Shopping', text: 'Coffee, milk' });
await data.conflicts.list(); // local versions that lost to a server change
data.getSyncState(); // status, pending counts, errors

spaceScopes({ spaceType: 'com.example.notes.page', collections: ['com.example.note'] });
// the exact OAuth scopes to request
```

- One dataset per account and space type; spaces are created with `com.atproto.memberspace.policy` and no members.
- Typed records from generated atcute schemas, keyed by space, author, collection and record key.
- Offline writes, space creation and deletion; pending work survives reloads and sign-out.
- Sync lists the account's spaces with their commit digests and fetches only the ones that changed: one request per 100 spaces when nothing changed.
- Last server write wins per record; the local loser is kept as a conflict copy.
- Content-addressed blob cache with final CIDs before upload.
- Owner-only by default. [Experimental shared sessions](https://github.com/flo-bit/local-atproto/blob/main/GUIDE.md#experimental-shared-sessions) use `data.joinSpace(uri, { experimental: true, schema })` and a separate `shared.sync({ session })` for verified multi-author reads and offline appends. Requires a private member-list policy published inside the Space.
- Shared-only app? Import `openSharedSpace({ did, spaceType, uri, experimental: true, schema })` and `forgetSharedSpace({ did, spaceType, uri })` from `@atmo-dev/local-atproto/shared`. It uses the same cache and verified sync without importing owner sync, STAR or blob transfers. Accepts atcute lexicons 2 and 3 record schemas; call `close()` on account change.
- `@atmo-dev/local-atproto/testing` exports an in-memory server for owner tests. `@atmo-dev/local-atproto/shared/testing` exports `createSharedFixture` for synthetic `.invalid` viewers only.

The core never performs OAuth or persists credentials. Use [`@svelte-atproto/local`](https://www.npmjs.com/package/@svelte-atproto/local) for Svelte stores and the browser sign-in lifecycle.

Built on `@atproto/space` 0.1.0. Pre-1.0. Local data is unencrypted, and sign-out is not erasure.

See the [guide](https://github.com/flo-bit/local-atproto/blob/main/GUIDE.md) for the API, the sync and conflict model, what an app must publish, and the limits.
