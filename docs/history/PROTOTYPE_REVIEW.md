# local-atproto — Prototype Review

> Historical review snapshot. The original six concrete findings were addressed after `eb7aca0`. The subsequent implementation also separates portable workspaces from target plans, enforces lifecycle/supersession, records dispatch intent, reconciles uncertain outcomes, uses fenced cross-instance leases, preflights final records, and supports optional atomic writes. See [PUBLICATION_SEMANTICS.md](./PUBLICATION_SEMANTICS.md) for that removed prototype's contract and historical Eurosky live-PDS verification. The current product is the [private-only data library](../../README.md).

## Executive summary

local-atproto is a strong prototype with a coherent product thesis:

> Create first, choose an account later.

The repository already goes substantially beyond a proof of concept. It includes immutable publication snapshots, local DID/URI/blob placeholders, resumable checkpoints, explicit account confirmation, a framework-neutral core, Svelte bindings, documentation, tests, and a meaningful Field Notes reference application.

The prototype successfully validates the core idea. It is not yet the point at which the public API should be frozen, however. The main unresolved questions concern the boundary between portable local content and operations that are meaningful only relative to a particular remote repository.

The most important architectural change would be to separate:

1. portable workspace content;
2. state previously published to a particular DID;
3. the concrete writes, deletes, and preconditions generated for one publication attempt.

Once that distinction and reload recovery are solid, most other improvements should be evolutionary rather than requiring a rewrite.

## What is already working well

### Product model

- Local save and remote publication are separate, explicit actions.
- Authentication is deferred until the user has something worth publishing.
- The target account is explicitly confirmed instead of inferred from current auth state.
- OAuth credentials are not owned or persisted by the outbox.
- Local content survives normal reload and OAuth redirect flows.
- Failed publication retains local content.

### Core architecture

- IndexedDB is an appropriate first storage backend for the browser-focused package.
- A workspace stores ATProto-shaped values rather than an application-specific document format.
- `localDid()`, `localUri()`, and local blob references keep records close to their final shape.
- Publication attempts take immutable snapshots and bind them to one target DID.
- Blob uploads and record operations are checkpointed independently.
- The structural `RepoPublisher` interface keeps OAuth and client choice outside the core.
- The atcute adapter demonstrates that the interface is practical.
- The core/Svelte package split keeps framework integration thin.
- The implementation deliberately avoids premature CRDT, service-worker, appview, and merged-read scope.

### Reference application

Field Notes is a good developer reference application because it exercises more than a trivial single-record flow:

- a root record and linked child records;
- local DID and URI materialization;
- local images;
- reload restoration;
- OAuth handoff;
- account confirmation;
- publication progress;
- interruption and retry;
- later updates and deletes;
- direct PDS readback.

The inspector and forced-failure control are especially useful for development and evaluation.

## Central design issue: portable content versus repository-specific intent

A workspace currently can contain all of the following:

- actor-neutral records;
- explicit deletes;
- `swapRecord` CIDs loaded from a previous publication.

These concepts do not remain portable together.

After publishing a notebook to account A, removing a note generally means “delete this note from A.” If the same workspace is later published to account B, that deletion should usually not be applied to B. Likewise, CIDs from A are not valid compare-and-swap preconditions in B.

This creates tension with the promise that a workspace remains actor-neutral and can be published after the account is chosen.

### Recommended model

Separate the model into three layers:

```ts
interface PortableWorkspace {
	records: unknown;
	assets: unknown;
	localReferences: unknown;
}

interface TargetBaseline {
	targetDid: Did;
	publishedRecordCids: Map<string, Cid>;
	repoCommit?: Cid;
}

interface PublicationPlan {
	targetDid: Did;
	puts: StagedPut[];
	deletes: StagedDelete[];
	preconditions: Map<string, Cid | null>;
}
```

The application edits portable desired content. At publication time, the selected DID's baseline is used to derive concrete puts, deletes, and preconditions. The resulting publication plan is then frozen into an immutable attempt.

This model has several benefits:

- account A's CIDs can never leak into an attempt for account B;
- deletes are derived relative to the selected repository;
- the workspace remains portable after publication;
- target-specific history has an explicit home;
- publishing to multiple accounts becomes well-defined.

