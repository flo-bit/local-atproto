# local-atproto guide

`local-atproto` is a browser database for private ATProto records. One dataset belongs to one account and one application space type, and holds any number of spaces of that type. Everything is written to IndexedDB first and synced to the account's server in the background. Importing the package is SSR-safe; opening a dataset needs IndexedDB.

Contents: [Installation](#installation) · [Open and connect](#open-and-connect) · [Spaces](#spaces) · [Records](#records) · [Batches](#batches) · [Blobs](#blobs) · [Sync](#sync) · [Conflicts](#conflicts) · [Status, events, errors](#status-events-and-errors) · [Scopes](#scopes) · [What an app must publish](#what-an-app-must-publish) · [Sharing](#sharing-what-is-and-is-not-implemented) · [Svelte and OAuth](#svelte-and-oauth) · [Privacy and limits](#privacy-and-limits) · [Protocol version](#protocol-version) · [Testing](#testing) · [Verification against a real server](#verification-against-a-real-server)

## Installation

Not on npm yet. Use the workspace, or packed tarballs (`pnpm pack` in `packages/core` and `packages/svelte`):

```json
{
	"dependencies": {
		"local-atproto": "file:../tarballs/local-atproto-0.1.0.tgz",
		"@svelte-atproto/local": "file:../tarballs/svelte-atproto-local-0.1.0.tgz"
	},
	"pnpm": {
		"overrides": { "local-atproto": "file:../tarballs/local-atproto-0.1.0.tgz" }
	}
}
```

The override is only needed while installing from tarballs: the Svelte package depends on `local-atproto@^0.1.0`, which the registry does not have. No other overrides are needed; the `@atproto/lex-data` override of the alpha is gone.

Peer requirements of `@svelte-atproto/local`: Svelte 5 and `@svelte-atproto/oauth` 0.6.

## Open and connect

```ts
import { openSpaces } from 'local-atproto';

const data = await openSpaces({ did, spaceType: 'com.example.notes.page' }); // no network
await data.connect({ did, client }); // the account's authenticated atcute client
```

- `openSpaces({ did, spaceType, syncDelay?, syncInterval? })` opens the dataset for that account and type. The database name is derived from both; a different account or type is a different database. It neither authenticates nor touches the network, so a remembered account can open its data offline.
- `connect({ did, client })` attaches a client and starts syncing. A client for another DID is refused. The core never sees tokens.
- `disconnect()` stops syncing; the dataset stays open and editable.
- `sync(options?)` runs one full pass now and waits for it. It is also the retry button: it ignores backoff.
- `close()` ends the instance. Data and pending work stay in IndexedDB.
- `data.did`, `data.spaceType`, `data.spaceUri(key)` → `at:space/{did}/{spaceType}/{key}`.

`syncDelay` (default 2000 ms) is the quiet time after a local write before it is sent; under a steady stream of edits a send still happens every five delays. `syncInterval` (default 30000 ms) is the time between full passes while the tab is visible.

## Spaces

Every space the library creates has the policy `{ $type: 'com.atproto.memberspace.policy' }` with no members and every flag at its default (not public, nothing published), and the account as authority. The library never changes a space's policy.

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
	owned: boolean; // authority is this account (always true today)
	state: 'local' | 'synced' | 'pending' | 'error';
	pendingCount: number; // record writes waiting in this space
	error?: { code: SpacesErrorCode; message: string };
	lastSyncedAt?: number;
	createdAt: number; // when it first appeared in this browser
}
```

`local`: created here, not on the server yet. `pending`: on the server, with writes waiting. `error`: the last attempt for this space failed; the others are not affected.

Deleting a space removes its records and conflict copies locally at once and deletes it on the server at the next sync (see [Conflicts](#conflicts) for the one case where that is cancelled). A deleted key can be used again.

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
- Records are keyed by space, **author**, collection and record key. Today the author is always the account.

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

All operations commit in one IndexedDB transaction, or none does. Use it to create a document (space plus first record) without a moment in which an empty space exists, to import many documents, and to delete many spaces. It emits one `changed` event. On the server the operations are still separate requests; a batch is atomic locally, not remotely.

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
- Before a record is sent, its blobs whose bytes are local and not yet on the server are uploaded (`com.atproto.repo.uploadBlob`), then the record. Editing a record does not upload its blobs again. If the server has dropped a blob (unreferenced uploads expire), it is uploaded again.
- The server may detect another MIME type than the browser reported. The record then carries the server's type, with the same CID.
- Downloads go through `com.atproto.space.getBlob` and are checked against the CID and size before they are cached. Up to 32 MiB per blob.
- Nothing is pruned automatically. `prune()` keeps every blob a record or a conflict copy refers to.

## Sync

**Full pass** (on connect, every `syncInterval`, when the tab gets focus or comes online, and on `sync()`):

1. `com.atproto.space.listSpaces` filtered to this account and space type, 100 per page. Each entry carries the commit digest of the account's repo in that space.
2. The digest is compared with the one the dataset holds for the server state it last saw. Equal: no request for that space. Different: the space's repo is fetched (`getRepo`) and verified.
3. Spaces created here are created on the server; spaces deleted here are deleted there; spaces the server no longer lists are removed here.
4. For spaces with pending writes: blobs, then `putRecord` / `deleteRecord` per record.

Spaces are worked on four at a time.

After its own writes the dataset computes the digest the server now has (the commit digest is a hash over the record CIDs, so it can be computed locally) and stores it. Its own writes therefore do not cause a download on the next pass.

**Push pass** (after a local write, debounced by `syncDelay`): only spaces with pending work are touched. Per such space, one `getLatestCommit` to see whether it changed on the server (a pull first if it did), then the writes. No listing.

### Request counts

Measured against the reference PDS (`integration/pds`) and identical against the mock server (`packages/core/tests/scale.test.ts`). Each space holds one record.

| Spaces | Idle full pass | First upload                | Fresh device, first pass | One space changed elsewhere | One edit (push pass) |
| ------ | -------------- | --------------------------- | ------------------------ | --------------------------- | -------------------- |
| 1      | 1              | 3 (1 list, 1 create, 1 put) | 2 (1 list, 1 fetch)      | 2                           | 2                    |
| 50     | 1              | 101 (1 + 50 + 50)           | 51 (1 + 50)              | 2                           | 2                    |
| 500    | 6              | 1001 (1 + 500 + 500)        | 506 (6 + 500)            | 7 (6 + 1)                   | 2                    |

An idle pass is `floor(n / 100) + 1` requests: the server returns a cursor with every full page, so an exact multiple of 100 costs one extra, empty page. Nothing is requested per space. Against the in-process PDS on a loaded laptop, the 500-space upload took about 7 s, the fresh download about 1.5 s and the idle pass about 30 ms; these are not network timings.

Server rate limits to keep in mind (reference PDS defaults): space writes share 5,000 points per hour and 35,000 per day per account, a put costs 2 and a delete 1; blob uploads are limited to 1,000 per day.

### Failures and backoff

- **The pass cannot go on** (offline, sign-in expired, a permission is missing, rate limited, server without Spaces): the pass stops, `getSyncState()` carries the error, and automatic retries back off from 5 s, doubling to 10 minutes, or until the time a rate-limit response names. A success or an explicit `sync()` resets it. Writes made meanwhile are saved and wait.
- **One space fails** (the server refuses a record, a blob is missing, an archive is corrupt, a key is taken by a space with another policy): the error is stored on that space, it backs off on its own (30 s doubling to an hour; an edit in that space or `sync()` retries at once), and the pass continues with the others.
- Nothing local is discarded because of a failure.

### Tabs

One tab syncs at a time: a lease in IndexedDB (30 s, renewed every 5 s), plus a Web Lock where available so that a lease left by a closed tab does not have to run out. Every tab sees every tab's local writes and sync results through `subscribe` with `origin: 'tab'`. The periodic pass is shared: a tab skips it when another tab listed recently.

### What is verified

`getRepo` returns a STAR archive. The reference reader from `@atproto/space` checks its framing, record order and, at the end, that the records match the commit's set hash; the library additionally requires canonical record encoding and that the commit names the requested repo and space. A snapshot is applied only after all of that passed, in one transaction. This shows the archive is complete and consistent. It is **not** proof of authorship: for the account's own data the trust is its authenticated session over HTTPS.

### Safety stop

If the server lists no spaces of the type while the dataset has two or more it synced before, nothing is removed and the pass fails with `remote-missing` (a reset, moved or wrong account must not empty the browser copy). `sync({ acceptRemoteDeletions: true })` goes ahead. Spaces that disappear one by one are removed normally.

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

| Situation                                       | Result                                                                               |
| ----------------------------------------------- | ------------------------------------------------------------------------------------ |
| Edited here and on the server                   | Server version; copy `update` with both values                                       |
| Edited here, deleted on the server              | Record gone; copy `update` with `remote: null`                                       |
| Deleted here, edited on the server              | Server version stays; copy `delete` with `local: null`                               |
| Same change on both sides                       | No conflict                                                                          |
| Different records of one space changed          | No conflict; both are kept                                                           |
| Space deleted on the server, edits waiting here | Space gone; one copy `space-deleted` per waiting record                              |
| Space deleted here, changed on the server since | The delete is dropped and the space stays; copy `space-delete-cancelled` (no values) |
| Same key created on two devices                 | The first to reach the server wins; the other's records become `update` copies       |

Copies are kept until resolved, survive reloads, and keep their blobs cached. To take a losing version back, write `copy.local` with `put` and resolve the copy.

Limits: the server has no compare-and-swap for space records, so between the check and the write there is a short window in which another device's write is overwritten without a copy anywhere. Writes are retried until acknowledged, so a write may be applied twice. No field merging, no CRDT, no history.

## Status, events and errors

```ts
data.getSyncState(); // {
//   status: 'local-only' | 'idle' | 'syncing' | 'error' | 'closed',
//   pendingCount,      record writes + space creates and deletes waiting
//   pendingSpaces, errorSpaces, conflictCount,
//   lastSyncedAt?,     last pass that completed
//   error?             why the whole dataset could not sync
// }

