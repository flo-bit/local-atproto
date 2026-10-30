# local-atproto — v1 plan

Status: historical v1 plan, superseded by [PUBLICATION_SEMANTICS.md](../../PUBLICATION_SEMANTICS.md). The review follow-up separates portable content from target plans and implements reconciliation, leases, preflight and optional atomic writes. Packages remain unpublished and do not maintain prototype compatibility; the dedicated live-PDS contract test passed on Eurosky. The original design below is retained as history, not the current API contract.

## 1. Summary

local-atproto is a browser-side, IndexedDB-backed staging layer for ATProto repository writes. It lets an application create complete ATProto-shaped records before a user is authenticated, retain them across reloads and OAuth redirects, and publish them after the user explicitly selects an account.

The core primitive is not an application-specific draft. It is a portable workspace containing compacted `put` and `delete` operations addressed by `(collection, rkey)`. Record values may contain local-only placeholders for:

- the eventual publisher DID;
- an AT URI for another record in the eventual repo;
- a blob whose bytes are still local.

Publishing takes an immutable snapshot of a workspace, binds it to one target DID, resolves those placeholders, uploads blobs, and executes the repo writes with resumable checkpoints.

The repository name is **local-atproto**, in folder `05-local-atproto`. Package names are:

- `local-atproto` — framework-neutral browser package;
- `@svelte-atproto/local` — thin Svelte wrapper.

Package-name availability should be checked before the first release, but the product and API terminology below should remain usable regardless of the final npm names.

## 2. Problem

An ATProto application currently tends to require authentication or account creation before the user can do meaningful work. This is unnecessarily costly for editors and builders: a user should be able to create a page, post, event, profile, or other record set first and decide where to publish it afterward.

Applications also repeatedly implement their own partial solutions using `localStorage`, IndexedDB, and ad hoc OAuth return handling. These implementations usually do not share behavior for blobs, retries, account selection, or multiple related records.

local-atproto should make this flow ordinary:

1. The application creates or edits ATProto-shaped records.
2. The records and local assets are staged in IndexedDB.
3. The user presses Publish.
4. If unauthenticated, the application starts OAuth/signup without losing the workspace.
5. After OAuth, the application asks whether to publish the workspace to the signed-in DID.
6. The package uploads blobs and writes the records.
7. Local data is only removed when the application chooses to remove it after confirmed success.

The same staging path should also work for authenticated and temporarily offline users.

## 3. Goals

V1 must:

- stage ATProto record puts and deletes in IndexedDB;
- work before a DID or OAuth session exists;
- persist across reloads and OAuth redirects;
- keep staged record values close to their final ATProto shape;
- group related writes in a generic workspace;
- compact repeated writes to the same `(collection, rkey)`;
- support local blobs without requiring a PDS at creation time;
- support repo-relative local DID and URI placeholders;
- publish an immutable workspace snapshot to an explicitly selected DID;
- never persist OAuth tokens or sessions;
- checkpoint publication so network failures can be retried without intentionally duplicating completed work;
- expose progress, conflict, and failure state;
- prevent accidental publication to a different account than the one the user confirmed;
- offer a framework-neutral event API and a thin Svelte binding;
- remain compatible with a future P2P/CRDT collaboration layer without implementing one.

## 4. Non-goals for v1

V1 will not:

- provide anonymous public ATProto writes;
- create an ephemeral DID or local signed ATProto repository;
- implement OAuth;
- store or synchronize OAuth credentials;
- be a CRDT or multiplayer synchronization protocol;
- merge concurrent field-level edits;
- emulate a complete PDS;
- overlay local writes onto remote `getRecord` or paginated `listRecords` responses;
- automatically publish merely because an account became available;
- synchronize drafts across origins or devices;
- use a service worker for background publication;
- guarantee one atomic repo commit for a workspace;
- define application-specific conflict resolution;
- automatically attribute collaborators in published records;
- resolve local-to-local strong references;
- ingest arbitrary nested `Blob` values implicitly;
- batch writes through `applyWrites`;
- coordinate publication between multiple tabs.

Applications can build these features around the outbox later.

## 5. Design principles

### 5.1 Always persist before publishing

Authenticated and unauthenticated writes follow the same path:

