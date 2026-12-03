# local-atproto

Private ATProto records, saved locally and synchronized through an owner-only personalspace.

Sign in once, then keep reading and editing offline. Each account has its own IndexedDB database. Signing out hides the data without deleting pending changes.

## Packages

- [`local-atproto`](./packages/core/README.md): framework-neutral typed CRUD, blobs, and private Spaces sync.
- [`@svelte-atproto/local`](./packages/svelte/README.md): query/status stores and a small integration with `@svelte-atproto/oauth/browser`.
- [`Private Notes`](./examples/private-notes/README.md): a text-only SvelteKit example with autosaving, offline editing, and retained caches on logout.

```ts
import { openPersonalData } from 'local-atproto';
import { ComExampleNote } from './lexicons';

const data = await openPersonalData({
	did: user.did,
	spaceType: 'com.example.notes.personal'
});
await data.connect({ did: user.did, client: user.client });

const notes = data.collection(ComExampleNote.mainSchema);
await notes.create({ title: 'Shopping', text: 'Coffee' }); // durably saved locally
// Connected foreground instances sync automatically.
```

The DID and app space type are immutable. The space key is always `main`. A previously authenticated app may reopen the same database offline without credentials. OAuth itself stays in the auth package; the core never stores tokens.

There is no anonymous/adoption model, public publication API, memberspace compatibility, or account switching inside a dataset. This is a pre-1.0 API/storage reset: prototype databases and spaces are not migrated.

## Experimental protocol

Targets the October 29, 2026 Spaces alpha, **not a released standard**. Requires `com.atproto.space` endpoints and `com.atproto.personalspace.policy`. It never falls back to public repository writes.

Repo parsing/completeness verification uses the published `@atproto/space` reference package. atcute handles XRPC, schemas, and OAuth integration. A broken upstream alpha dependency currently requires an application-root package override; see the [guide](./PERSONAL_DATA.md#installation).

Automated tests cover mocked OAuth/PDS behavior in Chromium, Firefox, and WebKit. **The reset's live PDS flow and real scoped browser OAuth have not been verified.** The opt-in session-token smoke test is not OAuth verification.

## Guarantees and limits

- Successful local writes have committed to IndexedDB, not necessarily to the server.
- Record-level last-server-write-wins; no field merges or exactly-once guarantee.
- Pending writes survive network/auth failures, disconnects, reloads, and normal logout.
- Attachments are cached locally when added/downloaded; remote attachments download lazily.
- Local data is unencrypted. Logout is not secure erasure, and browser eviction can destroy unsynced work.
- Offline data access does not provide an offline-loadable app shell or closed-tab background sync.

See [the API and lifecycle guide](./PERSONAL_DATA.md), [implementation plan](./PLAN.md), and [development history](./DEVLOG.md).

## Development

```sh
pnpm install
pnpm check
pnpm test:run
pnpm build
pnpm dev # Private Notes at http://127.0.0.1:5173
```

Install browser engines with `pnpm --filter private-notes exec playwright install chromium firefox webkit`.

MIT licensed.