### Simpler alternative

If supporting multiple target repositories is not an immediate requirement, workspace binding could be explicit:

- a workspace begins as `portable`;
- its first successful publication binds it to one DID;
- subsequent updates and deletes are repo-bound;
- publishing elsewhere requires cloning or explicitly rebinding the workspace.

Either model is preferable to silently mixing portable values with repo-specific preconditions.

## Recommended changes

### 1. Make publication recovery first-class

Checkpointing is valuable, but applications currently need to retain attempt IDs and reconstruct recovery behavior themselves. Durable recovery should be directly represented by the public API.

Useful additions would include:

```ts
outbox.listRecoverablePublications(options?): Promise<PublicationAttempt[]>;
outbox.getPublicationProgress(id): Promise<PublicationProgress>;
outbox.resumePublication(id, publisher, options?): Promise<PublicationResult>;
```

Progress should be derivable from the immutable snapshot and durable checkpoints, not only emitted as an ephemeral callback.

The state machine should define and enforce valid transitions. For example:

```text
prepared -> publishing -> succeeded
                       -> failed
                       -> conflict
                       -> indeterminate
prepared/failed/conflict -> abandoned
```

A page reload may leave an attempt in `publishing`. The next application instance should be able to identify and resume it safely.

#### Indeterminate outcomes

A remote operation can succeed while its response or local checkpoint is lost. In that case, the client cannot know whether the operation landed. Calling this an ordinary network failure hides an important distinction.

An `indeterminate` state would make this explicit. Where possible, reconciliation could use repository reads:

- compare a put's expected record or CID with `getRecord`;
- confirm that a delete landed when the record is missing;
- otherwise ask the application to resolve the ambiguity.

This is especially important for compare-and-swap writes: retrying with an old CID after a successful-but-uncheckpointed update can otherwise produce a misleading conflict.

### 2. Add complete publication preflight

Before mutating repository records, the engine should preflight the entire attempt:

1. validate every placeholder;
2. verify every referenced local asset;
3. validate MIME types and size limits;
4. enforce generic ATProto record and encoded-size constraints;
5. run placeholder-aware application validation;
6. upload required blobs;
7. materialize all records;
8. run final lexicon validation for all records;
9. only then begin repository writes.

This reduces partial publication caused by a deterministic error in a later record.

The package should offer an optional atcute lexicon-validation integration in addition to the generic `validateRecord` hook. The generic hook remains useful for custom clients and server proxies.

A public preview API would also improve application UX:

```ts
const preview = await outbox.previewPublication(workspaceId, {
	targetDid,
	baseline
});
```

It could report operation counts, required assets, validation failures, potential overwrites, and deletes before the user confirms.

### 3. Support atomic publication as a publisher capability

Sequential, checkpointed writes are a reasonable baseline and should remain available. Related record graphs are nevertheless safer when committed atomically.

The publisher contract could expose capabilities:

```ts
interface RepoPublisherCapabilities {
	applyWrites?: boolean;
	reconciliationReads?: boolean;
}
```

The publication engine could then:

1. upload and checkpoint blobs;
2. use `applyWrites` when supported and within operation limits;
3. checkpoint the resulting commit;
4. fall back to sequential writes otherwise.

This should be a capability rather than a requirement because operation limits, proxy adapters, and application needs vary.

### 4. Improve browser concurrency and storage lifecycle behavior

A cross-tab publication lease should move earlier in the roadmap. Multiple tabs are ordinary browser behavior, and checkpoints do not prevent two tabs from issuing the same request before either records completion.

Possible approaches include:

- a durable IndexedDB lease with an expiry and owner ID;
- `navigator.locks` where available, with a fallback;
- BroadcastChannel notifications as hints rather than the lock itself.

The storage layer should also handle:

- IndexedDB `blocked` and `versionchange` events;
- forward migration tests;
- safe behavior when another tab upgrades the database;
- quota failures;
- browser eviction and missing assets;
- storage-estimate and persistence-request UX.