1. normalize and stage locally;
2. take a publication snapshot;
3. publish that snapshot.

The package must not maintain a direct-write path that bypasses IndexedDB.

### 5.2 Local save and remote publish are different actions

Applications may autosave locally as frequently as useful. Publishing is explicit. The package must not turn editor keystrokes into PDS commits or firehose events.

### 5.3 Records are portable until publication

Staged values must not embed a DID merely because one collaborator or browser happens to be signed in. Repo-relative placeholders are materialized into a copy during publication; the stored workspace remains portable.

### 5.4 A workspace is a write set, not an application schema

The package understands collections, rkeys, records, deletes, assets, and references. It does not understand Blento pages, blog posts, events, cards, or sections.

### 5.5 Publication state is not shared content

A workspace's records and content-addressed assets could eventually be synchronized between peers. A publication attempt, target DID, OAuth session, uploaded blob mapping, and retry checkpoint are local to the uploader.

### 5.6 Stable, distributed identifiers

Workspace IDs, attempt IDs, record rkeys, and asset IDs must not depend on IndexedDB auto-increment values. Applications provide rkeys; the package generates UUIDs for its own entities.

### 5.7 Materialization is deterministic

Given the same workspace snapshot, target DID, resolved target CIDs, and uploaded blob references, record materialization should produce the same values. V1 will not include a dynamic “current time” placeholder. Timestamps that belong in records must be staged explicitly.

## 6. Terminology

### Workspace

A mutable local set of compacted repo writes. It is the generic equivalent of a draft or working copy.

### Record key

The pair `(collection, rkey)`. Before publication it identifies a record without requiring a DID.

### Local value

An ATProto-compatible record value widened with reserved local placeholders.

### Publication snapshot

An immutable copy of a workspace's writes at one point in time. Later workspace edits do not alter it.

### Publication attempt

Local execution state for publishing one snapshot to one target DID.

### Publisher

An application-provided authenticated adapter capable of uploading blobs and calling repo methods for exactly one DID. It may wrap an atcute browser client, another ATProto client, or authenticated SvelteKit server endpoints.

### Weak/local URI reference

A reference requiring only the target DID, collection, and rkey. It materializes to an AT URI string.

### Strong reference

A reference requiring both an AT URI and the target record CID. It creates a publication dependency when its target is also local.

## 7. Proposed repository structure

```text
05-local-atproto/
├── PLAN.md
├── README.md
├── package.json
├── pnpm-workspace.yaml
├── packages/
│   ├── core/                 # local-atproto
│   │   ├── src/
│   │   │   ├── index.ts
│   │   │   ├── outbox.ts
│   │   │   ├── storage.ts
│   │   │   ├── normalize.ts
│   │   │   ├── references.ts
│   │   │   ├── materialize.ts
│   │   │   ├── publish.ts
│   │   │   ├── errors.ts
│   │   │   └── types.ts
│   │   └── tests/
│   └── svelte/               # @svelte-atproto/local
│       ├── src/
│       └── tests/
└── examples/
    ├── vanilla/
    └── sveltekit/
```

Use pnpm, TypeScript, Vitest, Changesets, and the same build tooling used by the existing `@svelte-atproto/oauth` packages where practical. The core package may use the small `idb` wrapper but must not depend on Svelte, SvelteKit, or an OAuth implementation.

## 8. Public data types

Names may change during implementation, but v1 should preserve these concepts.

```ts
export type Collection = `${string}.${string}.${string}`;
export type Did = `did:${string}:${string}`;

export interface RecordKey {
	collection: Collection;
	rkey: string;
}

export interface LocalDidRef {
	$atprotoLocal: 'did';
}

export interface LocalUriRef extends RecordKey {
	$atprotoLocal: 'uri';
}

export interface LocalBlobRef {
	$atprotoLocal: 'blob';
	key: `sha256:${string}`;
	mimeType: string;
	size: number;
}

export type LocalPlaceholder = LocalDidRef | LocalUriRef | LocalBlobRef;
```

The exact `$atprotoLocal` shapes are reserved and must never be sent to a PDS. Export helper constructors so applications do not manually construct them:

```ts
localDid(): LocalDidRef;
localUri(key: RecordKey): LocalUriRef;
```

