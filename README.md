# local-atproto

Private ATProto records in the browser, saved locally first and synced to the account's Spaces: any number of spaces of one app-defined type per account, each with a member-list policy.

The shape it is built for: **one space per document** (a page, a note, a board). A document is private because its space has no members, and sharing it later means adding members to that one space. Nothing moves and no policy changes.

## Packages

- [`@atmo-dev/local-atproto`](./packages/core/README.md): framework-neutral dataset, typed records, blobs, conflict copies, sync, and the OAuth scope helper.
- [`@svelte-atproto/local`](./packages/svelte/README.md): Svelte stores and a small integration with `@svelte-atproto/oauth/browser`.
- [`Private Notes`](./examples/private-notes/README.md): a text-only SvelteKit example, one space per note.

```ts
import { openSpaces, spaceScopes } from '@atmo-dev/local-atproto';
import { ComExampleNote } from './lexicons';

const data = await openSpaces({ did: user.did, spaceType: 'com.example.notes.page' });
await data.connect({ did: user.did, client: user.client });

const notes = data.collection(ComExampleNote.mainSchema);
const key = crypto.randomUUID();
await data.batch([
	{ type: 'create-space', key },
	notes.putOp(key, 'self', { title: 'Shopping', text: 'Coffee' })
]); // saved in IndexedDB; the space and record reach the server at the next sync

const all = await notes.list(); // every note in every space, one local read
```

The [guide](./GUIDE.md) has the whole API, the sync and conflict model, what an app must publish, and the limits.

## Status

Not published to npm, pre-1.0, no git remote. Built on the released `@atproto/space` **0.1.0** (November 30, 2026); no dependency overrides are needed.

What has been run, and what it shows:

| Evidence                                                                                        | What ran                                                                                                                                                                                                                                                                                                                                                                                                                      | What it does not show                                                                                            |
| ----------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| Unit tests (Node, fake IndexedDB)                                                               | The library against an in-memory server that writes archives and digests with the reference `@atproto/space` code                                                                                                                                                                                                                                                                                                             | Anything about a real server                                                                                     |
| Browser tests (Chromium, Firefox, WebKit)                                                       | Real IndexedDB, BroadcastChannel, Web Locks and the reference archive reader in each engine; the example app; a real browser OAuth SDK round trip against scripted HTTP                                                                                                                                                                                                                                                       | A real authorization server or PDS                                                                               |
| Reference PDS, in-process ([`integration/pds`](./integration/pds/README.md))                    | The released `@atproto/pds` 0.6.1 on local ports with throwaway accounts: every request the library makes, request counts, the server's permission checks against the scopes `spaceScopes()` builds, policies changed under the library, and lost answers                                                                                                                                                                     | A real OAuth flow: token verification is replaced and tokens are not issued by the server. No lexicon resolution |
| Real PDS in Docker, real sign-in ([`integration/snowglobe`](./integration/snowglobe/README.md)) | The example app against the released PDS image on a disposable local network: sign-in and consent in Chrome with the `spaceScopes()` grants (checked against the issued token), notes as spaces, an image, a second device, a conflict, a delete, that nothing is public (status codes next to positive controls), that spaces made public by other software get no writes, a forced token refresh, and sign-out with erasure | A production PDS, a refresh on actual token expiry, sign-in by handle, other browsers, lexicons through real DNS |
| A production PDS                                                                                | **Not run.** Needs published lexicons and a test account                                                                                                                                                                                                                                                                                                                                                                      |                                                                                                                  |

## Guarantees and limits

- A resolved write is in IndexedDB, not necessarily on the server.
- Last server write wins per record. The losing local version is kept as a conflict copy. No field merges, no CRDT, no exactly-once delivery.
- Pending writes, space creations and deletions survive reloads, network loss, expired sign-ins and sign-out.
- Owner-only for now: the dataset reads and writes the account's own records in spaces it owns. Member lists can be read and changed; reading what other members write is not implemented (see the guide).
- Private means access-controlled by the server, not end-to-end encrypted. IndexedDB is unencrypted, sign-out is not erasure, and the browser can evict unsynced work.
- No service worker: nothing syncs after the tab closes, and the app shell is not cached for offline starts.

## Development

```sh
pnpm install
pnpm check
pnpm test:run     # unit tests, then the browser suites (port 4173, or E2E_PORT)
pnpm build
pnpm dev          # Private Notes at http://127.0.0.1:5173
```

Browser engines: `pnpm --filter private-notes exec playwright install chromium firefox webkit`. The runs against a real server are separate: [`integration/pds`](./integration/pds/README.md) (in-process) and [`integration/snowglobe`](./integration/snowglobe/README.md) (Docker, real sign-in).

History: [DEVLOG.md](./DEVLOG.md) and [`docs/history`](./docs/history), including the earlier personal-space design this replaced.

MIT licensed.
