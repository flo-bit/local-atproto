# @svelte-atproto/local

Thin Svelte stores and one browser-OAuth lifecycle helper for private `local-atproto` data. Requires Svelte 5 and `@svelte-atproto/oauth` 0.4.1 or later compatible 0.4.x.

```ts
import { createAtprotoBrowserAuth } from '@svelte-atproto/oauth/browser';
import { createPersonalDataSession } from '@svelte-atproto/local';

export const auth = createAtprotoBrowserAuth({
	origin: 'https://notes.example',
	scope: [
		'atproto',
		'space:com.example.notes.personal?authority=self&skey=main&collection=com.example.note&action=read_self&action=create&action=update&action=delete&manage=create'
	]
});
export const session = createPersonalDataSession({
	auth,
	spaceType: 'com.example.notes.personal'
});
```

Call `session.init()` on mount. It owns `auth.init()`; do not initialize auth separately. Import/factory creation is SSR-safe. `init()` is idempotent in the browser.

Browser OAuth requires a secure context and Web Locks. For full TypeScript checking of the OAuth SDK declarations without `skipLibCheck`, include the ES2024 library types (`PromiseWithResolvers`), alongside DOM types.

The session is readable:

- `signed-out`: no active data; optional `error` reports failed remote logout after local sign-out.
- `opening`: switching/opening the account's database; old values must not be shown.
- `ready`: `data` is the immutable owner-bound instance, usable locally even without valid auth.
- `error`: local opening/initialization failed; `error` is available.
- `closed`: helper was torn down and cannot be reused.

Render the editor in `{#key $session.data}` when ready. Create stores against that instance:

```ts
import { collectionStore, recordStore, syncStore } from '@svelte-atproto/local';
const notes = data.collection(ComExampleNote.mainSchema);
const list = collectionStore(notes); // { loading, data: entries[], error? }
const one = recordStore(notes, id); // { loading, data: entry | undefined, error? }
const sync = syncStore(data); // status, pendingCount, lastSyncedAt?, error?
```

Query stores clear on close/resubscription and suppress stale async results. They do not manage accounts or implement a second sync engine.

## Offline and logout

The integration remembers only an authenticated DID and active/signed-out selection in its own app-scoped localStorage marker. It never reads OAuth SDK storage or persists clients/tokens. No anonymous dataset is opened before the first authenticated selection.

A failed/expired OAuth restoration keeps remembered data locally usable. `isLoggedIn === false` is **not** treated as explicit logout. A new authenticated DID closes the previous instance and opens its separate database. Selection changes and explicit logout propagate to other tabs.

```ts
await flushEditorBuffers(); // your responsibility; keep editor open if this fails
await session.logout(); // hide/close data, retain DB/pending changes, delegate OAuth logout

// On component teardown, instead:
await session.close(); // release resources without forgetting the active selection
```

Use `session.logout()`, not raw `auth.logout()`, for every app sign-out. A signed-out selection prevents automatic cached-data reopening on reload, even if a stale OAuth session remains. A fresh successful authorization callback can reopen it. Failed remote revocation does not undo local sign-out.

OAuth, permission requests, refresh, DPoP and revocation remain in the existing auth package. No general provider adapter framework is included. The core can also be used without Svelte or this helper.

See the [private-data guide](https://github.com/flo-bit/local-atproto/blob/main/PERSONAL_DATA.md) for the experimental protocol, required consumer override, actual Spaces scopes, LWW semantics, and security limits. Local data is unencrypted, and logout does not erase it. Real scoped live browser OAuth remains unverified.