Blob refs are returned by asynchronous asset ingestion:

```ts
await outbox.addBlob(blob): Promise<LocalBlobRef>;
```

Staged writes:

```ts
export interface StagedPut {
	action: 'put';
	collection: Collection;
	rkey: string;
	record: Record<string, unknown>;
	/** CID precondition when editing a record loaded from a PDS. */
	swapRecord?: string;
}

export interface StagedDelete {
	action: 'delete';
	collection: Collection;
	rkey: string;
	/** CID precondition when deleting a record loaded from a PDS. */
	swapRecord?: string;
}

export type StagedWrite = StagedPut | StagedDelete;
```

Workspace metadata is generic and intentionally small:

```ts
export interface Workspace {
	id: string;
	namespace: string;
	schemaVersion: number;
	label?: string;
	phase: 'editing' | 'ready';
	revision: number; // local storage revision, not a distributed clock
	createdAt: number;
	updatedAt: number;
	lastPublishedAt?: number;
}
```

`phase: 'ready'` means the user requested publication, typically immediately before an OAuth redirect. It does not authorize automatic publication.

Publication attempts:

```ts
export interface PublicationAttempt {
	id: string;
	workspaceId: string;
	workspaceRevision: number;
	targetDid: Did;
	status: 'prepared' | 'publishing' | 'failed' | 'conflict' | 'succeeded' | 'abandoned';
	createdAt: number;
	updatedAt: number;
	error?: SerializedPublicationError;
}
```

## 9. Core API

The intended shape is explicit rather than magical:

```ts
const outbox = await createOutbox({
	namespace: 'app.blento',
	databaseName: 'local-atproto' // optional override
});
```

### Workspace operations

```ts
outbox.createWorkspace(options?): Promise<Workspace>;
outbox.getWorkspace(id): Promise<Workspace | undefined>;
outbox.listWorkspaces(options?): Promise<Workspace[]>;
outbox.updateWorkspace(id, patch): Promise<Workspace>;
outbox.markReady(id): Promise<Workspace>;
outbox.markEditing(id): Promise<Workspace>;
outbox.removeWorkspace(id): Promise<void>;
```

Removing a workspace must not remove snapshots still used by retained publication attempts. Asset garbage collection happens after references from both workspaces and attempts are considered.

### Write operations

```ts
outbox.stageWrites(workspaceId, writes: StagedWrite[]): Promise<void>;
outbox.replaceWrites(workspaceId, writes: StagedWrite[]): Promise<void>;
outbox.getWrite(workspaceId, key: RecordKey): Promise<StagedWrite | undefined>;
outbox.listWrites(workspaceId): Promise<StagedWrite[]>;
outbox.removeWrite(workspaceId, key: RecordKey): Promise<void>;
```

`stageWrites` upserts by `(workspaceId, collection, rkey)`. The latest staged operation for a key replaces the previous operation.

`replaceWrites` atomically replaces the complete desired write set. It is useful when an application can re-plan an entire document, as Blento can.

V1 does not keep an operation history and does not attempt field-level merging.

### Asset operations

```ts
outbox.addBlob(blob: Blob, metadata?): Promise<LocalBlobRef>;
outbox.getBlob(key): Promise<Blob | undefined>;
outbox.hasBlob(key): Promise<boolean>;
outbox.collectGarbage(): Promise<{ deletedAssets: number }>;
outbox.requestPersistentStorage(): Promise<boolean>;
```

`addBlob` hashes the final bytes with SHA-256, stores them once per namespace, and returns a content-addressed placeholder. Compression or other application-specific transformations happen before `addBlob`.

Blob ingestion is explicit in v1 so applications control compression/transcoding and record preparation before staging.

### Publication operations

```ts
outbox.createPublication(
  workspaceId: string,
  options: { targetDid: Did }
): Promise<PublicationAttempt>;

outbox.getPublication(id): Promise<PublicationAttempt | undefined>;
outbox.listPublications(options?): Promise<PublicationAttempt[]>;

outbox.publish(
  attemptId: string,
  publisher: RepoPublisher,
  options?: {
    signal?: AbortSignal;
    onProgress?: (event: PublicationProgress) => void;
  }
): Promise<PublicationResult>;

outbox.retryPublication(attemptId, publisher, options?): Promise<PublicationResult>;
outbox.abandonPublication(attemptId): Promise<void>;
outbox.removePublication(attemptId): Promise<void>;
```

