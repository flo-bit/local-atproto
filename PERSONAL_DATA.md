# Private data guide

`local-atproto` is an owner-bound browser database with automatic private personalspace sync. Importing it is SSR-safe; opening a database requires IndexedDB.

## Installation

```sh
pnpm add local-atproto
# For Svelte and the existing browser OAuth integration:
pnpm add @svelte-atproto/local @svelte-atproto/oauth svelte
```

Packages remain unpublished/pre-1.0. Develop through this workspace or packed local packages until release.

The adapter targets the October 29, 2026 alpha and pins the published packages `@atproto/space` and `@atproto/lex-cbor` to `0.0.0-spaces-alpha-20261029171913`. The alpha dependency graph otherwise selects `@atproto/lex-data@0.0.0`, whose manifest contains an unresolved `workspace:*` dependency. Until fixed upstream, **consumers need this override in their application root** (dependency-level overrides are not inherited):

```json
{
	"pnpm": {
		"overrides": {
			"@atproto/lex-data": "0.0.0-spaces-alpha-20261029171913"
		}
	}
}
```

No source imports from the protocol checkout or custom STAR implementation are required in applications.

## Open and connect

```ts
import { openPersonalData } from 'local-atproto';
import { ComExampleNote } from './lexicons';

const data = await openPersonalData({
	did: user.did,
	spaceType: 'com.example.notes.personal'
});
await data.connect({ did: user.did, client: user.client });
```

The app supplies a DID from successful OAuth on first use. Later, its remembered account may reopen the same dataset offline. `openPersonalData` does not authenticate or contact the network: applications control when cached account data is visible.

One database belongs permanently to `(did, spaceType)`, with remote space `at://{did}/space/{spaceType}/main`. A deterministic, versioned database name and persisted owner metadata enforce that binding. Handles, PDS URLs, credentials, selected accounts, and anonymous scopes are not dataset identities.

- `data.did`, `data.space`: immutable identity getters.
- `connect({ did, client })`: attach that owner's authenticated atcute client and schedule sync. A different DID is rejected. The caller must supply a client for that DID; the core does not inspect OAuth tokens.
- `disconnect()`: abort/drain sync and blob downloads; retain the same locally editable dataset.
- `sync()`: await one foreground pass, or coalesce with the existing pass. Without a connection, rejects with `auth-required`.
- `close()`: terminal; immediately invalidate access, abort/drain network work, close IndexedDB and notifications. Idempotent. It does not delete local data or sign out of OAuth.

A different account needs a different instance/database. Closing A and opening B never copies/rebinds A's records. Prototype databases are ignored, not migrated or automatically deleted.

## Typed collections

Generate an application record schema with atcute, then pass its `mainSchema`:

```ts
const notes = data.collection(ComExampleNote.mainSchema);
const id = await notes.create({ title: 'Shopping', text: 'Coffee' });
const entry = await notes.get(id);
if (entry?.valid) {
	await notes.put(
		id,
		{ ...entry.value, text: 'Coffee, milk' },
		{
			expectedRevision: entry.revision
		}
	);
}
const all = await notes.list();
await notes.delete(id);
```

- `create(value, { id? })` returns a generated TID by default; explicit valid record keys are supported. Duplicate creates fail.
- `get(id)` / `list()` return `{ id, revision, pending, valid, value }`. Queries are local-only. `list()` is sorted by key.
- `put(id, value, options?)` fills `$type`, normalizes/copies lexicon JSON input, validates it, and returns the saved entry.
- `delete(id, options?)` records a durable pending delete; it is not local cache removal.
- `expectedRevision` is local CAS, not a server revision/CID. A stale local editor cannot overwrite a newer local revision accidentally.
- Unsupported remote records are retained as `{ valid: false, value, error }`. Replacing/deleting one requires `replaceInvalid: true`.
- Only blob placeholders are supported. Application-relative IDs are ordinary strings; there are no local DID/URI placeholders.

