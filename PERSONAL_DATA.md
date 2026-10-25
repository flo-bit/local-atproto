# Personal data: local-first records with Spaces sync

This is the experimental personal-data API, **separate from the existing explicit publication outbox**. It targets one owner, one personal space, and multiple devices. It uses ordinary mutable lexicon records and last-server-write-wins, not CRDTs or revision histories.

## Contract

- Reads and writes use IndexedDB. A successful write means **saved locally**, not uploaded.
- Authentication is optional. An anonymous dataset exists before sign-in and survives reloads. After connecting, the selected local account/space is remembered without credentials: cold offline reloads can still read/edit that cache with `local-only` status until a connection is supplied.
- Connecting enables automatic foreground sync: on local saves, reconnect/focus/visibility changes, and every 30 seconds. `sync()` also allows explicit refresh/retry. No service worker, closed-tab sync, or offline app-shell cache is supplied.
- One deterministic space per app/account: `at://{did}/space/{spaceType}/main`. `skey` can select a different personal space.
- Accounts and spaces have independent local datasets and pending operations. Explicit `disconnect()` hides the account dataset, durably selects anonymous data, and stops that instance's sync; it does not erase cached bytes or unsent changes. Reconnect to the same target to restore them.
- Anonymous adoption requires an explicit application confirmation and `{ adoptAnonymous: true }`. Identity-only sign-in must not call this automatically. Adoption copies records/assets and removes the anonymous copies in one transaction. Existing **local** ID collisions reject the entire adoption; remote collisions follow last-server-write-wins.
- A local record and its pending desired state are saved in one transaction. Unsent changes compact by record key. Deletes remain local pending operations until acknowledged.
- The last write accepted by the server wins **per record**, not per field (a title edit can compete with a body edit). This is not device-clock ordering. Old offline edits and delayed retries can overwrite newer remote edits, and an edit can recreate a remotely deleted record. No lossless concurrent-editing or exactly-once guarantee is made.
- There is no public-repo fallback. Unsupported servers, missing permissions, unsafe spaces, and failed requests retain local content and surface sync errors.

The adapter follows the local `98-temp/atproto` permissioned-data branch, not a released Spaces standard. The private-data flow has passed a live smoke test against `https://spaces-alpha.host.bsky.network` using account-password/app-password session authentication. Browser OAuth and its scoped grants still require separate verification before production use.

## Lexicon-driven setup

Use atcute's normal code generator, not handwritten interfaces:

```sh
pnpm add local-atproto @atcute/lexicons
pnpm add -D @atcute/lex-cli
```

```js
// lex.config.js
import { defineLexiconConfig } from '@atcute/lex-cli';
export default defineLexiconConfig({
	generate: { files: ['lexicons/**/*.json'], outdir: 'src/lib/lexicons/' }
});
```

```sh
pnpm exec lex-cli generate
```

Define a record lexicon such as `com.example.note` with required `title` and `text` string properties. Use key `any` if retaining existing UUIDs; use `tid` if TID keys are required. See the real codegen fixture in `packages/core/tests/fixtures/lexicons/` and its generated output. Regenerate it with `pnpm --filter local-atproto lexicons`.

```ts
import { openPersonalData } from 'local-atproto';
import { ComExampleNote } from './lexicons';

// In the browser; imports themselves are SSR-safe.
const data = await openPersonalData({
	namespace: 'com.example.notes',
	spaceType: 'com.example.notes.personal'
});
const notes = data.collection(ComExampleNote.mainSchema);

const id = await notes.create({ title: 'Shopping', text: 'Coffee' });
const entry = await notes.get(id);
if (entry?.valid) {
	// value is inferred from the generated schema. $type is filled automatically.
	await notes.put(
		id,
		{ ...entry.value, text: 'Coffee, milk' },
		{
			expectedRevision: entry.revision
		}
	);
}
await notes.delete(id);
await data.close();
```

`create(value, { id? })` returns the ID; otherwise it generates a TID. Explicit IDs must match the generated schema's key constraint. `put` replaces a record rather than applying a field patch. `get`/`list` return entries with `{ id, revision, pending, valid, value }`. A valid entry's value is inferred automatically. Invalid remote entries use `valid: false`, retain the raw value, and include an error. Local revisions are CAS tokens, **not** remote revisions/CIDs. Sync status `idle` means no pass is running; inspect entry `pending` flags before claiming every edit is remotely saved. Pass `expectedRevision` when saving an editor's previously loaded value; stale writes reject rather than replace incoming changes. This is local concurrency protection, not remote CAS.

Local input is normalized (undefined object properties omitted, non-ATProto values rejected), deep-copied, and validated with the generated atcute schema, including strict modern-blob constraints. Legacy blob input is not supported. Unsupported remote records are retained, not stripped. Replacing/deleting an invalid entry requires an explicit `{ replaceInvalid: true }`. Lexicons allow unknown fields: the app must separately check document-body versions and unknown editor nodes before editing opaque JSON.