Creating an attempt copies the workspace's current compacted writes into an immutable snapshot in one IndexedDB transaction. `publisher.did` must exactly equal `attempt.targetDid`; otherwise publication fails before network access.

A successful publication does not automatically delete the workspace or attempt. The application decides whether to keep, archive, or remove them.

### Events

```ts
outbox.subscribe(listener: (event: OutboxEvent) => void): () => void;
```

Events cover workspace changes, write changes, publication progress/status, and asset garbage collection. They are broadcast to other tabs on the same origin and namespace.

## 10. Publisher interface

The core package does not own authentication and does not require a specific ATProto client.

```ts
export interface RepoPublisher {
	readonly did: Did;

	uploadBlob(input: {
		blob: Blob;
		mimeType: string;
		signal?: AbortSignal;
	}): Promise<AtprotoBlobRef>;

	putRecord(input: {
		collection: Collection;
		rkey: string;
		record: Record<string, unknown>;
		swapRecord?: string;
		signal?: AbortSignal;
	}): Promise<{ uri: string; cid: string }>;

	/** Missing records must be treated as an idempotent success. */
	deleteRecord(input: {
		collection: Collection;
		rkey: string;
		swapRecord?: string;
		signal?: AbortSignal;
	}): Promise<void>;
}
```

Two documented adapters should be demonstrated:

1. an atcute browser OAuth `Client` adapter;
2. a SvelteKit server-session adapter whose methods call authenticated remote functions/endpoints.

The adapter is responsible for converting client-specific responses into this structural interface and classifying known auth, network, validation, not-found, and CID-conflict errors.

V1 executes `putRecord`/`deleteRecord` calls and checkpoints them individually. `applyWrites` batching can be added later without changing the workspace model.

## 11. IndexedDB schema

Database name defaults to `local-atproto`. All rows include `namespace` so independent consumers on the same origin cannot see each other's data through the package API.

Object stores:

### `workspaces`

Key: `[namespace, workspaceId]`

Indexes:

- `[namespace, updatedAt]`
- `[namespace, phase, updatedAt]`

### `writes`

Key: `[namespace, workspaceId, collection, rkey]`

Contains the latest compacted write for each record key.

Index:

- `[namespace, workspaceId]`

### `assets`

Key: `[namespace, sha256Key]`

Contains bytes, MIME type, size, optional filename, and creation timestamp.

### `attempts`

Key: `[namespace, attemptId]`

Indexes:

- `[namespace, workspaceId]`
- `[namespace, targetDid, status]`

### `attemptWrites`

Key: `[namespace, attemptId, collection, rkey]`

An immutable structured clone of the workspace writes at attempt creation.

### `checkpoints`

Key: `[namespace, attemptId, kind, key]`

Checkpoint kinds include:

- `blob` — local content hash to uploaded ATProto blob ref;
- `put` — record key to resulting URI/CID;
- `delete` — completed deletion.

### Storage policy

The unpublished prototype initializes a complete fresh schema; there are no compatibility migrations. Old local development databases must be cleared explicitly. Unsupported future database versions fail without deleting data. Application record schemas remain application-owned.

## 12. Record normalization

Before a record enters IndexedDB, the core normalizer:

1. structured-clones the input;
2. preserves exported local placeholder objects;
3. strips `undefined` object properties;
4. rejects cyclic structures, functions, symbols, `bigint`, non-finite numbers, raw `Blob`/`File` values, and unsupported class instances;
5. rejects non-safe-integer numbers, matching ATProto record constraints;
6. rejects `undefined` array entries;
7. confirms that every explicit local blob ref resolves to an asset in this namespace.

Lexicon-specific validation remains an application concern and should normally happen before staging and again on the final materialized value before network publication.

The package should expose a `validateRecord` hook in its configuration so generated lexicon validators can be integrated without coupling the package to any particular lexicon system.

## 13. Local references

### DID placeholder

```ts
localDid();
```

Materializes to the selected target DID string. It is for fields that explicitly contain the repo owner's DID.

### Weak URI placeholder