A successful write means its value and pending mutation committed together to IndexedDB. Subscriber errors do not invalidate saves. Quota/transaction failures reject without a partial record/queue update.

## Blobs

For an application schema with a `document` blob field (the text-only Notes example deliberately omits attachments):

```ts
const document = await data.blobs.add(new Blob(['{"text":"Hello"}'], { type: 'application/json' }));
await notes.create({ title: 'Document', text: '', document });

const cached = await data.blobs.get(document, { cachedOnly: true });
await data.blobs.prefetch([remoteBlobRef]);
const bytes = await data.blobs.get(remoteBlobRef);
```

`add` computes the raw content CID, stores bytes once, and returns a serializable local placeholder. Never put raw nested `Blob`/`File` values in records. Identical bytes with conflicting MIME metadata are rejected.

Pending blobs upload before their records. Outgoing records are materialized into copies; local editor values are not mutated. Acknowledged references and local placeholders address the same cached byte row. CID, size, and MIME checks protect cache insertion; retries may restage uploads because unreferenced PDS uploads can expire.

Remote blobs download lazily through the owner-authenticated private endpoint, after personalspace policy verification. `cachedOnly` returns `undefined` on a miss without network access. `prefetch` explicitly prepares attachments for offline use. No automatic blob GC or public cache-deletion API is provided.

Fixed limits: 1 MiB encoded records, 1,000,000-byte JSON write requests (including envelope), 32 MiB cached blobs, 64 MiB full repos, and 64 KiB archive metadata. Application Lexicons may impose smaller limits. Use blobs for large document bodies.

## Sync behavior

Connected foreground instances coalesce local changes and sync after connection, writes, online/focus/visibility events, every 30 seconds, or explicit `sync()`. There is no service worker or background sync after the tab closes.

A pass verifies/creates only `com.atproto.personalspace.policy`, freezes pending local revisions, uploads their blobs/records, then refreshes from the owner's complete repo. No memberspace migration, member listing, credential/delegation path, or public fallback exists. A previously provisioned space disappearing is an error, never automatic recreation.

A renewable 30-second fenced lease (5-second heartbeat) prevents ordinary cross-tab duplicate dispatch. Acknowledgements apply only to the local revision sent. Newer edits stay pending; the remote revision is invalidated after uploads so retries still refresh.

The reference `readRepoStar` iterator is fully consumed before a snapshot is exposed. Keep target/version/revision/digest checks, canonical-record checks, bounded reads, and final LtHash verification. This verifies archive completeness/integrity, **not an owner signature or third-party authorization**; trust is the owner-authenticated PDS response over OAuth/HTTPS.

Complete snapshots replace clean records atomically and remove clean records missing remotely, while retaining pending overlays. Invalid application-schema content remains visible as invalid entries. A missing never-written repo may be empty only while its space still exists; a previously observed missing repo preserves the cache and errors. A cleared repo must be a complete verified empty snapshot.

Conflict policy is **last server write wins per record**. A delayed offline write may overwrite newer content or recreate a deleted record. No CRDT, device-clock ordering, field merge, multi-record atomicity, historical recovery, or exactly-once guarantee is promised. Ambiguous mutable writes remain pending for LWW retries. An already dispatched request may finish remotely after cancellation/logout.

## Status and errors

`data.getSyncState()` returns `status`, `pendingCount`, optional `lastSyncedAt`, and a safe structured error. `data.subscribe(listener)` emits record/status/storage lifecycle notifications; it returns an unsubscribe function.

| Status       | Meaning                                                    |
| ------------ | ---------------------------------------------------------- |
| `local-only` | No attached session; local reads/edits work                |
| `syncing`    | A pass is running                                          |
| `idle`       | No pass is running; inspect pending count and last success |
| `error`      | Sync failed; local content is retained                     |
| `closed`     | Instance cannot be used                                    |

Pending count includes deletes and cross-tab mutations, but not editor buffers. Say **Synced** only after successful sync with no pending changes, not merely when a client is attached.