## Auth and connection

```ts
import { createAtcutePersonalConnection } from 'local-atproto/spaces';

// Use the authenticated atcute client/DID from @svelte-atproto/oauth/browser.
// After explicit confirmation to associate anonymous drafts with this account:
await data.connect(
	createAtcutePersonalConnection({
		did: user.did,
		client: user.client,
		spaceType: 'com.example.notes.personal'
	}),
	{ adoptAnonymous: true }
);

// Future session restorations normally omit adoptAnonymous.
// connect enables background foreground-app syncing; it does not wait for network success.
await data.sync(); // optional; rejects on error for explicit retry/refresh UI
console.log(data.getSyncState());
await data.disconnect(); // flush/save editor changes first; does not force a remote upload
```

Do not call `disconnect()` simply because OAuth cannot resume offline or a token expires: that is different from explicit user sign-out. The cached selected dataset stays editable without a client, and pending writes resume when you supply a renewed connection. Wire explicit sign-out/account changes to every live instance in the application's auth integration; a different tab's already-issued credentials are not remotely revoked by this library.

Finish saving editor buffers before an account transition. Local APIs reject with `busy` during a transition; operations already saving to the old dataset stay bound to it and can report `disconnected` if the selection changes before they return. Preserve the editor buffer on those errors rather than silently resetting it.

Keep the same `spaceType`/`skey` in `openPersonalData` and the adapter. The core refuses a connection for a different configured space or authority. Credentials/clients are never persisted. Account transitions abort and drain the previous pass before switching; late responses cannot be applied to a new account. Custom adapters must honor abort signals and be bound to immutable identities.

An identity-only OAuth grant is not enough. The current branch needs a covering space grant with read, collection create/update/delete, and space creation management; blob uploads also need MIME grants. An illustrative scope set for the example is:

```ts
[
	'atproto',
	'space:com.example.notes.personal?authority=self&skey=main&collection=com.example.note&action=read&action=create&action=update&action=delete&manage=create',
	'blob:application/json',
	'blob:image/png'
];
```

Declare exact tokens in client metadata and request them progressively through your OAuth integration. `read`, rather than just `read_self`, is needed for the owner member-list safety check. The existing `04-svelte-atproto` OAuth package can pass declared scope strings, but its capability helpers do not yet model space grants; do not infer permission from a client being signed in. Space declarations/published app lexicons and OAuth setup remain application deployment concerns.

The atcute adapter checks member-list read/write policies and an empty member list before uploads. It refuses public, app-managed, or shared spaces, and never silently changes an existing policy. The owner always has access in the simplespace implementation. It remembers provisioning locally and does not automatically recreate a previously provisioned missing space. An empty member list is a point-in-time check, not a lock against the owner changing policies elsewhere.

## Complete-repo synchronization

Each pass acquires a renewable, fenced IndexedDB lease for `(database, namespace, account, space)`, ensures the private personal space, uploads a frozen set of pending records, checks `space.getLatestCommit`, and uses `space.getRepo` when the revision differs. Acknowledgements only clear the exact local revision sent. Edits made during uploads/downloads remain pending for another pass.

The adapter decodes STAR-lite v1, checks profile/version/target identity, canonical framing and record encodings, sorted unique paths, record limits, and the LtHash set digest against the archive commit. A truncated or concurrently inconsistent download is rejected without applying any part of it. Own-account OAuth/HTTPS authenticates the PDS response; this adapter does **not** implement the credential/MAC flow for third-party readers or syncers.

Only a completely received, integrity-checked snapshot is applied, atomically. Clean local records absent from it are deleted; pending local puts/deletes are retained as an overlay. No permanent remote tombstones or extra sync envelope is required. Unknown collections are retained locally but aren't exposed by other collection queries. A disappeared, previously observed remote repo is an error, not an empty snapshot to erase the cache.

Full repo downloads are buffered with a **64 MiB response cap** by default (`maxRepoBytes` on the adapter can change it). Records are limited to **1 MiB encoded**, and the current PDS put endpoint additionally limits the complete JSON request to **1,000,000 bytes**. Large content belongs in blobs. Incremental operation-log sync is deliberately deferred; the oplog is not guaranteed history.

Leases expire after 30 seconds with a 5-second heartbeat. They coordinate tabs sharing the same database and namespace, not other devices, origins, databases or namespaces. Already-dispatched server operations cannot be remotely fenced/cancelled by this lease. Last-server-write-wins still applies after ambiguity or lease loss.

## Blobs and editor integration