```ts
localUri({ collection, rkey });
```

Materializes to:

```text
at://<targetDid>/<collection>/<rkey>
```

The target does not need to exist yet. Weak references therefore create no publication ordering dependency.

V1 local refs always mean “a record in the same eventual target repo.” Cross-repo references and strong refs use normal final values supplied by the application. Local-to-local strong refs are deliberately deferred.

## 14. Blob behavior

### Local identity

The local key is SHA-256 over the exact finalized bytes. This allows deduplication and gives a future P2P layer a stable way to request and verify an asset.

### Publication

Before record puts:

1. scan the immutable snapshot for local blob refs;
2. verify every referenced asset exists;
3. upload each unresolved asset through the publisher;
4. persist the returned ATProto blob ref immediately as a checkpoint;
5. use checkpoints when materializing records;
6. do not replace local refs in the workspace or snapshot.

A retry of the same attempt reuses successful blob checkpoints. Publishing the same workspace to another DID creates another attempt and another target-specific blob mapping.

V1 may upload independent blobs with a small configurable concurrency limit (default `3`). Record puts remain dependency ordered.

### Cleanup

Assets are retained while referenced by any live workspace or publication snapshot. `collectGarbage` scans current writes and attempt snapshots rather than relying on fragile mutable reference counts.

The package never silently evicts a live asset. Browser eviction remains possible and must be surfaced as a missing-asset publication error.

## 15. Write compaction

A workspace stores desired final repo operations, not a journal.

For the same `(collection, rkey)`:

- `put`, then `put` → retain the latest put;
- `put`, then `delete` → retain the delete;
- `delete`, then `put` → retain the put;
- `delete`, then `delete` → retain the latest delete.

V1 does not infer whether a record existed remotely, so it does not collapse `put` followed by `delete` into no operation. Publisher adapters must make deletion of a missing record idempotent.

A write's `swapRecord` travels with the retained operation. Replacing a staged operation replaces its precondition as well.

## 16. Publication algorithm

`createPublication`:

1. verifies that the workspace exists;
2. validates the target DID syntax;
3. atomically copies all current writes into `attemptWrites`;
4. records the source workspace revision;
5. creates a `prepared` attempt;
6. leaves the workspace mutable.

`publish`:

1. verifies `publisher.did === targetDid`;
2. loads the immutable write snapshot and checkpoints;
3. validates placeholder shapes and local assets;
4. uploads unresolved blobs and checkpoints each result;
5. materializes each put into a copy using the target DID and blob mappings;
6. invokes optional final-record validation;
7. executes record puts in deterministic staged order and checkpoints each returned URI/CID;
8. executes deletes after puts, checkpointing each success;
9. marks the attempt `succeeded`;
10. updates `workspace.lastPublishedAt` only if the workspace still exists;
11. emits a final event.

Deletes happen after puts so publication cannot remove existing data before the new snapshot has made as much progress as possible. This is not an atomicity guarantee.

If the workspace changes after attempt creation, the attempt continues publishing its frozen snapshot. The API exposes whether the workspace revision now differs so UI can say that newer local changes remain unpublished.

## 17. Retry and error model

Errors should be structured rather than reduced to strings:

```ts
export type PublicationErrorCode =
	| 'wrong-account'
	| 'auth-required'
	| 'network'
	| 'conflict'
	| 'invalid-record'
	| 'missing-asset'
	| 'quota'
	| 'aborted'
	| 'publisher-error'
	| 'storage-error';
```

Each serialized error includes a code, safe message, retryability, affected record/asset when applicable, and optional adapter-provided details.

Rules:

- Wrong-account failures occur before network access.
- Network and aborted attempts preserve all checkpoints and are retryable.
- CID precondition failures become `conflict`, not generic failures.
- Invalid records and missing assets are non-retryable until a new corrected snapshot is created.
- A failed attempt is immutable with respect to its writes. Correcting content means editing the workspace and creating a new attempt.
- Retrying never clears successful checkpoints.
- No local content is deleted on failure.

## 18. Conflict behavior

V1 does not merge remote and local records.

Applications that loaded a remote record should stage its CID as `swapRecord`. If the record changed before publication, the attempt becomes `conflict` and the application decides whether to reload, overwrite using a new attempt without the precondition, or merge at the application level.