`PersonalDataError.code` distinguishes invalid/stale records, missing blobs, auth/permission requirements, unsupported PDSes, unsafe/missing spaces, invalid snapshots, network, quota/storage, lease/busy, disconnected, and closed errors. Arbitrary server messages and credentials are not copied into sync state. Offline/expired auth never discards local content or causes automatic OAuth redirects.

## OAuth and Svelte

Use `@svelte-atproto/oauth/browser` (the implementation in `04-svelte-atproto`, currently published as `0.4.1`) and the [Svelte lifecycle helper](./packages/svelte/README.md). OAuth alone owns login, callback processing, stored sessions, refresh, DPoP, and logout.

Declare exact app-specific permissions in client metadata and the login request. For the example:

```ts
const scope = [
	'atproto',
	'space:com.example.notes.personal?authority=self&skey=main&collection=com.example.note&action=read_self&action=create&action=update&action=delete&manage=create'
];
```

Apps using blobs must additionally declare the MIME grants they actually need, such as `blob:application/json`. The text-only Notes example requests none.

Do not request public `repo:` writes. An identity-only grant cannot sync. The current OAuth capability helpers do not model Spaces permissions: a logged-in client or requested-scope history is not proof of a server grant. Offer explicit login/reauthorization when needed; the PDS enforces permissions.

The Svelte helper stores a versioned, non-secret active/signed-out account marker outside the account database. First-time selection requires a successful auth state; later reopening needs only the remembered DID. Failed/expired session restoration is **not explicit sign-out**. A signed-out marker prevents a leftover OAuth session reopening the cache on reload unless a new successful authorization callback occurs.

All app sign-outs must go through `session.logout()`, after flushing editor buffers. The helper records local sign-out, hides/closes data, notifies other tabs, and delegates OAuth logout. It retains records/blobs. Failed remote revocation leaves the local session signed out and exposes an error. `session.close()` only tears down resources; it does not sign out or forget selection. The example maintains one selected account across tabs, not a multi-account manager.

## Privacy and offline limits

Private means PDS-enforced access control, not end-to-end encryption. IndexedDB is unencrypted and accessible to same-origin scripts. Logout hides cached data; it does not erase it or protect it from someone with browser/device access. Browser site-data clearing/eviction can destroy unsynced work. Explicit local deletion would need a separate workflow and warning; this package does not offer one yet.

Cached-data availability is separate from loading the application offline. A cold offline navigation needs a deployment-specific app-shell cache/service worker, which this example does not install. Tests exercise the loaded browser application and retained IndexedDB, not an installable offline shell.

## Verification and deployment

Unit tests cover local transactions/CAS, account isolation, controlled PDS/STAR behavior, independent device storage, races, leases, quota recovery, invalid records and blobs. Browser tests exercise real persistence, notifications, the reference decoder, the private editor, scope metadata, and mocked auth lifecycle in Chromium/Firefox/WebKit.

**Live scoped browser OAuth and this reset's live policy flow remain unverified.** Publishing/resolving the application's actual Lexicons and configuring reachable HTTPS OAuth client metadata are deployment prerequisites. `com.example.*` are illustrative Lexicons, not deployed production schemas. Verify exact alpha grants against the chosen PDS before production use.

The opt-in `packages/core/tests/spaces.integration.test.ts` uses a dedicated account/session token, a fresh random test `spaceType` with `main`, isolated local device stores, public-path non-disclosure checks, and cleanup restricted to its own space. Enable only with explicit consent:

```sh
PERSONAL_SPACES_TEST=dedicated-test-account \
PERSONAL_TEST_PDS=https://spaces-alpha.host.bsky.network \
PERSONAL_TEST_DID=did:plc:... \
PERSONAL_TEST_ACCESS_JWT=... \
pnpm --filter local-atproto test:run
```

Never print credentials or reuse a production account. A session-token test does not establish that real browser OAuth grants work.
