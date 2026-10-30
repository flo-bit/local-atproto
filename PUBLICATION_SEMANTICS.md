# Publication semantics

This document describes the current publication prototype and supersedes the [original publication plan](./docs/history/publication-plan.md). The [new implementation plan](./PLAN.md) removes publication entirely; that redesign is not implemented yet. The packages are unpublished; prototype API and storage compatibility are intentionally not maintained.

## Model

```text
Portable workspace puts + local assets
                +
Application baseline scoped to confirmed DID
                ↓
Immutable target-specific plan (puts / deletes / CID guards)
                ↓
Durable execution: intents → repository requests → checkpoints
```

Workspace local saving is independent of authentication. Local removal is not a remote delete. `createPublication({ writes })` stores the plan separately from the workspace; `expectedRevision` binds it to the content that was reviewed. The default plan snapshots current puts transactionally and adds create-only guards. Explicit unguarded puts remain available for intentional overwrites.

Baselines are not a synchronization database owned by the core. Applications must account for completed operations in partial/abandoned attempts and must not silently adopt conflicting remote changes. Field Notes folds completed effects by target, reads repository state at planning time, retains existing known CID guards, and requires an explicit decision before adopting differing/unknown remote records.

## Lifecycle

```text
prepared / failed / conflict / indeterminate
                    ↓ acquire fenced repository lease
                publishing
                 ↙   ↓   ↘
             failed conflict indeterminate
                    ↓
                publishing → succeeded

inactive unresolved attempt → explicit abandonment → abandoned
```

- `succeeded` and `abandoned` are terminal; refused calls never change them.
- One unresolved attempt per workspace/target is allowed. A different account is independent.
- Content edits require a new plan. Retry always means the previous immutable snapshot, not current editor content.
- Retryability is an adapter/error hint; an explicit core retry can be requested, but deterministic content errors still require a corrected new plan.
- Abandonment/removal obey the same repository lease as execution. Abandonment is not rollback.
- Uncertain attempts require reconciliation or an explicit `acceptUncertainOutcome` abandonment decision. That escape hatch is not an automatic recovery mechanism.
- Completion and workspace publication bookkeeping commit in one local transaction. A later error cannot downgrade a terminal success.

## Delivery and reconciliation

The engine writes an intent before every record dispatch, including all operations in an atomic batch. Completion follows the response and validates exact record identity. Therefore a crash/lost response/checkpoint can be distinguished from an operation that was never dispatched.

Reconciliation uses direct repository reads:

1. Matching put content → save the remote URI/CID checkpoint.
2. Missing deleted record → save the deletion checkpoint.
3. Original CID precondition still holds → clear uncertainty and permit guarded retry.
4. Put target absent and original condition was absent/unconditional → persist a create-only retry guard before clearing uncertainty, then retry create-only. The stronger guard survives reconcile-only calls and crashes before redispatch.
5. Otherwise → retain `indeterminate` and require review.

Comparisons are key-order-independent and operate on normalized JSON-shaped ATProto data. A matching current record proves desired content-equivalence, not which historical request produced it. A later remote edit can make a once-successful outcome impossible to infer. Publishers without `getRecord` cannot safely resolve uncertain record dispatches.

`reconcilePublication` sends no record mutations or blob uploads. A dispatched record's blob mappings have already been checkpointed. Ordinary publication retries can repeat unfinished uploads, since blob upload is content-addressed and is not a repository record mutation.

Structured `auth-required`, `conflict`, and `invalid-record` mutation errors assert rejection without effects. Other errors after intent persistence remain potentially ambiguous. Custom adapters must honor this contract.

## Coordination and concurrency

The lease is scoped to database, namespace, and DID, lasts 30 seconds, and renews every 5 seconds. Checkpoint and status transactions verify its owner/expiry. A suspended executor cannot checkpoint after losing ownership. Another executor receives `busy`; crashes recover after expiry.

This does not coordinate distinct origins/databases/namespaces or stop an already-dispatched request. Remote CAS remains necessary. There is no exactly-once-delivery promise, automatic rollback, field-level merge, or CRDT.

Local content updates use optional expected-revision checks. After `stale-workspace`, reload or merge explicitly; do not automatically retry a full replacement against the newest revision.

## Atomic publication

The optional publisher capability applies up to its declared operation limit in one repository commit. The atcute adapter reads the repository commit before checking individual record CIDs and sends `swapCommit`. This protects all preconditions across its reads and the final mutation. Results are checkpointed together.

Unsupported/disabled/oversized batches fall back to sequential puts followed by deletes. Final validation covers the whole plan before the first record write, but sequential execution can still fail partway due to remote conditions. Blob uploads are outside the atomic commit.

## Storage

A fresh database initializes the complete schema at version 1, including leases and dispatch checkpoints. Assets are stored as bytes and exposed as public `Blob` values; byte storage avoids WebKit Blob serialization failures.

There are no prototype migrations, old asset-format readers, or legacy publication recovery paths. To use this version with an old local development database, explicitly clear that database first (discarding its prototype data); the library never automatically erases it.

`blocked`, `versionchange`, and unexpected connection termination are surfaced. Version change closes the old instance; opening a future unsupported version fails without clearing data.

## Verification

Automated coverage includes lifecycle terminals, CAS/lost-response recovery, intervening remote edits, checkpoint/intent/final-state failures, cancellation, lease contention/expiry, partial effects, stale saves, fresh-schema/reopen and storage lifecycle behavior, store invalidation/stale responses, and atomic/fallback publication.

Playwright runs Chromium, Firefox and WebKit. It exercises real IndexedDB, blobs, immediate reload, two-tab events/leases, lost-response recovery, and the editor's publication/update/delete/reload workflow with entirely intercepted account/PDS traffic.

The optional real-PDS contract test is **not run by default**. Use only a dedicated disposable account:

```sh
# Set these through your shell/secret manager; never commit a token.
export OUTBOX_PDS_TEST=dedicated-test-account
export OUTBOX_TEST_PDS=https://your-test-pds.example
export OUTBOX_TEST_DID=did:plc:your-test-account
# OUTBOX_TEST_ACCESS_JWT must already be in your environment.
pnpm --filter local-atproto exec vitest run tests/pds.integration.test.ts
```

It checks the session DID, generates one unique record key, verifies blob upload/download, atomic publication, guarded updates/conflicts and direct readback, then deletes only that key with its current CID and verifies its absence.

The live contract test passed against a dedicated Eurosky account. This verifies that PDS's tested paths, not every server implementation or the browser OAuth flow. Browser mocks alone do not establish live server compatibility.

No package publishing, production-account tests, or credential persistence is part of these checks.