Anonymous workspaces usually have no base CID. Publishing an anonymous workspace into an account that already contains records at the same keys can overwrite them if the application proceeds with unconditional puts. Applications such as Blento must check for an existing page and ask the user what to do before creating the publication attempt.

## 19. Authentication and account handoff

The core never watches auth state and never auto-publishes.

Recommended unauthenticated flow:

1. Create an actor-neutral workspace.
2. Stage writes and assets throughout editing.
3. User presses Publish.
4. Call `markReady(workspaceId)` and persist the ID in the OAuth return path/state as appropriate.
5. Start OAuth or signup.
6. After return, load ready workspaces.
7. Ask: “Publish this workspace to @handle (`did:…`)?”.
8. On confirmation, call `createPublication(workspaceId, { targetDid })`.
9. Construct a publisher for that same DID and call `publish`.

A publication attempt is permanently bound to its target DID. Signing in as another account cannot resume it; the user must abandon it or create a new attempt for the other DID.

This protects ordinary single-user flows while keeping the underlying workspace portable for future collaboration.

## 20. Cross-tab behavior

IndexedDB is the source of truth. Each mutation increments the workspace's local revision in the same transaction as its write changes.

A `BroadcastChannel` scoped by database name and namespace notifies other package instances to re-read relevant data. Events are hints; callers must tolerate missed or duplicated notifications.

V1 does not coordinate concurrent publication across tabs. An in-process guard prevents duplicate calls from one instance, while durable checkpoints make accidental duplicate puts/deletes recoverable. A cross-tab lease is a follow-up.

## 21. Svelte wrapper

`@svelte-atproto/local` should remain thin and should not depend on `@svelte-atproto/oauth`.

It provides Svelte-readable views over core subscriptions, for example:

```ts
const workspace = workspaceStore(outbox, workspaceId);
const readyWorkspaces = workspaceListStore(outbox, { phase: 'ready' });
const publication = publicationStore(outbox, attemptId);
```

The wrapper should expose:

- workspace metadata and writes;
- ready/unpublished workspace lists;
- publication status and progress;
- imperative calls that delegate to core APIs.

It should not:

- choose an account;
- display opinionated modals;
- begin OAuth;
- publish automatically on an auth-store update;
- contain Blento-specific behavior.

Imports must be SSR-safe. IndexedDB access begins only when initialized in a browser.

A later convenience integration with `@svelte-atproto/oauth` can live in examples or an optional adapter, not in the core Svelte package.

## 22. No merged remote reads in v1

The package exposes its own staged writes through `getWrite` and `listWrites`, but it does not claim to implement `com.atproto.repo.getRecord` or `listRecords`.

A future overlay API could make local puts replace remote records and local deletes hide them. `getRecord` overlay behavior is straightforward; exact paginated `listRecords` behavior requires composite cursor semantics. Neither is required for anonymous creation and publication, so both remain outside v1.

## 23. Collaboration compatibility

V1 does not synchronize peers, but the following constraints are part of v1 because they keep future collaboration practical:

- Workspace content is not bound to a DID.
- Local record references use stable `(collection, rkey)` pairs.
- Local assets are content-addressed.
- Record rkeys are supplied/generated before synchronization.
- Publishing materializes copies and never rewrites the shared local values.
- Target DID, auth, uploaded blob refs, checkpoints, and attempt status are not part of portable workspace content.
- Publication always uses an immutable snapshot.
- Local numeric revisions are explicitly not distributed clocks.
- The package does not assume that its last-write-wins record compaction can merge concurrent edits to the same record.

A future multiplayer system may sync a CRDT and materialize records into a workspace, or directly sync separate record values where record-level conflict handling is sufficient.

For a collaborative workspace, “publish everything” means publishing the uploader's locally converged snapshot at a particular state vector/revision. Peers may continue editing while that snapshot is being published.

If collaborator attribution matters, the application's lexicons must represent contributors or signatures. ATProto itself treats the target repo owner as the publisher of all written records.

## 24. Privacy, security, and durability

