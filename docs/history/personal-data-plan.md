# Private, local-first records — implementation plan

**Historical.** This was the plan for the owner-only personal-space design (October 2026, one `com.atproto.personalspace.policy` space per account and app, October 29 alpha). It was replaced on December 3, 2026 by many member-list spaces per account on `@atproto/space` 0.1.0; the current design is in the [guide](../../GUIDE.md). Links below to `PERSONAL_DATA.md` refer to the guide of that time. The earlier public-outbox plan is the [publication plan](./publication-plan.md).

## 1. The one thing this package does

> Sign in once, then read and edit your own private ATProto records locally. Sync them across devices when authenticated and connected.

The package is a browser-local database with automatic owner-only Spaces synchronization. It is not an OAuth implementation, public publication engine, generic synchronization framework, or collaborative database.

### Product decisions

- Authentication is required before creating a dataset for the first time. No anonymous records or later adoption.
- Each database and open instance is permanently bound to one account DID and one app-specific personalspace.
- Different accounts have different databases. An instance never changes owners.
- The example has one active account at a time; it is not an account manager.
- Previously opened account data remains editable offline without a working OAuth session.
- Explicit logout hides/closes the active dataset but retains its database and pending changes.
- Only `com.atproto.personalspace.policy` is supported. No memberspace compatibility, member lists, or policy migration.
- Only private records are supported. Remove public publication rather than relocate it to a subexport in this version.
- No backward API, storage, database-name, or existing-space compatibility is required. No aliases, migrations, or dual implementations.

### Primary use case

A private notes/bookmarks/document app: sign in, create typed records and attachments, edit offline, reopen the app offline, and resume sync later on the same or another device.

### Explicitly out of scope

- Public repo writes, publish buttons, immutable publication snapshots, and public viewers.
- Anonymous datasets, account adoption, account rebinding, and moving records between accounts.
- Shared/public/managed spaces, invitations, member management, and third-party repo reads.
- Space credentials, delegation tokens, client attestations, KEM/MAC handling, and authority hosting.
- CRDTs, field-level merges, multi-record remote transactions, historical versions, and exactly-once delivery.
- A generic storage backend, pluggable publisher/transport framework, account-migration tooling, or archive import/export UI.
- Service workers, closed-tab background sync, an offline app-shell implementation, encryption at rest, and automatic cache garbage collection.
- A public database-deletion API or account-cache management UI. They can be added for a demonstrated use case; normal logout does not require them.

## 2. Package and dependency boundaries

Keep the current monorepo and two small packages. Do not create another project for the removed publication feature now; Git preserves it.

| Component                                         | Responsibility                                                                                    |
| ------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `local-atproto`                                   | Owner-bound IndexedDB records/blobs, pending writes, private Spaces sync, events/status           |
| `@svelte-atproto/local`                           | Thin collection/record/sync stores and one small browser-OAuth lifecycle integration              |
| `@svelte-atproto/oauth` from `04-svelte-atproto/` | Login, callbacks, session persistence, token refresh, logout, authenticated client                |
| Published `@atproto/space`                        | STAR repo parsing, path/order validation, CID calculation, final LtHash completeness verification |
| Published `@atproto/lex-cbor`                     | Reference-value encoding and canonical-record verification                                        |
| atcute                                            | Authenticated XRPC transport, generated application schemas, syntax checks, CID/JSON bridging     |

The framework-neutral core must not import Svelte, the OAuth package, OAuth SDK storage, or SvelteKit environment modules. Credentials never enter its database or BroadcastChannel messages.

Use the published reference release, not filesystem imports from `98-temp/atproto`:

- `@atproto/space@0.0.0-spaces-alpha-20261029171913`.
- `@atproto/lex-cbor@0.0.0-spaces-alpha-20261029171913`.
- Retain the matching `@atproto/lex-data` root override while the published `0.0.0` manifest contains an unresolved `workspace:*` dependency. Document that consumers need a root override too; a library's overrides are not inherited.
- Verify the resolved graph rather than overriding every transitive dependency. Keep independent fixture hashing in devDependencies.