const off = data.subscribe((event) => {
	// { type: 'changed', spaces: string[], origin: 'local' | 'remote' | 'tab' }
	// { type: 'sync-changed' }
	// { type: 'conflict', id, key }
	// { type: 'storage-blocked' | 'storage-closed' }
});
```

`changed.spaces` holds the keys of the spaces whose records or state changed, so an app can re-read only those. Changes from a sync pass are reported together, not one event per space. Say "synced" only when `status` is `idle`, `pendingCount` is 0 and `lastSyncedAt` is set; a connected client alone proves nothing.

`SpacesError.code`:

| Code                      | Meaning                                                           |
| ------------------------- | ----------------------------------------------------------------- |
| `invalid-record`          | Does not match the schema, is too large, or the server refused it |
| `stale-record`            | `expectedRevision` did not match                                  |
| `exists`                  | A space with that key exists                                      |
| `space-missing`           | No such space                                                     |
| `missing-blob`            | A blob's bytes are neither cached nor on the server               |
| `auth-required`           | Not connected, or the session expired                             |
| `permission-required`     | The grant lacks a permission this needs                           |
| `unsupported`             | The server has no Spaces API                                      |
| `unsafe-space`            | Wrong account, or a space with another policy holds the key       |
| `remote-missing`          | The safety stop above                                             |
| `rate-limited`, `network` | Try later                                                         |
| `invalid-snapshot`        | The server sent data that failed verification                     |
| `quota`, `storage-error`  | IndexedDB refused; the write was not saved                        |
| `busy`                    | Another tab is syncing (only from an explicit `sync()`)           |
| `disconnected`, `closed`  | The connection or instance went away                              |
| `not-implemented`         | A sharing seam, see below                                         |

Server messages are never copied into errors or state.

## Scopes

```ts
import { spaceScopes } from 'local-atproto';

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