Event listeners should be isolated from committed mutations. A subscriber exception must not make a successful IndexedDB commit appear to have failed or prevent other listeners and tabs from receiving invalidation events.

### 5. Tighten the publisher contract and error model

The structural publisher boundary is a good design. Its error contract should be more formal so adapters do not rely primarily on response strings.

For example:

```ts
class RepoPublisherError extends Error {
	code: PublicationErrorCode;
	retryable: boolean;
	ambiguous: boolean;
	status?: number;
	safeDetails?: unknown;
}
```

The core should:

- preserve `AbortError` as `aborted`;
- distinguish known non-retryable validation failures;
- distinguish retryable network failures;
- represent ambiguous outcomes;
- validate that returned AT URIs match the requested DID, collection, and rkey;
- ensure serialized details are structured-cloneable and safe to persist.

The atcute adapter could eventually move to a separate optional package so applications using another client do not need client-specific dependencies. Keeping `@atcute/lexicons` in the core for protocol types and syntax validation is still reasonable.

### 6. Enforce state-machine invariants

Publication methods should validate status transitions. Examples:

- a succeeded attempt must not be changed to `abandoned`;
- retrying a non-retryable deterministic failure should require an explicit override or be rejected;
- abandoned attempts should remain terminal;
- a stale `publishing` attempt should require recovery semantics rather than being treated as a normal fresh publication;
- removal and abandonment should be coordinated with cross-tab leases.

The state machine should be documented as part of the public contract.

## Field Notes improvements

Field Notes is currently best understood as a developer reference application rather than a polished end-user product. The following additions would make it a stronger proof of the complete experience.

### Recovery

- Restore failed, conflicted, prepared, and stale-publishing attempts during initialization.
- Offer “Resume from checkpoint” after reload.
- Match recoverable attempts to the currently authenticated DID.
- Avoid creating a new attempt while a recoverable attempt exists unless the user explicitly abandons it.

### Account switching

- Demonstrate publishing an unpublished workspace to any confirmed account.
- After a prior publication, scope baselines to their target DID.
- Explain whether a published workspace remains portable or becomes repo-bound.
- Never apply one account's deletes or CIDs to another account.

### Conflict and collision UX

- Check whether target keys already exist before an unconditional first publication.
- Show an explicit overwrite/create-only/cancel decision.
- Present CID conflicts with choices to reload, merge at the application level, or create a new overwrite attempt.
- Make partial or indeterminate completion visible.

### Local durability

- Do not discard a pending debounced save during component teardown.
- Flush or avoid the debounce for critical local state.
- Handle `pagehide` and visibility changes where useful, while documenting browser limitations for asynchronous shutdown work.
- Offer persistent-storage access after explaining why it matters.
- Show missing-asset and quota errors in actionable language.

### Record and image validation

- Match file selection to the declared lexicon MIME types.
- Reject or transform unsupported image formats such as HEIC or SVG.
- enforce the lexicon's 10 MB image limit before publication;
- optionally resize/compress images before `addBlob`;
- validate record text and array limits locally.

### Account confirmation

The DID check is important, but ordinary users understand handles and profiles more readily. The confirmation screen should show:

- handle;
- display name/avatar when available;
- DID as a technical detail;
- number of records, blobs, updates, and deletes;
- whether existing records may be overwritten.

### Published result

Custom records generally have no public appview. Raw PDS JSON proves correctness to developers but is not a satisfying user result. A small read-only notebook viewer would make publication tangible while preserving the custom-record demonstration.

### Developer controls

The inspector and forced-interruption control are useful. For a public demo, they could be placed behind a developer mode so the primary workflow remains focused.

## Concrete issues found in the current implementation

### High priority

#### Target baselines are not scoped to a DID

`latestBaseline()` chooses the newest successful attempt for a workspace without filtering by target DID. Its `targetDid` is retained in the returned object but is not used when planning writes.

After publishing to account A, a later attempt for account B can therefore inherit A's compare-and-swap CIDs and delete operations. This breaks portability and generally causes conflicts.

The application should derive a publication plan from a baseline matching the confirmed target DID. If no matching baseline exists, it should use first-publication collision behavior instead.