- IndexedDB data is origin-scoped and unavailable to unrelated origins.
- Data created on a Blento custom domain is not visible to `blento.app` unless explicitly exported/transferred.
- Any JavaScript running on the same origin can potentially access local data; this package is not an XSS boundary.
- V1 does not encrypt records or assets at rest.
- OAuth tokens, cookies, DPoP keys, and sessions must never enter outbox stores or portable exports.
- The UI must explain that unpublished work exists only in this browser and can be lost when site data is cleared.
- `navigator.storage.persist()` should be exposed but only called in response to an application/user decision.
- Storage quota errors must retain existing data and return a structured `quota` error.
- Publication must require explicit account confirmation.
- Error serialization must avoid leaking tokens, request headers, or sensitive adapter internals.

## 25. Browser support

Target current evergreen browsers with IndexedDB, Web Crypto, structured clone, and `BroadcastChannel` support.

Required behavior:

- Chromium-based browsers;
- Firefox;
- Safari versions supported by current SvelteKit applications.

Where `BroadcastChannel` is unavailable, local-tab behavior still works and applications can refresh when a tab regains focus.

Private browsing and aggressive Safari storage eviction must fail gracefully. The package cannot promise durable storage beyond browser guarantees.

## 26. Blento v1 integration plan

Blento should be the first real consumer after core tests and examples are working.

### 26.1 Add an actor-neutral creation route

Add a canonical-origin route such as `/new`. Do not force anonymous creation through `/[actor]/edit`, which currently assumes a resolved actor and loaded PDS data.

### 26.2 Make the editor actor-neutral

Refactor `EditableWebsite` so the working page can be constructed without `data.did`. Profile fields that require remote identity should use placeholders or neutral defaults until account selection.

### 26.3 Refactor save planning from execution

Split the current `savePage` responsibilities:

- `planPageWrites(...)` produces `StagedWrite[]` with stable rkeys and local placeholders;
- image/video preparation produces finalized local blobs before staging;
- an authenticated publisher adapter wraps Blento's existing server-side repo remote functions;
- cache invalidation and post-publication navigation remain Blento application behavior.

The planner should be pure where practical and independently tested.

### 26.4 Autosave locally

Create one workspace for the new page. Debounce editor changes and atomically replace its planned writes. Do not publish on each autosave.

### 26.5 OAuth handoff

On Publish while unauthenticated:

1. finish the latest local save;
2. mark the workspace ready;
3. begin OAuth/signup with a return path containing the workspace ID;
4. on return, show the target-account confirmation;
5. check whether that DID already has a Blento page;
6. offer replace, publish as a subpage, continue editing, or discard as appropriate;
7. create and run a publication attempt only after that decision.

### 26.6 Completion

After every write succeeds:

- run Blento cache/OG invalidation;
- navigate to the published page;
- remove the workspace only after navigation/publication success is confirmed, or retain it briefly as recovery according to product preference.

### 26.7 Later adoption for authenticated editing

Once anonymous page creation is stable, route ordinary authenticated Save through the same outbox. That adds crash/offline recovery and validates conflict behavior, but it is not required for the first Blento integration slice.

### 26.8 Existing blog draft

The bespoke blog `localStorage` + IndexedDB implementation is a candidate for later migration. It should not be migrated before the page-builder path proves the package API.

## 27. Testing strategy

### Core unit tests

Use Vitest and `fake-indexeddb` for:

- workspace CRUD and namespace isolation;
- transactional `stageWrites` and `replaceWrites`;
- write compaction rules;
- normalization and invalid-value rejection;
- blob hashing and deduplication;
- local placeholder constructors and detection;
- URI/DID materialization;
- immutable publication snapshots;
- wrong-account rejection before publisher calls;
- checkpoint persistence after every successful blob/write;
- retry behavior after failures at each publication step;
- CID conflict classification;
- workspace edits during publication;
- asset garbage collection across workspaces and attempts;
- IndexedDB schema upgrade behavior.

### Publisher contract tests

Create a deterministic fake publisher that records calls and can fail on configured call numbers. Run the same contract suite against documented atcute and SvelteKit-proxy adapters where possible.

### Browser integration tests

Use Playwright for:

- persistence across reload;
- IndexedDB blob round trips;
- cross-tab notifications;
- abort/reload/retry publication;
- OAuth-shaped redirect simulation without requiring a real PDS.

### Svelte tests