The original example resolved OAuth `0.3.0`. The reset uses published `@svelte-atproto/oauth@0.4.1`, matching the inspected `04-svelte-atproto/svelte-atproto-oauth` implementation, with aligned atcute dependencies. No runtime file dependency on that checkout was introduced.

## 3. A deliberately small core API

Keep the established personal-data terminology where useful, but do not preserve obsolete signatures or constructors.

```ts
import { openPersonalData } from 'local-atproto';
import { ComExampleNote } from './lexicons';

// On the first visit, did comes from successful OAuth.
// Offline on later visits, it comes from the integration's remembered account.
const data = await openPersonalData({
	did,
	spaceType: 'com.example.notes.personal'
});

// Attach a working session. This can only name data.did.
await data.connect({ did, client });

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

await data.sync(); // optional explicit retry/refresh; errors are observable
await data.disconnect(); // stop network sync; local data remains usable
await data.close(); // stop/drain work, close storage, invalidate the instance
```

### Core surface

- `openPersonalData({ did, spaceType })`: returns a local, owner-bound instance. Opening itself does not perform OAuth or require network access.
- Read-only `did` and `space` identity on the instance.
- `connect({ did, client })`, `disconnect()`, `sync()`, `close()`.
- `collection(generatedSchema)` with `get`, `list`, `create`, `put`, and `delete`.
- `blobs.add`, `blobs.get`, and `blobs.prefetch`.
- `getSyncState()` and `subscribe()`.
- Necessary public types and one data-error class; do not export constructors, storage internals, protocol helpers, or transport interfaces just for extensibility.

Remove `namespace`, user-selectable `skey`, public database-name overrides, clock/ID hooks, generic connection factories, and configuration switches that exist only for tests or hypothetical consumers. The app's `spaceType` identifies its dataset; `skey` is fixed to `main`. Test-only storage injection/isolation belongs in internal test helpers, not the public API.

`connect` validates the supplied DID against the immutable owner and captures the supplied authenticated client. The app/OAuth integration is trusted to supply the client belonging to that DID; do not build another token/session verifier. The PDS remains the authorization enforcement point. Do not use a mutable global client that can later retarget another account.

### Collection semantics

- A successful write means committed locally, not uploaded.
- Normalize/deep-copy input and validate it using the generated atcute record schema. Fill `$type` from the collection.
- Record keys must satisfy the schema; generate TIDs by default and allow explicit valid keys.
- Keep local revision/CAS tokens. They are not server revisions or CIDs.
- Remote records that do not match the app's current schema remain stored and are returned as invalid entries. Do not silently discard them.
- Retain explicit opt-in before replacing/deleting an invalid entry.
- Queries read IndexedDB only. No hidden appview/network lookup on ordinary record reads.

### Status and errors

Keep one synchronization state, not parallel booleans that disagree:

- `local-only`: no attached connection; reads/writes still work.
- `syncing`: a pass is running.
- `idle`: no pass is running, with `pendingCount` and last successful sync time.
- `error`: a sync attempt failed; local content remains available.
- `closed`: the instance is no longer usable.

`pendingCount` counts unsynced record mutations, including deletes. Editor buffers are the application's responsibility. `idle` alone is not proof of being synced. The UI may say **Synced** only after successful synchronization with no pending changes.

Errors distinguish at least invalid content, stale local writes, missing local blobs, missing auth/permissions, unsupported PDS, unsafe/missing space, invalid snapshot, network failure, quota/storage failure, busy/lease loss, and closed instances. Do not retain publication-only errors or persist arbitrary server messages/credentials.

## 4. Database identity and storage

### Identity

Derive a deterministic database name from a fixed package/version prefix plus `(spaceType, did)`, using an unambiguous encoding. Use DIDs, never handles or PDS URLs. PDS migration must not change local database identity.

The remote space is always:

```text
at://{did}/space/{spaceType}/main
```

Store and verify the owner/space metadata when opening the database. A mismatched database must fail closed; do not trust its name alone. A new storage prefix/schema starts clean and does not inspect, migrate, or delete prototype databases.

### Minimal schema

With ownership at database level, remove namespace/account/scope columns and scoped compound keys from every row.