#### Failed attempts are not restored after reload

Field Notes keeps `failedAttemptId` only in component state and restores only successful publications during initialization. Reloading after an interruption strands the durable checkpoints. The user is then encouraged to create a new attempt rather than resume the old one.

Initialization should discover recoverable attempts for the active workspace and current account.

### Medium priority

#### Atcute aborts are classified as network failures

The atcute adapter catches request errors and wraps all non-`OutboxError` values as `network`. A request aborted by an `AbortSignal` therefore loses its `aborted` classification before it reaches the core error converter.

The adapter should preserve abort errors or use the core error conversion helper.

#### Subscriber exceptions affect mutation results

Outbox listeners run directly after storage commits. If one throws, the public mutation promise rejects even though IndexedDB has already committed the change. Remaining listeners and BroadcastChannel delivery are also skipped.

Listener failures should be isolated and reported separately from storage mutations.

#### Pending debounced saves are discarded

Field Notes clears its save timer during teardown without persisting the pending edit. Reloading or navigating within the debounce interval can lose the latest changes.

#### Successful attempts can be abandoned

`abandonPublication()` currently changes any inactive attempt to `abandoned`, including attempts that already succeeded. This corrupts durable publication history and removes the attempt from successful-baseline queries despite completed remote writes.

## Testing and release plan

The existing unit and browser tests provide a solid foundation. Before publishing the first package release, add coverage for the boundaries most likely to reveal consistency problems.

### Publication failure matrix

For each blob, put, and delete operation, test failure:

- before the network call;
- during the call;
- after the remote operation but before receiving a response;
- after the response but before writing the checkpoint;
- while writing the checkpoint;
- while updating final attempt state.

Also cover abort at each stage.

### Recovery

Test:

- reload after a failed attempt;
- reload while status is `publishing`;
- recovery with an authenticated matching DID;
- refusal to resume with the wrong DID;
- workspace edits while an old attempt is recoverable;
- explicit abandonment followed by a new attempt.

### Browser behavior

Run the integration suite in:

- Chromium;
- Firefox;
- WebKit/Safari-compatible Playwright coverage.

Add real-browser tests for:

- two-tab event delivery;
- two-tab publication contention;
- IndexedDB version upgrades;
- blob round trips;
- rapid reload after an edit;
- quota or simulated storage failures.

### Protocol integration

Add an opt-in integration suite against a local or dedicated test PDS. It should verify:

- blob upload and record publication;
- compare-and-swap conflicts;
- missing-record deletion behavior;
- `applyWrites` if added;
- response/error classification;
- direct readback and reconciliation.

It should never run against a user's real repository in CI.

### Release gate

Before freezing `0.1.0`, require:

1. a settled account/baseline model;
2. reload recovery for interrupted attempts;
3. enforced publication state transitions;
4. failure tests around every remote/checkpoint boundary;
5. Chromium, Firefox, and WebKit coverage;
6. two-tab contention coverage;
7. an opt-in real-PDS contract suite;
8. documented consistency and retry guarantees.

## What should remain deferred

The current restraint is a strength. Do not add the following until publication semantics and recovery are stable:

- CRDT or P2P synchronization;
- service-worker background publication;
- automatic publication on auth changes;
- merged local/remote repository reads;
- appview behavior;
- strong local references;
- native/server storage backends;
- encryption;
- generalized collaboration attribution.

Workspace export/import could become useful relatively early because it supports backup and demonstrates genuine portability, but it should follow the target-baseline redesign rather than precede it.

## Final assessment

local-atproto validates a useful and differentiated primitive for ATProto applications. The strongest ideas are:

- explicit publication instead of auth-triggered writes;
- actor-neutral local references;
- immutable account-bound attempts;
- local blob handling;
- durable operation checkpoints;
- an authentication-independent publisher interface.

The primary redesign should be to keep portable workspace content separate from DID-specific baselines, deletes, and compare-and-swap conditions. The primary implementation priority should be durable recovery across reloads and ambiguous network outcomes.

With those foundations addressed, the project should be in a good position for a credible pre-1.0 release without expanding into the deliberately deferred areas.