Verify store initialization, SSR-safe imports, updates from local and cross-tab events, cleanup/unsubscribe behavior, and progress rendering primitives.

### Real-PDS smoke example

The SvelteKit example should be able to stage a small status record before login and publish it after OAuth to a development/test PDS. This remains a manually invoked smoke test and must not run against user repos in CI.

## 28. Implementation milestones

### Milestone 1 — repository and contracts

- initialize pnpm monorepo;
- add core and Svelte packages;
- finalize public type names and error taxonomy;
- set up build, checks, tests, Changesets, and CI;
- create fake publisher contract harness.

Exit criterion: packages build and empty APIs are type-tested.

### Milestone 2 — IndexedDB workspaces and writes

- implement database/schema v1;
- workspace CRUD;
- `stageWrites`, `replaceWrites`, local reads, and compaction;
- namespace isolation;
- event emitter and cross-tab notifications;
- normalization excluding blobs/placeholders initially.

Exit criterion: records survive reload and all compaction/storage tests pass.

### Milestone 3 — local values and assets

- placeholder helpers;
- recursive normalizer;
- SHA-256 blob ingestion and deduplication;
- asset scanning and garbage collection;
- materialization of DID and weak URI refs.

Exit criterion: a complete unauthenticated record with a blob and local URI can be staged and materialized for a selected DID.

### Milestone 4 — publication engine

- immutable attempt snapshots;
- publisher DID verification;
- checkpoints;
- blob upload pipeline;
- deterministic put/delete execution;
- retry, abort, conflict, and progress behavior.

Exit criterion: forced failures at every network step resume without losing data or intentionally repeating checkpointed steps.

### Milestone 5 — Svelte package and examples

- Svelte stores;
- vanilla example;
- browser-OAuth/atcute example;
- SvelteKit server-session publisher example;
- documentation for auth handoff and account confirmation.

Exit criterion: example users can create before login, reload, log in, confirm an account, and publish.

### Milestone 6 — Field Notes integration prototype

- anonymous photo-notebook editor;
- local autosave and reload recovery;
- browser OAuth return and account confirmation;
- local DID/URI/blob materialization;
- publication progress, forced-failure, and retry UI;
- update/add/delete and second-publication flow;
- direct PDS readback after publication.

Exit criterion: a visitor can build a photo notebook before login and publish it after OAuth without losing work.

### Milestone 7 — release hardening

- browser matrix testing;
- quota/missing-asset UX guidance;
- API review based on the Field Notes integration;
- package naming/availability check;
- security/privacy review;
- README and API reference;
- `0.1.0` changeset and release.

## 29. V1 completion criteria

V1 is complete when:

- the framework-neutral package is buildable, packable, and documented;
- the Svelte wrapper is buildable, packable, and documented;
- all supported browsers can persist and restore workspaces containing records and blobs;
- OAuth credentials never enter outbox storage;
- account confirmation and DID matching are enforced;
- local DID/URI/blob refs publish correctly;
- interrupted publication can resume from durable checkpoints;
- conflicts are surfaced without overwriting via failed preconditions;
- no workspace is automatically deleted after failure or success;
- concise vanilla and Svelte usage docs cover the complete flow;
- Field Notes demonstrates anonymous editing, reload recovery, OAuth handoff, publication, failure/retry, updates, and deletes;
- the collaboration-compatibility constraints in section 23 remain true.

## 30. Deliberately deferred follow-ups

After v1, possible independent additions include:

- `applyWrites` optimization and commit-level preconditions;
- local-to-local strong refs and dependency ordering;
- automatic recursive `Blob` ingestion;
- cross-tab publication leases;
- application workspace migration hooks;
- merged local/remote `getRecord` views;
- paginated local/remote `listRecords` overlay;
- workspace export/import;
- a defined portable workspace manifest;
- P2P asset exchange by content hash;
- CRDT adapters for Yjs or Automerge;
- service-worker/background retry where auth architecture permits it;
- encryption of selected local workspaces;
- server-side or native storage adapters;
- collaborator attribution/signatures;
- publishing one workspace to multiple repos;
- richer remote conflict tooling.

None of these should require changing the v1 principles of repo-relative staged records, immutable publication snapshots, and publication-local target/auth/checkpoint state.