```ts
const body = await data.blobs.add(
	new Blob([JSON.stringify({ format: 'atmo.tiptap', version: 1, doc })], {
		type: 'application/json'
	})
);
const image = await data.blobs.add(file);

// Example page lexicon has a document blob and an attachment manifest.
await pages.put(pageId, {
	title,
	document: body,
	attachments: [{ id: attachmentId, blob: image }]
});

const cached = await data.blobs.get(remoteBlobRef, { cachedOnly: true });
const bytes = await data.blobs.get(remoteBlobRef); // fetches privately if uncached
await data.blobs.prefetch([remoteBlobRef]);
```

Local placeholders are accepted in generated blob fields and materialized into real blob refs only in outgoing copies. Private bytes use ordinary `repo.uploadBlob` to stage, then `space.getBlob` to download. Downloaded bytes must match the CID/size before caching. Uploaded local bytes stay cached under their remote CID as well. Local placeholder uploads are repeated on retry because unreferenced PDS uploads can expire; no exactly-once blob guarantee is implied. Blobs must have a MIME type and are capped at **32 MiB**. The same local bytes with a conflicting MIME type are rejected.

Records sync eagerly; blob bytes are lazy. For Atmo, prefetch JSON document bodies before editing/exposing offline-ready pages, then optionally prefetch images. Never initialize a missing/unloaded/unsupported body as an empty document and autosave it. A page with uncached images can be edited offline, but those images are not offline-ready. References in opaque JSON are not inspected: keep all actual attachment blob references in the page record's manifest, and stable relative IDs inside the JSON body. Use authenticated fetch + object URLs, not public CDNs, tokens, or credential-bearing URLs in editor content. Revoking object URLs remains the renderer's responsibility.

Local blobs/cache are retained conservatively; there is no automatic GC in v1. The cache is not encrypted, and sign-out is not secure erasure. Browser eviction or site-data clearing can destroy unsynced work; keep independent backups. A deleted remote record's uncached blobs may no longer be retrievable; last-write-wins resurrection is not a backup guarantee for those bytes.

## Svelte

```ts
import {
	personalCollectionStore,
	personalRecordStore,
	personalSyncStore
} from '@svelte-atproto/local';
const allNotes = personalCollectionStore(notes);
const currentNote = personalRecordStore(notes, id);
const sync = personalSyncStore(data);
```

Query stores expose `{ loading, data, error? }`, react to local and incoming updates, and immediately clear previous-account values on target changes. `personalSyncStore` distinguishes `local-only`, `idle`, `syncing`, `error`, and `closed`. Loading/sync errors do not claim unsynced writes were saved remotely. Framework-neutral consumers can subscribe to `data.subscribe` and requery.

For editor adapters, map an aggregate workspace to **only the pages actually changed by the user**, with local CAS checks. Do not stage a stale whole-workspace snapshot after each keystroke. Incoming query updates must not themselves trigger writes, and dirty editor buffers must be preserved or explicitly reconciled, not silently replaced by a subscription callback. Page tree cycles, subtree trash semantics, sibling ordering and active-page UI state remain app concerns. No multi-record remote atomicity or live multiplayer is promised.

To migrate Atmo's `atmo-editor-v1`, retain UUID keys, stage image bytes and document bodies, preserve manifest IDs, verify all imported records/assets, and keep the original database/backup until migration succeeds. Migration is app-specific and is not run automatically. This change does not modify `17-atmo-works` or migrate existing outbox databases.

## Verification

Unit tests use real IndexedDB transactions via fake-indexeddb, generated atcute schemas, two independent device databases, controlled network races, and actual atcute clients against a mocked PDS/STAR wire profile. They cover LWW, durable retries, cold offline account restoration, scope isolation, local CAS, leases, transaction/quota failure recovery, invalid-content retention, snapshot validation and private blob caching. Browser tests additionally exercise actual persistence and cross-tab notifications/CAS in Chromium, Firefox and WebKit. A separate opt-in test, `packages/core/tests/spaces.integration.test.ts`, has also passed against the live Spaces alpha PDS: anonymous adoption, private JSON/image blob readback, full STAR snapshots, cold offline account reloads, two-device LWW, deletion propagation, public-path non-disclosure, and generated-space cleanup. It uses separate in-memory IndexedDB databases, not two actual browser devices. The test never modifies pre-existing spaces and is skipped by default. Browser OAuth remains unverified.

To rerun with a temporary access token for a dedicated test account (keep credentials out of files and command logs):

```sh
# Supply PERSONAL_TEST_PDS, PERSONAL_TEST_DID and PERSONAL_TEST_ACCESS_JWT via your environment.
PERSONAL_SPACES_TEST=dedicated-test-account pnpm --filter local-atproto exec vitest run tests/spaces.integration.test.ts
```

Only a fresh random private test space is created and removed. Authentication/session creation and token revocation belong to the caller; the test does not persist credentials.