The design goal is that sharing a document later is only adding members to its space.

**Implemented**

- Spaces are created with the member-list policy from the start, so no policy change is needed later.
- Records and conflict copies are keyed by author as well as collection and key, and every entry and space carries its `authority`.
- `data.members(key)`: `list()`, `put([{ did, read, write }])`, `remove([did])`. Owner-only, online-only (not queued), a direct call to `com.atproto.memberspace.*`. `put` and `remove` need `manage=update`. Checked against the reference PDS.

Adding a member lets that account read and write the space through its own server. **This library will not show the owner what the member wrote, and will not show the member the space at all**, until the parts below exist.

**Not implemented, each rejecting with `not-implemented`**

- `data.writers(key)`: reading other accounts' repos in a space. Needs, per space: a delegation token from the account's server (`getDelegationToken`), exchanged at the authority's server for a space credential bound to a P-256 key the browser holds (`authorizeSpaceSync`); `listWriters` there; and for each writer a `getRepo` from that writer's server with a signed request (`createSpaceSigHeaders`), a fresh KEM exchange against the writer's published `#atproto_kem` key (`encapsulate`) and verification of the commit's MAC (`verifyRepoStar`). All helpers are in `@atproto/space`. Also needs the `read` action in the grant, storage for the credential key, and a per-writer digest in the dataset (today one digest per space).
- `data.joinSpace(uri)`: a space another account owns. Needs the reader above, `listSpaces` without the authority filter (it also lists spaces the account has written to; a member who has not written yet learns of a space only from an invitation), and grants with that authority.
- `createSpace({ key, members })`: accepted in the signature, refused unless `members` is empty. Needs `manage=update` at creation and a queued member change.
- **Invitations**: nothing exists. The protocol's member list holds DIDs; an invitation link is an application feature on top of it (Contrail's Spaces extension has one design, with link verifiers kept in an owner-only space).
- A member's blobs: `blobs.get(ref, { space, author })` takes the author, and refuses any author but the account.
- Published policies and member lists (`publishPolicy`, `publishMembers`), public read or write, and managing-app policies are not used.