| Store      | Contents                                                                                                                    |
| ---------- | --------------------------------------------------------------------------------------------------------------------------- |
| `metadata` | Owner/space/schema identity, local revision sequence, remote revision, provisioning/seen-remote flags, renewable sync lease |
| `records`  | Key `(collection, rkey)`, value, local revision, dirty flag, pending-delete marker                                          |
| `blobs`    | Content-addressed bytes and MIME metadata                                                                                   |

Create only indexes that actual queries use, such as collection lookup and pending records. IndexedDB keys cannot be booleans: use an indexed numeric `dirty` flag (`0`/`1`) if indexing pending records.

Retain an atomic transaction helper that aborts/drains failures and maps quota/storage errors. Record changes and their dirty state must commit together. Applying a full snapshot and its remote revision must also be atomic.

No `preferences`, anonymous scope, selected account, workspace, publication attempt, intent, or publication-checkpoint stores in the data database. The small remembered-account marker belongs to the auth integration, outside the account database.

### Blob simplification

Compute the raw blob CID locally and use it as the asset-store key. Both local placeholders and acknowledged remote references resolve to that same content-addressed row. This avoids separate SHA-key/CID copies and upload-alias bookkeeping.

- `blobs.add` stores bytes and returns a serializable local-blob placeholder, not an arbitrary nested `Blob`.
- Only blob placeholders remain. Delete local DID/URI placeholders and their materialization support.
- Materialize outgoing records into copies; never mutate local editor values during upload.
- Verify upload/download CID, size, and MIME expectations before accepting/cache-writing results.
- Keep a single-MIME-type policy for identical bytes within a dataset; reject conflicting metadata.
- Blob bytes download lazily; `prefetch` supports deliberate offline availability.
- Re-upload unreferenced staged blobs as needed on retry; do not assume an earlier staging upload stays valid forever.
- No automatic GC in this version. Closing or logging out does not erase bytes.

Keep fixed, documented limits: 1 MiB encoded records, the reference PDS's 1,000,000-byte JSON write request limit, 32 MiB blobs, 64 MiB full repo downloads, and the existing 64 KiB metadata cap. Avoid exposing tuning knobs until a real application needs them. Large document bodies belong in blobs.

## 5. Synchronization contract

### Remote policy and endpoints

Use `com.atproto.space` lifecycle/read/write methods and ordinary `com.atproto.repo.uploadBlob` for blob staging. All reads are the authenticated owner's own space repo over OAuth/HTTPS; no space-credential path or public fallback.

`readRepoStar` verifies archive integrity/completeness, not the owner's signature or authority. Trust the owner-authenticated PDS response over OAuth/HTTPS; do not describe the reference reader as an authentication mechanism. Private means PDS-enforced access control, not end-to-end encryption.

On initial provisioning, create only:

```json
{ "policy": { "$type": "com.atproto.personalspace.policy" } }
```

Include the configured `spaceType` and fixed `skey: main` in the actual request. Verify returned identity and policy before uploads. If another device wins creation, re-read and verify its result. Refuse every other policy without modifying it.

Remember successful provisioning. Do not silently recreate a previously provisioned space that disappears; preserve the local cache and surface an error.

### One sync pass

1. Acquire a fenced, renewable lease for this database. If busy, retain local work and retry on a later foreground trigger.
2. Verify/create the owner-only personalspace as above.
3. Freeze the pending record revisions for this pass.
4. Upload referenced local blobs and issue the pending record puts/deletes.
5. Acknowledge only the exact local revisions sent. Concurrent edits stay pending.
6. Invalidate the cached remote revision after successful uploads, so a retry/unchanged commit cannot skip required refreshes.
7. Read the owner's latest commit. Download the full repo when its revision differs or a local upload requires refresh.
8. Use `readRepoStar` and fully consume its iterator before trusting completeness. Retain target/revision/digest-shape checks, canonical-record validation, and bounded downloads. Dispose readers on success and failure.
9. Atomically replace clean local records from the complete snapshot, removing records absent remotely. Overlay/retain pending local changes.
10. Update sync state only after durable application. Release the lease in `finally`.

A missing never-written repo can be empty only after confirming the space still exists. A previously observed repo disappearing is an error, not permission to erase the cache. A cleared repo arrives as a complete verified empty snapshot, which may remove clean records.

