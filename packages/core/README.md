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
- For read-only sharing, leave the owner in personal mode. After explicit confirmation call `data.members(key).shareReadOnly(did)` on a synced, private member-list Space with hidden membership. This grants access to the **entire Space**. On the other account configure `sharedCollections`, call `data.joinSpace(uri, { authorityOnly: true })` every open and sync. Read the authority's verified records and `data.blobs.get(ref, { space: uri, author: ownerDid })`. This mode verifies read access and repository integrity, not the policy, and cannot contribute. See [the guide](https://github.com/flo-bit/local-atproto/blob/main/GUIDE.md#read-only-sharing).
- Personal by default. For [small shared Spaces](https://github.com/flo-bit/local-atproto/blob/main/GUIDE.md#small-shared-spaces), configure `sharedCollections` and call `data.joinSpace(fullUri)` on each open, including as owner. Use the same collection API, subscriptions, conflicts and `data.sync()`. Verified reads require a published private member-list policy. Members can contribute without publishing the member list. Check `unconfirmedWriters` separately from local pending work. `data.drafts.list()` recovers unsent values after confirmed loss. The library never changes policy.
- `@atmo-dev/local-atproto/testing` exports an in-memory server for owner tests.

The core never performs OAuth or persists credentials. Use [`@svelte-atproto/local`](https://www.npmjs.com/package/@svelte-atproto/local) for Svelte stores and the browser sign-in lifecycle.

Built on `@atproto/space` 0.1.0. Pre-1.0. Local data is unencrypted, and sign-out is not erasure.

See the [guide](https://github.com/flo-bit/local-atproto/blob/main/GUIDE.md) for the API, the sync and conflict model, what an app must publish, and the limits.