## Svelte and OAuth

See [`@svelte-atproto/local`](./packages/svelte/README.md): `createSpacesSession` ties a `@svelte-atproto/oauth/browser` instance to the signed-in account's dataset, and `collectionStore`, `recordStore`, `spacesStore`, `conflictsStore` and `syncStore` are readable stores over it.

OAuth itself (login, callback, refresh, DPoP, logout) stays in the auth package. A signed-in client is not proof of a grant; the server enforces permissions and the dataset reports `permission-required` when one is missing. The dataset never starts a redirect.

## Privacy and limits

- Access-controlled, not end-to-end encrypted: the server operator can read the data.
- IndexedDB is unencrypted and readable by any script of the same origin. Sign-out through the Svelte session hides the data and keeps it; it is not erasure. There is no API to delete a dataset from the browser yet.
- The browser may evict site data, and with it unsynced work.
- No service worker: no sync after the tab closes, and no offline app shell.
- A repo is downloaded and decoded in memory as a whole, up to 64 MiB per space.
- Local `list()` across spaces reads the whole collection. That is fine for thousands of small records; there is no query or paging layer.

## Protocol version

Built on `@atproto/space` **0.1.0** with `@atproto/lex-cbor`, `@atproto/lex-data` and `@atproto/lex-json` 0.1.11, as published; no overrides. atcute provides the HTTP client, record schemas and syntax checks.

Coming from the October 29 alpha, this is what changed on the wire:

|                                                | October 29 alpha                                                      | 0.1.0                                                                          |
| ---------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Space URI                                      | `at://{did}/space/{type}/{key}`                                       | `at:space/{did}/{type}/{key}`                                                  |
| Record URI                                     | `at://{did}/space/{type}/{key}/{author}/{collection}/{rkey}`          | `at:space/{did}/{type}/{key}/{author}/{collection}/{rkey}`                     |
| `createSpace` / `getSpace` output              | `{ uri }`                                                             | `{ space }`                                                                    |
| `listSpaces`                                   | not used                                                              | per space `repoRev`, `data` (commit digest), `spaceRev` for the authority      |
| Repo archive                                   | STAR with the alpha's framing                                         | STAR as `application/vnd.dasl.star`; read with `readRepoStar`, limits built in |
| Member methods                                 | `putMember` / `removeMember`                                          | `putMembers` / `removeMembers` (batches of 100)                                |
| Response authentication for credential readers | `Atproto-Space-Mac` headers                                           | HTTP Message Signatures (`Accept-Signature`); not needed for own-account reads |
| Dependencies                                   | exact alpha pins and an application-root `@atproto/lex-data` override | released ranges, no override                                                   |

**What 0.1.0 changed beyond the November 24 alpha.** The `@atproto/space` code did not change: the published 0.1.0 and `0.0.0-spaces-alpha-20261124235736` tarballs have identical `dist` contents, and differ only in the version, a changelog, and dependencies that are now caret ranges on released packages (`@atproto/crypto` ^0.5.9, `@atproto/lex-schema` ^0.4.0, `@atproto/syntax` ^0.8.0, `@atproto/star` ^0.1.0) in place of exact alpha pins. Around it, between the reference checkout's `permissioned-data` branch (November 25) and the release on `main`: the Lexicons gained only a description (`data` is the SHA-256 digest of the repo's LtHash state); `@atproto/oauth-scopes` 0.6.0 was released with `space:` scopes (its `SpacePermission` constructor takes the authority first, and `listSpacePermissions` is new), with unchanged scope syntax; and the PDS leaves policy and member records out of an imported repo and republishes them, rate-limits `notifyCredentialsRevoked`, and holds back notifications while an authority is taken down or deactivated. None of that changes what this library sends.