### Scheduling and guarantees

- Coalesce local-write triggers; allow only one pass per instance.
- Trigger foreground sync on connect, local changes, network reconnection, focus/visibility, a fixed periodic interval, and explicit `sync()`.
- Keep a renewable 30-second lease with a 5-second heartbeat and transactional fencing. Timers reduce overlap; they do not replace durable checks.
- Disconnect/close invalidates the current connection generation and aborts/drains its work. Late responses cannot acknowledge newer writes or reach another instance/account.
- Do not hold an IndexedDB transaction open across a network request.
- Last server write wins per record. There is no field merge, device-clock ordering, historical recovery, or exactly-once promise. A delayed offline put may overwrite/recreate newer/deleted remote content.
- Failed/ambiguous mutable puts/deletes remain pending and may be retried under that LWW contract. Do not reintroduce the public outbox's intent/reconciliation state machine.
- An already-dispatched server request can finish after cancellation; logout is not guaranteed remote cancellation.

Use one lexicon-aware record-equality helper where needed, not ad hoc key-order-sensitive JSON comparisons or a custom canonical JSON serializer.

## 6. Authentication and offline lifecycle

### Ownership of auth

Use `createAtprotoBrowserAuth` from `04-svelte-atproto/svelte-atproto-oauth`. OAuth continues to own sessions, DPoP, refresh, callbacks, and revocation. The data library receives only an authenticated client and DID.

Do not read the OAuth SDK's private storage keys or copy credentials into a separate cache. The OAuth package may persist its own credentials according to its documented browser security model; this plan does not change that.

### Small Svelte integration

Add one focused `createPersonalDataSession({ auth, spaceType })` helper to `@svelte-atproto/local`, alongside the query/sync stores. It accepts the existing browser-auth instance; it is not a general auth-provider framework and must not instantiate another OAuth client.

Target shape:

```ts
import { createAtprotoBrowserAuth } from '@svelte-atproto/oauth/browser';
import { createPersonalDataSession } from '@svelte-atproto/local';

export const auth = createAtprotoBrowserAuth({/* app metadata and private scopes */});
export const session = createPersonalDataSession({ auth, spaceType });

// One initialization owner: this replaces a separate auth.init() in the layout.
await session.init();
// session is readable: signed-out / opening / ready-with-data / error.
// Local/connected/sync state belongs to its data instance, not a second sync model.

await flushEditorBuffers(); // application responsibility; abort logout if this fails
await session.logout(); // hides/closes data, retains its DB, delegates auth logout
await session.close(); // component/app teardown, not explicit logout
```

The exact TypeScript names can be refined during implementation, but keep this one integration boundary and one initialization owner. Use the OAuth package as a declared peer where its public types are referenced; keep runtime auth logic in `04`.

### Remembered account

The integration stores only a small versioned, non-secret selection marker keyed by app/space identity: last authenticated DID, active/signed-out selection, and a generation identifier for invalidating stale async work. No list of account databases or account picker is needed.

Only a successful authenticated session may establish the initial remembered DID. An arbitrary typed handle, failed OAuth callback, or URL parameter must not create the initial dataset. Later offline reopening can use the remembered DID without valid credentials.

The current OAuth user store clears its DID/client on unsuccessful session restoration. Consequently **`isLoggedIn === false` is not an explicit logout signal**. In particular, do not implement `if (!isLoggedIn) closeAndForgetEverything()`.

| Event                                        | Required behavior                                                                            |
| -------------------------------------------- | -------------------------------------------------------------------------------------------- |
| First visit, no remembered account           | Show sign-in; no anonymous editable dataset                                                  |
| Successful sign-in as A                      | Open A's database, remember A, attach A's client                                             |
| Reload, A's OAuth session restores           | Reopen A and attach sync                                                                     |
| Reload offline or session refresh fails      | Reopen remembered A locally; no sync without a usable client                                 |
| Token expires / permissions are insufficient | Retain local edits and expose a reconnect/permission error; no automatic logout or redirect  |
| Successful reauthentication as A             | Reuse A's database and resume pending work                                                   |
| Successful authentication as B               | Hide/close A before exposing B; open B's independent database                                |
| Explicit logout                              | Persist signed-out selection, stop/hide/close data, delegate OAuth logout; retain account DB |
| Reload after explicit logout                 | Remain signed out; do not reopen a retained DB automatically                                 |
| Component teardown                           | Close resources without changing remembered login selection                                  |

