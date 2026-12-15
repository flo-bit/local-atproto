# local-atproto guide

`@atmo-dev/local-atproto` is a browser database for private ATProto records. One dataset belongs to one account and one application space type, and holds any number of spaces of that type. Everything is written to IndexedDB first and synced to the account's server in the background. Importing the package is SSR-safe; opening a dataset needs IndexedDB.

Contents: [Installation](#installation) · [Open and connect](#open-and-connect) · [Spaces](#spaces) · [Records](#records) · [Batches](#batches) · [Blobs](#blobs) · [Sync](#sync) · [Conflicts](#conflicts) · [Status, events, errors](#status-events-and-errors) · [Scopes](#scopes) · [What an app must publish](#what-an-app-must-publish) · [Sharing](#sharing-what-is-and-is-not-implemented) · [Svelte and OAuth](#svelte-and-oauth) · [Privacy and limits](#privacy-and-limits) · [Protocol version](#protocol-version) · [Testing](#testing)

## Installation

```sh
pnpm add @atmo-dev/local-atproto
pnpm add @svelte-atproto/local   # optional, needs Svelte 5 and @svelte-atproto/oauth 0.6
```

## Open and connect

```ts
import { openSpaces } from '@atmo-dev/local-atproto';

const data = await openSpaces({ did, spaceType: 'com.example.notes.page' }); // no network
await data.connect({ did, client }); // the account's authenticated atcute client
```

- `openSpaces({ did, spaceType, syncDelay?, syncInterval? })` opens the dataset for that account and type. The database name is derived from both; a different account or type is a different database. It neither authenticates nor touches the network, so a remembered account can open its data offline.
- `connect({ did, client })` attaches a client and starts syncing. A client for another DID is refused. The core never sees tokens.
- `disconnect()` stops syncing; the dataset stays open and editable.
- `sync(options?)` runs one full pass now and waits for it. It is also the retry button: it ignores per-space and dataset backoff. An interrupted pass rejects with `disconnected` or `closed`. A completed pass can still have per-space errors; inspect `getSyncState()`.
- `close()` ends the instance. Data and pending work stay in IndexedDB.
- `eraseSpaces({ did, spaceType, timeout? })` (a separate export) deletes the dataset from this browser, unsynced changes included, and closes open instances of it in every tab. Nothing on the server is touched. This is what "sign out and remove my data from this device" calls. A tab that holds the data and does not let go (an old build of the app) cannot hang it: after `timeout` (5 s) it rejects with `busy`, and the deletion stays queued until that tab is closed.
- `data.did`, `data.spaceType`, `data.spaceUri(key)` → `at:space/{did}/{spaceType}/{key}`.

`syncDelay` (default 2000 ms) is the quiet time after a local write before it is sent; under a steady stream of edits a send still happens every five delays. `syncInterval` (default 30000 ms) is the time between full passes while the tab is visible.

## Spaces

Every space the library creates has the policy `{ $type: 'com.atproto.memberspace.policy' }` with no members and every flag at its default (not public, nothing published), and the account as authority. The library never changes a space's policy.

**Spaces it did not create are checked before they are used.** The server lists every space of the type, including ones made by another app or another version of this one, and a key created offline may already exist on the server. For each such space the dataset reads the policy (`getSpace`) before it reads anything from it. It accepts only a member-list policy with `publicRead` and `publicWrite` false. Anything else is refused: the space shows `state: 'error'` with `unsafe-space`, its records are not downloaded, and nothing is written to it; local records waiting for it stay pending. Three policy fields do not widen who can read a space and are accepted: `allowedApps` (which apps may read), and `publishPolicy` / `publishMembers` (copies of the policy and member list as records inside the space, visible to its members).

**And read again whenever they may have changed.** Other software with the account's grant for the space type can delete a space and create it again under the same key with another policy, or change a policy in place (which changes no record, so nothing else shows it). So the policy is read again:

- right before every write: the space's state (`getLatestCommit`) and its policy (`getSpace`) are asked together, in parallel, after any uploads and directly before the records go out (and again before each further request of a push longer than one, and after an image had to be uploaded a second time);
- before a space is deleted on the server: a space that is not private (any more) is left untouched and comes back refused, also when it is empty;
- with every download of a space whose content changed on the server, in parallel with the download;
- when the account's repo in a space that had records is missing: the reading tells a space that is gone (`space-missing`) from one deleted and made again empty (synced, or refused if it is public now).

A refusal is stored, also when it comes from another request than the reading, so no other tab writes to the space either; the space stays refused until a later reading accepts it (its retry, an edit in it, or `sync()`). What remains is one round trip: a policy changed between that reading and the write it precedes is not seen. The server has no conditional write that would close it.

```ts
const space = await data.createSpace({ key: crypto.randomUUID() }); // key optional: a TID by default
await data.spaces(); // SpaceInfo[], sorted by key, one local read
await data.getSpace(key); // SpaceInfo | undefined
await data.deleteSpace(key); // permanent, queued
await data.deleteSpaces([key1, key2]); // one local transaction
```

A space is named by its key (a valid record key: letters, digits and `.-_:~`, up to 512 characters) when the account owns it, or by its full URI. Creating works offline; the space is created on the server at the next sync.

```ts
interface SpaceInfo {
	uri: string; // at:space/{authority}/{spaceType}/{key}
	authority: Did;
	key: string;
	owned: boolean; // authority is this account
	shared?: 'new' | 'active' | 'blocked' | 'paused' | 'lost';
	writable?: boolean; // last verified shared grant
	state: 'local' | 'loading' | 'synced' | 'pending' | 'error';
	pendingCount: number; // record writes waiting in this space
	error?: { code: SpacesErrorCode; message: string };
	lastSyncedAt?: number;
	createdAt: number; // when it first appeared in this browser
}
```

`local`: created here, not on the server yet. `loading`: the server lists it, and its records are not downloaded (or its policy not checked) yet. `pending`: on the server, with writes waiting. `error`: the last attempt for this space failed (a refused policy too); the others are not affected. A space in `error` is not `loading`, also when its records were never downloaded. `spaces()` sorts by key, then authority.

Deleting a space removes its records and conflict copies locally at once and deletes it on the server at the next sync (see [Conflicts](#conflicts) for when that is cancelled). Before that, its state and policy are read again; a space whose policy is no longer private is not deleted but comes back refused. A deleted key can be used again once the deletion has synced; until then creating it fails with `exists`.

## Records

Generate a record schema from the lexicon with `@atcute/lex-cli` and pass its `mainSchema`:

```ts
const notes = data.collection(ComExampleNote.mainSchema);

await notes.list(); // every record of the collection in every space, one IndexedDB read
await notes.list({ space: key });
await notes.get(key, 'self');
const saved = await notes.put(key, 'self', { title: 'Shopping', text: 'Coffee' });
await notes.put(key, 'self', value, { expectedRevision: saved.revision });
await notes.create(key, value); // new record key (a TID); fails if { rkey } is taken
await notes.delete(key, 'self');
```

```ts
type Entry<T> = {
	space: string; // space URI
	key: string; // space key
	authority: Did;
	author: Did; // whose repo in the space the record is in
	rkey: string;
	revision: number; // local compare-and-set token
	pending: boolean; // not acknowledged by the server yet
	cid?: string; // CID of the server version this row is based on
} & ({ valid: true; value: T } | { valid: false; value: unknown; error: string });
```

- A write fills in `$type`, copies and validates the value against the schema, commits it to IndexedDB, and returns. Values outside the lexicon data model (floats, `undefined` in arrays, `Blob`s, class instances) are refused.
- Writing to the same record again replaces the one pending row; writes do not queue up. Writing the value that is already there changes nothing.
- `expectedRevision` is a local guard for editors: the write fails with `stale-record` unless the stored revision is that one (`0` means "must not exist").
- A record the server holds that does not match the schema is returned as `{ valid: false, value }` and is protected: replacing or deleting it needs `{ replaceInvalid: true }`.
- Records of collections the app never asks about stay on the server untouched.
- Records are keyed by space, **author**, collection and record key. Reads can name another author. Writes always target the account. `list()` sorts by space key, authority, record key, author.
- `put` returns the row as it was committed. An acknowledgement from the server, or a pull that brings the same value, does not change `revision`; only a different value does.

Size: a record may be at most 1 MiB in its CBOR encoding and its `putRecord` request at most 1,000,000 bytes of JSON. Larger values are refused at `put` with `invalid-record`. Put large bodies in blobs.

## Batches

```ts
await data.batch([
	{ type: 'create-space', key },
	notes.putOp(key, 'self', value), // validated like put()
	notes.deleteOp(otherKey, 'self'),
	{ type: 'delete-space', key: oldKey }
]);
```

Record operations must be built with `putOp` / `deleteOp` on the same open dataset that receives the batch. Drop queued operations on account changes or reopening; operations from another instance fail with `invalid-record`. These builders are required: they carry the schema validation, and a hand-written `{ type: 'put', … }` is refused with `invalid-record`. The operations they return are frozen, value included, so what was validated is what is written; changing one throws a `TypeError`. All operations commit in one IndexedDB transaction, or none does. Use it to create a document (space plus first record) without a moment in which an empty space exists, to import many documents, and to delete many spaces. It emits one `changed` event. Atomicity is local. Different spaces use separate requests. Even in one space, size limits, the 200-write limit or a throttled blob upload can split a batch into several commits. Other devices can see a partial result until the remaining writes succeed.

## Blobs

```ts
const image = await data.blobs.add(file); // { $type: 'blob', ref: { $link }, mimeType, size }
await notes.put(key, 'self', { ...value, image });

await data.blobs.get(image, { space: key }); // cache, else download and cache
await data.blobs.get(image, { cachedOnly: true }); // never the network; undefined on a miss
await data.blobs.prefetch(refs, { space: key });
await data.blobs.prune(); // drop cached bytes nothing refers to, older than a day
```

- `add` stores the bytes once per dataset and returns an ordinary lexicon blob reference. Its CID is the raw SHA-256 CID of the bytes (`bafkrei…`), so it is final before anything is uploaded and can be written into content right away. There is no placeholder type.
- Before a record is sent, its blobs whose bytes are local and not yet on the server are uploaded (`com.atproto.repo.uploadBlob`), then the record. Editing a record does not upload its blobs again. If the server has dropped a blob (unreferenced uploads expire) or holds it under another MIME type, it is uploaded again.
- Uploads have their own server limit (1,000 a day on the reference PDS). When it is reached, only records that need a new upload wait: their space shows `error.code: 'rate-limited'`, no further upload is tried until the time the server named, and everything else keeps syncing.
- The server may detect another MIME type than the browser reported. The record then carries the server's type, with the same CID.
- Downloads go through `com.atproto.space.getBlob` and are checked against the CID and size before they are cached. Up to 32 MiB per blob.
- Nothing is pruned automatically. `prune()` keeps every blob a record or a conflict copy refers to.

## Sync

**Full pass** (on connect, every `syncInterval`, when the tab gets focus or comes online, and on `sync()`):

1. `com.atproto.space.listSpaces` filtered to this account and space type, 100 per page. Each entry carries the commit digest of the account's repo in that space.
2. The digest is compared with the one the dataset holds for the server state it last saw. Equal: no request for that space. Different: the space's repo is fetched (`getRepo`) and verified, and its policy read alongside (`getSpace`). A space seen for the first time has its policy checked first, before anything is fetched.
3. Spaces created here are created on the server; spaces deleted here are deleted there; spaces missing from the listing are removed here only after `getSpace` confirms they are gone.
4. For spaces with pending writes: blobs are uploaded; then the space's current state and its policy are asked again, together (`getLatestCommit` and `getSpace` in parallel), and the space is pulled if it moved; then the writes go out, one record as `putRecord` / `deleteRecord`, several as one `com.atproto.space.applyWrites` commit (up to 200 per request). Before each request the CID of what it carries is noted on the record, computed locally with the server's codec; see [Conflicts](#conflicts) for why.

Spaces are worked on four at a time, alongside one paginated listing. Confirmed spaces can load and emit `changed` events while later pages are still arriving. `spaceCount` is the number known so far; `loadingSpaces === 0` does not mean discovery finished. Use the pass status or await `sync()` for completion. An interrupted or malformed listing fails the pass without reconciling omissions or advancing the successful sync time; verified progress remains local. A valid-looking but incomplete final page cannot be detected from pagination alone: see [Safety stop](#safety-stop).

`data.prioritize([openKey, ...visibleKeys])` synchronously replaces this instance's preferences, most important first. Pass owned space **keys**, not URIs (`invalid-record` for invalid keys); duplicates count once. Call before `connect()` or during a pass. `data.prioritize([])` clears the hint. The next free worker prefers eligible queued keys; running requests aren't cancelled, completion order isn't guaranteed, and the rest of the finite queue still runs. This does not start a pass, override backoff, persist preferences or direct another tab's sync.

During discovery, workers can also try up to four distinct uncached, unlisted preferred keys per full pass. Each direct read checks the owned space and policy, gets the latest commit, and verifies any fetched archive against that digest before caching. It never creates a space on the server. An unsuccessful speculative lookup isn't evidence of deletion; a subsequently listed key gets normal sync and error handling. Dataset failures such as rate limits still stop the pass. A successful early read generally costs one extra `getLatestCommit`; absent hints can cost a policy lookup each pass until cleared. Cached keys wait for their page, preserving idle request counts.

After its own writes the dataset computes the digest the server now has (the commit digest is a hash over the record CIDs, so it can be computed locally) and stores it. Its own writes therefore do not cause a download on the next pass.

**Push pass** (after a local write, debounced by `syncDelay`): only spaces with pending work are touched. Per such space: uploads, then `getLatestCommit` and `getSpace` together to see whether it changed on the server and is still private (a pull first if it changed), then the writes. No listing.

The order matters because the server has no compare-and-swap for space records: "did it change?" is asked after the slow part (uploads) and directly before the write or the space deletion, never taken from a listing that may be a minute old. See [Conflicts](#conflicts) for what remains.

### Request counts

Measured against the reference PDS (`integration/pds`) and identical against the mock server (`packages/core/tests/scale.test.ts`). Each space holds one record.

| Spaces | Idle full pass | First upload                | Fresh device, first pass            | One space changed elsewhere   | One edit (push pass) |
| ------ | -------------- | --------------------------- | ----------------------------------- | ----------------------------- | -------------------- |
| 1      | 1              | 3 (1 list, 1 create, 1 put) | 3 (1 list, 1 policy check, 1 fetch) | 3 (1 list, 1 policy, 1 fetch) | 3                    |
| 50     | 1              | 101 (1 + 50 + 50)           | 101 (1 + 50 + 50)                   | 3                             | 3                    |
| 500    | 6              | 1001 (1 + 500 + 500)        | 1006 (6 + 500 + 500)                | 8 (6 + 1 + 1)                 | 3                    |

Without speculative reads, an idle pass is `floor(n / 100) + 1` requests: the server returns a cursor with every full page, so an exact multiple of 100 costs one extra, empty page. Nothing is requested per space. An edit costs 3 requests in 2 round trips: `getLatestCommit` and `getSpace` in parallel, then the write. (Debounced: a steady stream of typing is one push every few seconds, not one per keystroke.) The first upload of a new space with no images skips the two reads: the space was created a moment before by the same pass. With images it does not, because uploads take time. A full pass that finds an edit waiting costs one request more than a push pass would (the listing). The policy check doubles a new device's first pass, and 1006 requests are a third of the reference server's limit of 3,000 per five minutes per address. A changed space's policy is read in parallel with its download, so it costs a request but no waiting. Against the in-process PDS on a loaded laptop, the 500-space upload took about 15 s, the fresh download about 4.5 s and the idle pass about 60 ms; these are not network timings.

While a new device loads, `getSyncState()` has `spaceCount` and `loadingSpaces`, and each space is `loading` until its records are there. A space that was refused or failed is counted in `errorSpaces` instead, so a progress line like "Loading 3 of 5" ends.

Server rate limits to keep in mind (reference PDS defaults): space writes share 5,000 points per hour and 35,000 per day per account (a create 3, an update 2, a delete 1; creating a space is free); blob uploads are limited to 1,000 per day; all requests from one address to 3,000 per five minutes, so a first upload of about 1,500 spaces runs into that and resumes after the wait. Progress is kept per space: an interrupted pass does not redo what it finished.

### Failures and backoff

- **The pass cannot go on** (offline, sign-in expired, a permission is missing, rate limited, server without Spaces): the pass stops, `getSyncState()` carries the error, and automatic retries back off from 5 s, doubling to 10 minutes, or until the time a rate-limit response names (measured against the server's clock when it sends one, and never more than a day). A success or an explicit `sync()` resets it. Writes made meanwhile are saved and wait. A device clock set back does not stall the schedule.
- **One space fails** (the server refuses a record, a blob is missing, an archive is corrupt, a key is taken by a space with another policy): the error is stored on that space, it backs off on its own (30 s doubling to an hour; an edit in that space or `sync()` retries at once). A space whose problem went away by itself (the server is back where this browser last saw it, the record that waited for an upload was deleted) leaves the error at the next full pass, and the pass continues with the others.
- Nothing local is discarded because of a failure.

### Tabs

One tab syncs at a time: a lease in IndexedDB (30 s, renewed every 5 s and by every write of the pass, so a throttled background tab keeps it while it makes progress), plus a Web Lock where available so that a lease left by a closed tab does not have to run out. Every tab sees every tab's local writes and sync results through `subscribe` with `origin: 'tab'`. The periodic pass is shared: a tab skips it when another tab listed recently.

### What is verified

`getRepo` returns a STAR archive. The reference reader from `@atproto/space` checks its framing, record order and, at the end, that the records match the commit's set hash; the library additionally requires canonical record encoding and that the commit names the requested repo and space. A snapshot is applied only after all of that passed, in one transaction. This shows the archive is complete and consistent. It is **not** proof of authorship: for the account's own data the trust is its authenticated session over HTTPS.

### Safety stop

If the server lists no spaces of the type while the dataset has two or more it synced before, nothing is removed and the pass fails with `remote-missing` (a reset, moved or wrong account must not empty the browser copy). `sync({ acceptRemoteDeletions: true })` bypasses this stop, not the individual checks. Even on a nonempty listing, each missing space gets a direct `getSpace` lookup. If it still exists, local records stay in place and the space reports `invalid-snapshot` or a policy error. Pending local deletes still check the space’s state and policy and attempt deletion when safe; a listing alone never clears them.

## Conflicts

Last server write wins per record, and the local loser is kept.

Each row remembers the CID of the server version it is based on. Before a space's pending writes are sent, the dataset checks whether that space changed on the server since it last saw it, and pulls first if so. When a pulled record no longer matches the base of a pending local version, the server version becomes the record and the local version is stored as a conflict copy.

```ts
await data.conflicts.list(); // oldest first; { space: key } for one space
await data.conflicts.resolve(id); // discard a copy once the app has dealt with it

interface ConflictCopy {
	id: string;
	space: string;
	key: string;
	authority: Did;
	author: Did;
	collection: Nsid;
	rkey: string;
	kind: 'update' | 'delete' | 'space-deleted' | 'space-delete-cancelled';
	local: Record<string, unknown> | null; // the losing local version; null = it was a delete
	remote: Record<string, unknown> | null; // what the server had; null = deleted there
	at: number;
}
```

| Situation                                                 | Result                                                                                                                                                                                |
| --------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Edited here and on the server                             | Server version; copy `update` with both values                                                                                                                                        |
| Edited here, deleted on the server                        | Record gone; copy `update` with `remote: null`                                                                                                                                        |
| Deleted here, edited on the server                        | Server version stays; copy `delete` with `local: null`                                                                                                                                |
| Same change on both sides                                 | No conflict                                                                                                                                                                           |
| Different records of one space changed                    | No conflict; both are kept                                                                                                                                                            |
| Space deleted on the server, edits waiting here           | Space gone; one copy `space-deleted` per waiting record                                                                                                                               |
| Space deleted here, changed on the server since           | The delete is dropped, the space comes back with the server's content; copy `space-delete-cancelled` (no values). If its policy is no longer private, it comes back refused and empty |
| Record deleted here while its first upload was on its way | The delete follows as soon as the upload is acknowledged (or, if the answer was lost, found on the server); no conflict                                                               |
| Sent, the answer lost, edited again here meanwhile        | The server's version is recognised as this browser's own write; the newer edit goes on top; no conflict                                                                               |
| Same key created on two devices                           | The first to reach the server wins; the other's records become `update` copies                                                                                                        |

Copies are kept until resolved, survive reloads, and keep their blobs cached. To take a losing version back, write `copy.local` with `put` and resolve the copy.

Limits: the server has no compare-and-swap for space records, so one request's round trip remains between the last check and the write, in which another device's write is overwritten without a copy anywhere. Uploads, the rest of the pass and the other records of the space are outside that window: uploads come first, the check is made per space right before its write or deletion, and each `applyWrites` request is one commit. That request fails as a whole, and is redone against the new state, when it creates a record that appeared in that moment or updates one that vanished. If the redo meets another such change, the space shows `error.code: 'conflict'` and is tried again at its next retry (an edit in it, or `sync()`, retries at once). Writes are retried until acknowledged, so a write may be applied twice. An answer lost on the way back (a dropped connection, a proxy error, a reload) is not mistaken for another device's change: each record notes the CID of what it sent, and a pull that finds exactly that on the server counts as the acknowledgement. No field merging, no CRDT, no history.

The "changed on the server" check for deleting a space looks at the account's own records in it. Personal deletion does not check other writers. The library refuses `deleteSpace` on a joined Space; use `forgetSpace` for local erasure.

## Status, events and errors

```ts
data.getSyncState(); // {
//   status: 'local-only' | 'idle' | 'syncing' | 'error' | 'closed',
//   pendingCount,      record writes + space creates and deletes waiting
//   pendingSpaces, errorSpaces, failedDeletions, conflictCount,
//   spaceCount, loadingSpaces,   spaces in the dataset, and how many are not downloaded yet (errors not counted)
//   lastSyncedAt?,     last pass that completed
//   error?             why the whole dataset could not sync
// }

const off = data.subscribe((event) => {
	// { type: 'changed', spaces: SpaceRef[], origin: 'local' | 'remote' | 'tab' }   SpaceRef = { uri, authority, key }
	// { type: 'sync-changed' }
	// { type: 'conflict', id, space: SpaceRef }
	// { type: 'storage-blocked' | 'storage-closed' }
});
```

`changed.spaces` names the spaces whose records or state changed, so an app can re-read only those. Spaces are named by URI and authority as well as key, because two authorities can use the same key once shared spaces exist. `storage-closed` is delivered when the database is closed under the instance (deleted by `eraseSpaces`, upgraded by another tab, or closed by the browser); the instance is closed after it. Changes from a sync pass are reported together, not one event per space. Say "synced" only when `status` is `idle`, `pendingCount`, `errorSpaces` and `loadingSpaces` are all zero and `lastSyncedAt` is set. `errorSpaces` includes failed deletions, even though deleted spaces stay hidden from `spaces()` and `getSpace()`. `failedDeletions` identifies each by URI, authority and key, with its `error`; call `sync()` to retry.

`SpacesError.code`:

| Code                      | Meaning                                                                                                   |
| ------------------------- | --------------------------------------------------------------------------------------------------------- |
| `invalid-record`          | Does not match the schema, is too large, or the server refused it                                         |
| `stale-record`            | `expectedRevision` did not match                                                                          |
| `exists`                  | A space with that key exists                                                                              |
| `conflict`                | On a space: it changed on the server while its writes were sent; they are sent again                      |
| `space-missing`           | No such space                                                                                             |
| `missing-blob`            | A blob's bytes are neither cached nor on the server                                                       |
| `auth-required`           | Not connected, or the session expired                                                                     |
| `permission-required`     | The grant lacks a permission this needs                                                                   |
| `unsupported`             | The server has no Spaces API                                                                              |
| `unsafe-space`            | Wrong account, or the space is public or has another kind of policy                                       |
| `remote-missing`          | The safety stop above                                                                                     |
| `rate-limited`, `network` | Try later. On a space: the upload limit holds back its images                                             |
| `invalid-snapshot`        | The server sent data that failed verification                                                             |
| `quota`, `storage-error`  | IndexedDB refused; the write was not saved                                                                |
| `busy`                    | Another tab is syncing (from an explicit `sync()`), or holds the data `eraseSpaces()` was asked to delete |
| `disconnected`, `closed`  | The connection or instance went away                                                                      |
| `access-unconfirmed`      | Shared access was not confirmed; the view is hidden                                                       |
| `access-lost`             | Shared access was revoked; check `data.drafts.list()` for recoverable unsent work                         |
| `resource-limit`          | A shared sync budget was exceeded. No partial pull was installed                                          |
| `not-implemented`         | A sharing seam, see below                                                                                 |

Server messages are never copied into errors or state.

## Scopes

```ts
import { spaceScopes } from '@atmo-dev/local-atproto';

spaceScopes({
	spaceType: 'com.example.notes.page',
	collections: ['com.example.note'],
	blobs: ['image/*'], // optional
	manage: ['create', 'delete'] // the default; add 'update' to change members
});
// [ 'atproto',
//   'space:com.example.notes.page?collection=com.example.note&action=read_self&action=create&action=update&action=delete&manage=create&manage=delete',
//   'blob:image/*' ]
```

Use the result both as the OAuth client metadata's `scope` and in the login request. What each part allows:

- `read_self`: read the account's own repo in its spaces, list them, read a space's policy and member list.
- `create`, `update`, `delete` with `collection`: write those collections.
- `manage=create` / `manage=delete`: create and delete spaces. `manage=update`: add and remove members.
- `blob:`: upload those MIME types. Blobs in spaces are uploaded like any other blob, so they need this.

`authority=self` and `skey=*` are the defaults of the scope syntax and are left out. The strings are in the normal form `@atproto/oauth-scopes` 0.6.0 prints, tested against that package, and accepted by the reference PDS's permission checks (`integration/pds`). No `repo:` scope is involved: nothing is written to the public repository.

## What an app must publish

1. **A record lexicon** per collection.
2. **A space declaration** for the space type, listing those collections:

   ```json
   {
   	"lexicon": 1,
   	"id": "com.example.notes.page",
   	"defs": {
   		"main": {
   			"type": "space",
   			"key": "any",
   			"title": "Note",
   			"collections": ["com.example.note"]
   		}
   	}
   }
   ```

   `title` (up to 64 characters) is what the consent screen shows instead of the NSID.

3. Both as `com.atproto.lexicon.schema` records (record key = the NSID) in the repository of the DID named by the `_lexicon` DNS TXT record of the namespace's authority domain.
4. **OAuth client metadata** at a reachable HTTPS URL whose `scope` contains the strings from `spaceScopes()`.

Without a resolvable space declaration, sign-in fails before the password screen with `invalid_scope: Unable to retrieve space declarations`, also in local development. `com.example.*` names cannot be published by anyone.

The server does not validate records against app lexicons today (`validationStatus: 'unknown'`); the library validates on write.

## Sharing: what is and is not implemented

Personal usage and `spaceScopes()` are unchanged. Explicitly joined Spaces use the same local records, outbox, conflicts, subscriptions and `data.sync()` as personal Spaces.

**Implemented**

- Spaces are created with the member-list policy from the start, so no policy change is needed later.
- Records and conflict copies are keyed by author as well as collection and key, and every entry and space carries its `authority`.
- `data.members(key)`: `list()`, `put([{ did, read, write }])`, `remove([did])`. Owner-only, online-only (not queued), a direct call to `com.atproto.memberspace.*`; every failure is a rejected promise. `put` and `remove` need `manage=update`. Checked against the reference PDS.
- Events, stores and sort orders carry the authority (and `recordStore` takes an `author`), so a space of another account with the same key cannot be confused with an owned one.

### Read-only sharing

For one existing page in its own Space, the owner stays in personal mode. After explicit confirmation, on a synced page:

```ts
await data.members(key).shareReadOnly(recipientDid);
// Later: await data.members(key).remove([recipientDid]);
```

This checks the current owner policy is a private member list with hidden membership and sets the recipient's grant to read, not write. The grant covers **all records and blobs in the Space**, not just selected collections. This never updates the policy: replacing an unpublished policy is not an atomic patch. The policy check and member change also cannot be atomic. Keep personal scopes, adding `update` to `manage` for the owner. For readers add `space:com.example.notes.page?authority=*&collection=com.example.note&action=read` to metadata and login, narrowing the authority where possible. No public repo permissions or recipient upload grants are needed to view a page.

```ts
const data = await openSpaces({ did, spaceType, sharedCollections: ['com.example.note'] });
await data.joinSpace(uri, { authorityOnly: true }); // full URI on every open, including offline
await data.connect({ did, client }); // omit connect and sync when reopening offline
await data.sync();
const info = await data.getSpace(uri);
if (info?.shared === 'active') {
	const author = info.authority;
	const entry = await data.collection(ComExampleNote.mainSchema).get(uri, 'self', { author });
	// Use the full blob reference from this entry, not a CID placeholder:
	// await data.blobs.get(ref, { space: uri, author });
}
```

This mode verifies the Space credential and authority's MAC-authenticated repository directly. It does **not** establish that the policy is private, that the viewer is a named member or that other authors can be trusted. It reads no other repositories and never sends writes. Forget the joined copy before switching modes. Use `data.getSyncState().personal` for counts and failed deletions excluding joined rows.

Download or prefetch images online to use them offline. On each miss the library obtains fresh authorization and checks size (up to 32 MiB) and raw CID before caching. Bytes are scoped to viewer, full URI and authority. Even cache hits require a matching reference in the current visible projection. `cachedOnly` skips downloads. An offline reader cannot detect removal. A blocked copy is hidden; confirmed loss or `forgetSpace` purges the bytes. Close on sign-out, discard UI results and object URLs on changes, and use `eraseSpaces` for device erasure. Other copies cannot be recalled.

### Small shared Spaces

Use a **private memberspace** whose owner deliberately set `publishPolicy: true` to make the policy readable inside the Space. The member list can stay private. The library never changes either setting. A read credential alone does not prove write access. If the owner also publishes members, sync verifies your member record and respects a read-only grant. Otherwise `writable` can be absent: an intended contributor can try a write, but the authority might not list it.

```ts
const data = await openSpaces({ did, spaceType, sharedCollections: ['com.example.note'] });
const notes = data.collection(ComExampleNote.mainSchema);
await data.joinSpace(uri); // also for the owner; local selection, never an invitation or grant
await data.connect({ did, client });
await data.sync();
const info = await data.getSpace(uri);
if (info?.error) throw new Error(info.error.code);
if (info?.shared === 'active' && info.writable !== false) {
	const mine = await notes.create(uri, { title: 'Tea', text: 'Bring the kettle' });
	await notes.put(uri, mine.rkey, { title: 'Tea', text: 'Bring cups too' });
}
await data.sync();
const current = await data.getSpace(uri);
if (current?.unconfirmedWriters?.includes(did)) console.log('Not confirmed by the authority');
const rows = await notes.list({ space: uri }); // entry.author identifies each contribution
```

- **Setup:** for example, use `createSpace(session, { spaceType, skey, policy: { $type: 'com.atproto.memberspace.policy', publishPolicy: true } })` from `@atmo-dev/contrail-spaces/consumer` to create a separate Space deliberately. Add members as above. Request `read` for shared reads and `create`, `update`, `delete` for the intended writes, with named collections and authority. The [fixture](integration/pds/sandbox/shared-config.mjs) explicitly requests all four actions (omitting `action` is their canonical form) and `authority=*`; narrow where possible. Only the owner needs management. Use a normal atcute `Client` with the viewer's own OAuth handler. Optional `connect({ did, client, fetch })` takes an **anonymous** transport for DID resolution and signed reads, never an OAuth handler.
- **Selection:** remember each full URI per viewer. Call `joinSpace(uri)` on every new instance, including an offline reopen. Finish pending personal edits and resolve conflicts before selecting an owned Space. Use the same `sharedCollections` across tabs. Joining with a changed set fences older tabs and forces a refetch. Removed collections leave the shared projection and recoverable unsent values move to local drafts. Nonselected personal collections in an owned Space are hidden while joined, not synchronized as shared data. `createSpacesSession` accepts it too. Read another author's row with `notes.get(uri, rkey, { author })`. `put`, `delete` and batch writes always target your repo. Two authors can use the same key. `data.writers(uri)` lists verified repositories, not members.
- **Sync:** inspect `getSpace(uri).error` after a pass. `shared` starts `new` and becomes `active` on a verified pull. Local edits then work offline. `writable` reflects the last verified grant, not permission to skip rechecking it. Refresh and reconnect use the same sync loop. Network and login failures retain data. The app supplies any offline shell. Close on sign-out or account switch; reconnect the same dataset on same-DID client replacement.
- **Contribution status:** `entry.pending` concerns your own outbox. Own-PDS read-back can clear it even when a notification is refused. Check `info.unconfirmedWriters` and `syncState.unconfirmedSpaces` too. Affected Spaces stay `pending` or show an error. These are repository heads, not per-record receipts. A later authorized write can make **the entire current repo** discoverable, including earlier unlisted values. Review your own repo before consenting to resume. No automatic replay to force discovery.
- **Access:** fresh authority `SpaceDeleted` or `AccountNotAuthorized` means `lost`. Owner removal through `members()` also erases the affected same-origin copy where database enumeration is available. `SpaceNotFound` or an unverifiable policy means `blocked`: hide without deleting. Clear displayed data on invalidation and discard outstanding UI reads. Read refresh continues with `paused` drafts. Only after user confirmation call `data.sync({ resumePending: uri })`. Offline devices cannot detect removal, and an unobserved revoke/regrant with the same grant is indistinguishable. Requests already submitted cannot be recalled.
- **Recovery:** confirmed loss removes synchronized records, queued deletes, conflicts and the send queue. Only the viewer's own unsent values and local conflict edits survive as separate, local-only drafts. Uncertain values carry `possiblySent: true`; acknowledged content and remote bases are excluded. After a network failure the next verified own-repo read reconciles delivery before retrying. Explicitly read `const drafts = await data.drafts.list()` for this account and Space type, export e.g. `JSON.stringify(drafts)`, and erase individually with `await data.drafts.discard(id)`. They persist across close and rejoin until discarded, forgotten, device erase or browser eviction. Neither rejoining nor resuming pending writes restores them. `data.forgetSpace(uri)` erases a stored joined copy **including pending work and recovery drafts** even before selection on a fresh instance, not membership or server records. An owner's records can be rediscovered by personal sync.
- **Completeness:** `listWriters` is discovery, not a signed exhaustive set. For other writers, only a verified head matching the listed revision and digest is installed. An omission retains the previous projection without marking work pending. A newer unlisted head keeps the confirmed projection and flags the discrepancy. An explicit `repoRemoved` withdraws that other writer's projection and checkpoint, not their records on their PDS. Unknown omitted writers cannot be detected. There is no global point-in-time snapshot or proof another client saw a write.
- **Verification:** each refresh checks the published policy with a fresh record MAC. A matching directory checkpoint skips another writer's unchanged archive. The viewer's own repo is checked directly. `listRepoOps` authenticates each page's commit, not the log: sync checks ordered revisions, path transitions, final value CIDs and the complete resulting LtHash, including unselected collections. A gap, inconsistent log or unsupported method falls back once to a fully drained MAC-verified STAR. Selected previous CIDs are also checked in the install transaction; mismatch aborts and requests a fresh pull next time. Checkpoints and all selected changes commit together. Network failures, regressing heads and invalid replacements leave the prior projection intact.
- **Bounds:** one shared Space staged at a time per pass, writers sequentially. Per Space including write read-backs: 2,048 transport requests, 64 MiB combined repository, directory and policy bodies, 100,000 archive records plus operations combined. Individual limits: 32 MiB STAR, 8 MiB operation page, 1 MiB directory or policy response. Follow up to 100 directory pages of 100; after 100 operation pages of 50 try a full replacement instead. These bound work and in-memory staging, not exact heap usage. `resource-limit` stops the pass for that Space without installing a partial pull. Completed writes are not rolled back. No contributor blob transfer, public or managed policy, invitations, general feeds, CRDT or server-side compare-and-swap. See [measurements](integration/pds/README.md).
- **Upgrade:** close older builds. IndexedDB v4 adds a separate recovery store and preserves existing personal and unified records, conflicts and pending work. Older versions cannot open the upgraded database. BroadcastChannel is required for shared selection.

**Still out of scope**

- Deleting a space with members does not look at what they wrote (see [Conflicts](#conflicts)).
- `createSpace({ key, members })`: accepted in the signature, refused unless `members` is empty. Needs `manage=update` at creation and a queued member change.
- **Invitations**: nothing exists. The protocol's member list holds DIDs; an invitation link is an application feature on top of it (Contrail's Spaces extension has one design, with link verifiers kept in an owner-only space).
- Blob transfer in multi-writer mode. Only personal and authority-only views support blobs.
- The owner API does not publish policies or member lists. Shared sessions do not support public read/write, managing-app or group policies.

## Svelte and OAuth

`@svelte-atproto/local` ties a `@svelte-atproto/oauth/browser` instance to the signed-in account's dataset and has readable stores over it. Needs Svelte 5 and `@svelte-atproto/oauth` 0.6.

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

### Sign-in, offline, sign-out

The session remembers only the account's DID and whether it is signed in, in its own localStorage entry per app and space type. It never reads the OAuth SDK's storage and holds no tokens. No dataset is opened before the first successful sign-in.

A sign-in that could not be restored (offline, expired) keeps the remembered account's data open and editable; `isLoggedIn === false` is not treated as sign-out. Another account signing in closes the previous dataset and opens its own. Both propagate to other tabs.

```ts
await flushEditorBuffers(); // yours to do; stay on the page if it fails
await session.logout(); // hide and close the data, keep it and its pending changes, then OAuth logout
await session.logout({ erase: true }); // the same, and delete the data from this device (unsynced changes too)

await session.close(); // on teardown: release resources, stay signed in
```

Use `session.logout()` for every sign-out, not `auth.logout()`. After it, a reload does not reopen the data even if an old OAuth session is still around; a fresh sign-in does. A failed remote revocation does not undo the local sign-out.

OAuth itself (login, callback, refresh, DPoP, revocation) stays in `@svelte-atproto/oauth`. The session uses the active account only; it is not an account switcher. A signed-in client is not proof of a grant; the server enforces permissions and the dataset reports `permission-required` when one is missing. The dataset never starts a redirect.

## Privacy and limits

- Access-controlled, not end-to-end encrypted: the server operator can read the data.
- IndexedDB is unencrypted and readable by any script of the same origin. Sign-out through the Svelte session hides the data and keeps it; that is not erasure. `eraseSpaces()` (or `session.logout({ erase: true })`) deletes the dataset from the browser; it cannot undo what backups or the server hold. Erasing during session opening targets the account this tab is opening. Await logout before calling `close()` and handle rejection: a closed session or one without a selected account cannot erase a dataset.
- The browser may evict site data, and with it unsynced work.
- No service worker: no sync after the tab closes, and no offline app shell.
- A repo is downloaded and decoded in memory as a whole, up to 64 MiB per space.
- Local `list()` across spaces reads the whole collection. That is fine for thousands of small records; there is no query or paging layer.

## Protocol version

Built on `@atproto/space` **0.1.0** with `@atproto/lex-cbor`, `@atproto/lex-data` and `@atproto/lex-json` 0.1.11, as published; no overrides. atcute provides the HTTP client, record schemas and syntax checks.

One thing found on the way: `rolldown` 1.2.3 (the bundler inside Vite 8.2.1) miscompiles the string encoder of `@atcute/cbor` 2.3.x for browsers: it drops a `return`, so every ASCII string of 1 to 1023 characters is written twice. That happens in the dev server's dependency pre-bundling and in production builds alike; Node is not affected, and rolldown 1.2.4 and later are correct. This repository is now on Vite 8.4 (rolldown 1.3). Owner sync uses the reference CBOR codec regardless. The experimental shared adapter uses `@atcute/cbor` through Groups; use a fixed bundler. To check an app: `encode('a').length` must be 2 in the built bundle.

## Testing

`@atmo-dev/local-atproto/testing` exports `MockPds`, an in-memory server for the Spaces methods the library uses. It writes archives and digests with the reference code, counts requests, and can be made to fail:

```ts
import { MockPds } from '@atmo-dev/local-atproto/testing';

const pds = new MockPds();
await data.connect({ did, client: pds.client(did) });
pds.online = false; // or pds.authorized, pds.rateLimit, pds.intercept
await pds.put(data.spaceUri(key), did, 'com.example.note', 'self', value); // "another device"
pds.requests; // { 'com.atproto.space.listSpaces': 1, ... }
```

It has no OAuth, no scope checks and no lexicons. It is test tooling, not a development server.

For shared coverage see the [two-PDS fixture](integration/pds/README.md). The personal mock does not issue Space credentials.

What the test suites cover and what has been verified against real servers: [docs/development.md](./docs/development.md).