One thing found on the way: Vite 8.2.1's dependency pre-bundling breaks the string encoder of `@atcute/cbor` 2.3.8 in the browser (short strings are written twice). The library therefore uses the reference CBOR codec and does not depend on `@atcute/cbor`.

## Testing

`local-atproto/testing` exports `MockPds`, an in-memory server for the Spaces methods the library uses. It writes archives and digests with the reference code, counts requests, and can be made to fail:

```ts
import { MockPds } from 'local-atproto/testing';

const pds = new MockPds();
await data.connect({ did, client: pds.client(did) });
pds.online = false; // or pds.authorized, pds.rateLimit, pds.intercept
await pds.put(data.spaceUri(key), did, 'com.example.note', 'self', value); // "another device"
pds.requests; // { 'com.atproto.space.listSpaces': 1, ... }
```

It has no OAuth, no scope checks and no lexicons. It is test tooling, not a development server.

What the suites cover:

- `packages/core/tests` (Node, fake IndexedDB): local transactions and revisions, batches, account isolation, sync round trips between two devices, request counts for 1, 50 and 500 spaces, every row of the conflict table, failures per dataset and per space, backoff, the safety stop, corrupted archives, blobs, the member pass-through, and the scope strings against `@atproto/oauth-scopes`.
- `packages/svelte/tests`: the stores and the session lifecycle (first sign-in, offline reopening, expiry, sign-out across tabs, account switches).
- `examples/private-notes/e2e` (Chromium, Firefox, WebKit): real IndexedDB, BroadcastChannel and Web Locks; the reference archive reader in each engine; the editor creating one member-list space per note; a conflict taken back in the UI; and a round trip of the real browser OAuth SDK against scripted HTTP.
- `integration/pds`: the same library against the released reference PDS in-process, including the server's permission checks. See its [README](./integration/pds/README.md).

## Verification against a real server

Not done. What is missing is a real OAuth flow: consent for the `space:` scopes, tokens the server issued, and the resolution of the app's space declaration. Two ways to get it, the first without touching anything public:

**A. Local, with Snowglobe** (see `../SNOWGLOBE.md`)

1. Pick a PDS image that contains `@atproto/space` 0.1.0. `ghcr.io/bluesky-social/pds@sha256:56a265473c54e76aa69902f73a6ec6eb44d90b49a40526a725bcf69ec3e22f93` (November 30, present in the local Docker cache) contains `@atproto/pds` 0.6.0 and `@atproto/space` 0.1.0. Whether Snowglobe 0.6 to 0.8 can run that image has not been tried; its own Spaces image alias is older.
2. Add a `snowglobe.yml` and launcher to the example as the Chat and Tasks apps do (`SG_BIND=127.0.0.1`, `SG_ROUTER=off`, a free HTTPS port: only one globe can hold 443, and other apps' globes run on this Mac).
3. Replace the example's `com.example.*` names with ones under the globe's local lexicon authority and publish the record lexicon and the space declaration there (`lexicons.authority`, `lexicons.publish`).
4. Sign in through the browser with a fixture account and check: consent lists the space type by its title; create, edit and delete notes; a second browser profile as the same account receives them; an edit in both produces a conflict copy; a second account sees nothing; `com.atproto.repo.listRecords` and `com.atproto.sync.getBlob` return nothing for the data; reload and sign-out keep pending work.

**B. A production PDS** (needs Florian's approval for each step)

1. Decide the real names. For the notes app: space type `works.atmo.notes.page`, collection `works.atmo.notes.document`.
2. Publish the record lexicon and the space declaration as `com.atproto.lexicon.schema` records in the repository of the DID that will be the authority for `atmo.works`.
3. Add the DNS TXT record `_lexicon.notes.atmo.works` with the value `did=<that DID>` (the authority domain of `works.atmo.notes.*`).
4. Deploy the app, or at least its `oauth-client-metadata.json`, at an HTTPS origin, with the scopes from `spaceScopes()`.
5. With a dedicated test account on a PDS that runs the beta: the checks of A.4, plus a look at the rate-limit headers during a bulk import.
6. Record what was run and against which server in `../SPACES.md`.

**Publishing the packages**: choose the npm names' owners, add a git remote, run `pnpm changeset version`, and `pnpm -r publish`. The tarball override in [Installation](#installation) then goes away. Not done, and not to be done without approval.