Generation guards must cover slow auth initialization, database opening, client replacement, logout, and account changes. A late A result must not replace B or reopen an explicitly signed-out session.

### Logout and multiple tabs

All example-app sign-outs go through `session.logout()`, not raw `auth.logout()`. The helper owns the data-side distinction between explicit logout and auth failure. Do not add a broad auth event framework to `04` solely for this; if a missing lifecycle primitive is unavoidable, add a small, tested public API there instead of inspecting private storage.

The integration uses its own app-scoped selection marker and cross-tab notifications. An explicit sign-out in one tab must hide/close the corresponding active data in other tabs. A different selected account must cause old instances to close before new ones become visible. Coordinate auth lifecycle operations through the OAuth package's existing locking rather than inventing another token-refresh lock.

Read/subscribe to selection changes without a startup race. Persist selection state before broadcasting, and validate generations when async work completes. Do not transmit records, blobs, clients, or tokens through these messages.

Normal logout does not require a pending-change discard confirmation because the database is retained. An optional status message may say that local changes will sync on the next sign-in. Failure to flush editor buffers is different: leave the editor available and show the save failure.

Once local sign-out is recorded, a failed/offline server revocation must not reopen the data. Preserve the signed-out marker and report any auth cleanup issue. Local data retention and remote token revocation are separate operations.

### Permissions

Configure OAuth metadata and the initial login request with the concrete private space/collection grants the app needs: owner reads (`read_self`), record create/update/delete, space creation management, and the permitted blob MIME types. Do not request public `repo:` write permissions.

Use declared scope strings; the inspected OAuth capability helpers do not model Spaces grants. Do not treat `isLoggedIn`, requested scope history, or an unknown `can()` result as proof of authorization. The PDS enforces the grants. Missing permissions retain local changes and offer explicit user-driven reauthorization; no surprise redirect/retry loop.

Verify the exact space-scope shape against the target alpha and the live OAuth path. Include app/record Lexicon publication or resolution prerequisites in deployment instructions. Do not build a general Spaces permission parser for this package.

## 7. Thin Svelte stores and example

Keep just collection, record, and sync-state stores. Share one small internal async-query implementation, with stale-result suppression and cleanup. The session helper owns account-instance replacement; query stores do not manage multiple accounts.

When the data instance changes or closes, immediately clear previous-instance values. Use a keyed child editor per data instance in the example. A late query must never restore the previous account's records.

Replace Field Notes' publication-oriented UI with one minimal private-notes example (rename its folder/workspace to `examples/private-notes` / `private-notes`):

- Sign-in screen on first use and after explicit logout.
- One text-only notes list/editor, with new/delete actions. No attachment or download UI.
- Local persistence immediately on changes, with editor save failures kept visible.
- Short save/sync feedback and a user-triggered retry/reconnect action when needed.
- Offline reads/edits after the first authenticated use.
- Sign out, retaining that account's database.

No public viewer, publication confirmation, prepared plans, inspector panels, demo failure switches, raw PDS readback UI, decorative feature sections, or account-management screen. Keep fault injection in tests, not ordinary application UI. Explain that cached data is unencrypted and logout does not erase it. Browser eviction/site-data clearing can destroy unsynced work.

Offline data access is distinct from loading the app itself offline: without an app shell cache, a cold network-offline navigation may not load the application. Do not claim installable/offline-shell support. Test retained data in an already loaded/reloaded test harness and document the deployment requirement honestly.

## 8. Removal and cleanup map

