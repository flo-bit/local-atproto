# @svelte-atproto/local

Svelte stores and a browser sign-in lifecycle for [`@atmo-dev/local-atproto`](https://github.com/flo-bit/local-atproto) datasets. Needs Svelte 5 and `@svelte-atproto/oauth` 0.6.

```ts
import { createAtprotoBrowserAuth } from '@svelte-atproto/oauth/browser';
import { createSpacesSession } from '@svelte-atproto/local';
import { spaceScopes } from '@atmo-dev/local-atproto';

const spaceType = 'com.example.notes.page';
export const auth = createAtprotoBrowserAuth({
	origin: 'https://notes.example',
	scope: spaceScopes({ spaceType, collections: ['com.example.note'] })
});
export const session = createSpacesSession({ auth, spaceType });
```

Call `session.init()` on mount. It owns `auth.init()`; do not initialize auth separately. Creating the session is SSR-safe, and `init()` is idempotent in the browser. `syncDelay` and `syncInterval` are passed on to `openSpaces`.

Browser OAuth needs a secure context and Web Locks. To typecheck the OAuth SDK's declarations without `skipLibCheck`, include ES2024 library types alongside DOM.

The session is a readable store:

- `signed-out`: no data is open. `error` is set when remote sign-out failed after the local one.
- `opening`: the account's dataset is being opened; show nothing from the previous one.
- `ready`: `data` is the account's `Spaces` instance. It works locally also without a valid sign-in.
- `error`: opening failed.
- `closed`: the session was torn down.

Render the app inside `{#key $session.data}` and create stores against that instance:

```ts
import {
	collectionStore,
	recordStore,
	spacesStore,
	conflictsStore,
	syncStore
} from '@svelte-atproto/local';

const notes = data.collection(ComExampleNote.mainSchema);
const all = collectionStore(notes); // every record of the collection, in all spaces
const inOne = collectionStore(notes, { space: key });
const one = recordStore(notes, key, 'self'); // { author } for another writer's record
const spaces = spacesStore(data); // SpaceInfo[] with pending and error state
const copies = conflictsStore(data, { space: key }); // conflict copies, all or one space's
const sync = syncStore(data); // status, pending counts, errors
```

The query stores hold `{ loading, data, error? }`. They reload when a space they cover changes, in this tab, another tab, or through sync; a store scoped to one space ignores the others. They empty themselves when the dataset closes and drop late results.

## Sign-in, offline, sign-out

The session remembers only the account's DID and whether it is signed in, in its own localStorage entry per app and space type. It never reads the OAuth SDK's storage and holds no tokens. No dataset is opened before the first successful sign-in.

A sign-in that could not be restored (offline, expired) keeps the remembered account's data open and editable; `isLoggedIn === false` is not treated as sign-out. Another account signing in closes the previous dataset and opens its own. Both propagate to other tabs.

```ts
await flushEditorBuffers(); // yours to do; stay on the page if it fails
await session.logout(); // hide and close the data, keep it and its pending changes, then OAuth logout
await session.logout({ erase: true }); // the same, and delete the data from this device (unsynced changes too)

await session.close(); // on teardown: release resources, stay signed in
```

Use `session.logout()` for every sign-out, not `auth.logout()`. After it, a reload does not reopen the data even if an old OAuth session is still around; a fresh sign-in does. A failed remote revocation does not undo the local sign-out.

Login, permission requests, refresh, DPoP and revocation stay in `@svelte-atproto/oauth`. The session uses the active account only; it is not an account switcher.

See the [guide](https://github.com/flo-bit/local-atproto/blob/main/GUIDE.md) for the data API, scopes, the conflict model and the limits. Local data is unencrypted and sign-out does not erase it. Verified with real sign-in against a local PDS; not yet against a production server.
