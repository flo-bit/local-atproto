# @svelte-atproto/local

Svelte stores and a browser sign-in lifecycle for [`@atmo-dev/local-atproto`](https://github.com/flo-bit/local-atproto) datasets. Needs Svelte 5 and [`@svelte-atproto/oauth`](https://www.npmjs.com/package/@svelte-atproto/oauth) 0.6.

```sh
pnpm add @atmo-dev/local-atproto @svelte-atproto/local
```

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

Call `session.init()` on mount (it owns `auth.init()`), render the app inside `{#key $session.data}`, and create stores against that dataset:

```ts
import { collectionStore, syncStore } from '@svelte-atproto/local';

const notes = data.collection(ComExampleNote.mainSchema);
const all = collectionStore(notes); // { loading, data, error? }
const sync = syncStore(data); // status, pending counts, errors
```

Sign out with `session.logout()` (or `logout({ erase: true })` to delete the data from this device), not `auth.logout()`.

See the [guide](https://github.com/flo-bit/local-atproto/blob/main/GUIDE.md#svelte-and-oauth) for the session states, all stores, offline sign-in and sign-out.