| Current surface                                                                                             | Action                                                                                                       |
| ----------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `core/src/outbox.ts`, `storage.ts`, `execution.ts`, `atcute.ts`, publication `errors.ts`                    | Remove after extracting only helpers genuinely needed by private CRUD                                        |
| Publication `types.ts`, materialization and DID/URI placeholders                                            | Remove; retain only necessary blob/private-data types in a coherent location                                 |
| `personal.ts`, `personal-storage.ts`                                                                        | Simplify to immutable database owner; remove anonymous/scopes/adoption/selection/account-transition branches |
| `spaces.ts`                                                                                                 | Make transport internal, personalspace-only, no member checks or public adapter export                       |
| `space-star.ts`                                                                                             | Retain the thin reference-library wrapper and strict completeness/canonical checks                           |
| `core/src/index.ts` and package exports                                                                     | Export only the private API; remove `/atcute` and public `/spaces` adapter entry points                      |
| Svelte publication/workspace stores                                                                         | Remove, do not preserve aliases                                                                              |
| Field Notes public model, publisher, viewer, generated publication schemas, inspector, public routes/scopes | Remove; keep/regenerate only the private example schema                                                      |
| Publication/outbox tests and live public-PDS contract test                                                  | Remove; retain/rework safety coverage that still applies to private data                                     |
| Pending changesets describing removed features                                                              | Replace with a coherent pre-1.0 reset changeset, not a changelog promising removed functionality             |
| Root/core/Svelte/example READMEs and metadata                                                               | Rewrite for the single private-data purpose; remove outbox/publication keywords                              |
| `PUBLICATION_SEMANTICS.md`, `PROTOTYPE_REVIEW.md`, historical plan                                          | Keep only under `docs/history/`; not current runtime contracts                                               |
| Build scripts and CI                                                                                        | One package build per CI run; retain convenient standalone developer commands                                |

Do not replace removed code with a generic repository/storage/plugin abstraction. Prefer a few focused private modules for transactions, limits, blob refs, and lexicon-value equality. Remove unused exports, indexes, dependencies, config flags, test fixtures, and documentation links after the new private path passes.

## 9. Implementation phases

Implement in reviewable steps, but do not ship a compatibility bridge between old and new models.

### Phase 1 — contracts and deletion boundary

- [x] Finalize the small core/session/store types from this plan.
- [x] Add owner-database identity and protocol scope coverage.
- [x] Establish the new schema/name prefix and explicitly reject owner/metadata mismatch.
- [x] Remove publication exports and the unsupported public product surface; mark no migration path.

### Phase 2 — owner-bound local storage

- [x] Replace scoped tables with metadata/records/blobs in each account database.
- [x] Keep local CAS, schema validation, invalid-record retention, atomic dirty writes, and transaction error handling.
- [x] Use raw-CID blob storage and remove upload aliases/duplicate byte copies.
- [x] Make disconnect local-only and close terminal; remove anonymous/adoption/account-rebinding code.
- [x] Provide accurate pending counts, including deletes and cross-tab mutations.

### Phase 3 — internal personalspace sync

- [x] Connect the authenticated atcute client directly to the internal transport.
- [x] Require personalspace policy only; verify create races and refuse other policies.
- [x] Keep the lease, frozen revisions, guarded acknowledgements, LWW retries, and complete snapshot application.
- [x] Keep the reference repo helper and canonical validation; no new custom protocol implementation.
- [x] Test missing/cleared repos, upload/download races, quota failures, aborts, and late responses.

### Phase 4 — OAuth integration and Svelte

- [x] Update to the current published `04` implementation and test its public browser-auth lifecycle contract through mocks.
- [x] Implement the small session helper with one initialization owner and a non-secret remembered-account marker.
- [x] Handle offline restoration, same-DID reconnect, explicit logout, cross-tab logout/account changes, and stale generations.
- [x] Keep only the private query/sync stores and test immediate clearing of old-instance values.
- [x] Declare only required OAuth permissions; keep auth/token ownership in `04`. The text-only example needs no blob grants.

### Phase 5 — private example and documentation

- [x] Replace/rename Field Notes with the private-notes example and its private Lexicons.
- [x] Remove publication/viewer routes, demo diagnostics, public scopes, obsolete tests, and dependencies.
- [x] Document initial sign-in, offline use, reconnect, retained caches on logout, LWW risks, alpha prerequisites, and the dependency override.
- [x] Update package descriptions/exports, root scripts, CI, and the reset changeset.
- [x] Archive historical publication docs and fix links; the guide describes implemented guarantees.

### Phase 6 — release verification

- [x] Run the automated suite, including the mocked lifecycle/browser coverage below.
- [x] Verify production browser bundling and SSR-safe imports; inspect that auth/server-only code is not pulled into the core.
- [x] Verify packed core/Svelte packages and their public types in a clean consumer with the documented alpha override, not only workspace links.
- [ ] With explicit consent and a dedicated account, perform the scoped OAuth/private-space smoke test. **Not run; real scoped OAuth and the reset's live PDS flow remain unverified.**
- [x] Remove unused features/configuration/exports outside this private-data contract.

## 10. Acceptance tests

Use the existing unit/browser infrastructure, not a new test framework or a provisioned protocol server.

### Local data and ownership

- No anonymous database/editing path before the first authenticated account selection.
- A and B receive separate deterministic databases; reconnecting A restores A's pending records and blobs.
- Opening mismatched persisted metadata or connecting the wrong DID fails without mutation.
- Local writes/deletes and dirty state commit atomically; storage/quota failures do not report success.
- Generated schema typing, explicit record keys, local CAS, deep copies, blob placeholders, and invalid remote-record protection work.
- Equal records with different object-key insertion order do not spuriously advance local revisions.

### Sync and integrity

- New spaces use exactly personalspace; public/member/managed/unknown policies are refused before writes. No fallback or policy mutation.
- A successful retry does not acknowledge a newer edit or lose a pending delete.
- Two independent device databases converge under documented record-level LWW behavior.
- Multiple tabs coordinate leases; lease loss and late responses cannot apply stale results.
- Empty/cleared repos remove clean records only after a verified full snapshot; pending overlays survive.
- Missing previously seen repos/spaces retain local data and do not trigger automatic recreation.
- Wrong owner/space/revision, unsupported commit versions, nonminimal lengths, noncanonical bytes, duplicate/out-of-order paths, truncation, digest mismatches, and size-limit violations are rejected without partial local application.
- Blob CID/MIME/size validation, lazy offline cache hits, same-CID byte reuse, and retry staging are covered.

### Auth lifecycle and browsers

- Successful browser OAuth attaches only the returned DID's client; record/blob requests carry the intended private grants.
- With remembered A, failed/expired/offline restoration keeps A editable locally without pretending sync succeeded.
- First-time auth failure creates no dataset. Callback identity mismatch cannot bind data to an unverified account.
- Explicit logout retains pending records/blobs but clears active selection; a subsequent reload remains signed out.
- Signing back in as A resumes the same data; signing in as B never displays/uploads A's records.
- Logout/account changes during slow initialization, opening, queries, uploads, and downloads cannot revive old data.
- A logout in another tab closes/hides active data there; no credentials or record content are broadcast.
- Failed editor persistence blocks logout before data is hidden; ordinary logout does not discard pending work.
- Core imports are SSR-safe. The private adapter runs in Chromium, Firefox, and WebKit without Node polyfills.
- Document and test the difference between cached-data availability and an offline-loadable app shell.

### Final commands and live check

Run frozen-lockfile installation, formatting, type/Svelte checks, unit tests, all three browser projects, package/example builds, standalone browser bundling, and packed-package smoke tests. CI should build libraries once and reuse those artifacts.

The opt-in live check must use a fresh, randomly named test `spaceType` with fixed `skey: main` and matching declared OAuth grants, confirm it did not preexist, exercise real scoped OAuth, private records/blobs and public-path non-disclosure, and remove only its own test space afterward. Never migrate/delete unrelated spaces, print credentials, or treat the earlier session-token smoke test as OAuth verification.

## 11. Definition of done

The repository has one clear purpose, no public publication API, no anonymous/adoption model, no existing-policy compatibility, and no database owner switching. The public API is local CRUD/blobs, owner-bound connection/sync, status/events, and thin Svelte integration with the existing OAuth package.

A user can sign in, edit privately, lose the network, keep editing/reopen cached data, reconnect, and sign out without losing local work. Other users' databases remain separate and hidden. Guarantees, limitations, alpha dependency workarounds, and any unverified live path are documented accurately.
