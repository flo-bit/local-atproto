# `local-atproto`

Browser-side local-first ATProto records. Imports are SSR-safe; open databases only in the browser.

- **Personal data + automatic private Spaces sync:** `openPersonalData`, generated atcute record schemas, `data.collection(schema)`, and `createAtcutePersonalConnection` from `local-atproto/spaces`. See [the personal-data guide](https://github.com/flo-bit/local-atproto/blob/main/PERSONAL_DATA.md) for CRUD, auth, blobs, last-server-write-wins semantics, limits and integration safety. This targets the experimental permissioned-data branch, not a released standard.
- **Explicit publication outbox:** the existing `createOutbox` API below remains separate and unchanged.

```sh
pnpm add local-atproto
```

## Create first

```ts
import { createOutbox, localDid, localUri } from 'local-atproto';

const outbox = await createOutbox({ namespace: 'com.example.notes' });
const workspace = await outbox.createWorkspace();
const image = await outbox.addBlob(file); // finalize/compress assets first

await outbox.replaceWrites(workspace.id, [
	{
		action: 'put',
		collection: 'com.example.notebook',
		rkey: 'main',
		record: {
			$type: 'com.example.notebook',
			owner: localDid(),
			notes: [localUri({ collection: 'com.example.note', rkey: 'one' })]
		}
	},
	{
		action: 'put',
		collection: 'com.example.note',
		rkey: 'one',
		record: { $type: 'com.example.note', text: 'Before sign-in', image }
	}
]);
```

Workspaces contain **portable puts only**. They do not contain remote deletes or `swapRecord` preconditions. Removing a local record uses `removeWrite` or a complete `replaceWrites`; the application later derives remote deletes from the selected DID's baseline.

`stageWrites` changes selected keys; `replaceWrites` atomically replaces the complete content set. Repeated keys compact to their last operation. Both accept `{ expectedRevision }` to detect competing local editors. A `stale-workspace` error preserves existing data—reload/merge explicitly instead of silently retrying a whole-workspace replacement.

## Choose the account, then freeze the plan

Before OAuth, finish saving and call `markReady`. Ready does **not** authorize publication. OAuth must grant the record collections and uploaded MIME types, e.g. `atproto repo:com.example.note repo:com.example.notebook blob:image/png`.

After authentication, capture the DID and client, ask for explicit confirmation, then:

```ts
import { createAtcutePublisher } from 'local-atproto/atcute';

const targetDid = session.did;
const publisher = createAtcutePublisher({ did: targetDid, client });
const current = await outbox.getWorkspace(workspace.id);
const preview = await outbox.previewPublication(workspace.id, { targetDid });
// Display target account and preview; abort/re-confirm if account/content changes.
const attempt = await outbox.createPublication(workspace.id, {
	targetDid,
	expectedRevision: current!.revision
});
const result = await outbox.publish(attempt.id, publisher);
```

Without an explicit plan, publication snapshots current content **in one transaction** and makes all puts create-only (`swapRecord: null`). Existing records cause a conflict, never an implicit overwrite.

For updates/deletes, derive a plan from a baseline belonging to the confirmed DID:

```ts
const writes = [
	{ action: 'put' as const, collection, rkey, record, swapRecord: priorCid },
	{ action: 'delete' as const, collection, rkey: removedKey, swapRecord: removedCid }
];
const preview = await outbox.previewPublication(workspace.id, {
	targetDid,
	writes,
	expectedRevision: current!.revision
});
const attempt = await outbox.createPublication(workspace.id, {
	targetDid,
	writes,
	expectedRevision: current!.revision
});
```

The plan is normalized, compacted and frozen; it never replaces workspace content. Explicit puts without `swapRecord` are intentional unconditional overwrites—reserve them for a deliberate user decision. `localDid()` and `localUri()` resolve to the target DID, and blob placeholders resolve to that target's uploaded blobs. Materialization does not modify content or snapshots.

Baselines remain application-owned. Include **completed partial/abandoned effects**, not only successful attempts. Field Notes demonstrates checkpoint folding, direct repository reads, collision handling, and explicit remote-state adoption without silently rebasing conflicts.

## Recovery and supersession

Only one unresolved attempt per `(workspace, targetDid)` may exist. Creating another returns `unresolved-publication`. Choose:

- **Resume the old snapshot:** `retryPublication(id, publisher)`.
- **Reconcile without new mutations:** `reconcilePublication(id, publisher)`.
- **Explicitly supersede:** abandon the reconciled old attempt, build a new plan/baseline, then confirm it again.

`listPublications`, `listPublicationWrites`, `getPublicationResult`, and `getPublicationProgress` restore recovery UI after reload. Progress is derived from durable checkpoints, not just ephemeral events.

The engine persists an intent **before** a record request and completion **after** its response. If the response/checkpoint is lost, status becomes `indeterminate`. With `publisher.getRecord`, retry can recognize content-equivalent puts or missing deletes and checkpoint them without dispatching again. It retries only when the original precondition still holds (an absent unconditional put is retried create-only). Differing remote state or a publisher without repository reads remains uncertain, rather than being blindly overwritten.

Successful and abandoned attempts are terminal. Abandonment does not roll back remote effects. Uncertain attempts cannot normally be abandoned or removed. The deliberate escape hatch `abandonPublication(id, { acceptUncertainOutcome: true })` accepts that uncertainty; require user review and rebuild the baseline from current repository reads before a new plan. Never call it as an automatic retry policy.

## Atomic capability and custom publishers

The atcute adapter supplies direct repository reads and atomic `applyWrites` (up to 200 operations). It reads a repository commit **before** checking individual record preconditions, then uses `swapCommit` to fence changes during those reads. `atomic: false` disables this capability on the adapter or for one publish call. Plans exceeding the capability limit use sequential puts, then deletes.

Custom publishers implement `did`, `uploadBlob`, `putRecord`, and `deleteRecord` (missing records count as success). Optional capabilities are:

- `getRecord(key)` → `{ uri, cid, record } | undefined`, from the repository, not an eventually consistent appview;
- `applyWrites({ writes })` → put results, enforcing **all** preconditions atomically;
- `maxAtomicWrites` → supported batch size.

Throw `OutboxError` for structured failures. `auth-required`, `conflict`, and `invalid-record` from a mutation must mean it was **rejected without effects**. Network/abort/unknown failures after dispatch are potentially ambiguous. Adapter details must be safe to persist; never include credentials/headers. Uncloneable details are omitted. Returned URIs must exactly match the requested DID, collection, and rkey.

## Validation, storage and guarantees

- Every asset is checked before network access; all final records are validated before the first record mutation. Supply `createOutbox({ validateRecord })` for lexicon and encoded-size rules. Validators receive copies and cannot transform the published record. Blob uploads can still occur before final validation.
- Publication uses a renewable, fenced IndexedDB lease per `(database, namespace, DID)`, with a 30-second expiry and 5-second heartbeat. Concurrent execution/abandon/removal returns `busy`. A crashed executor can be recovered after expiry. Leases cannot cancel already-dispatched remote requests or coordinate different origins/databases/namespaces; use CAS for remote concurrency.
- This is **not exactly-once delivery** or a general sync database. Reconciliation establishes current content-equivalence, not proof of historical execution. Sequential publication can be partially visible; atomic record publication excludes blob uploads.
- Success and workspace publication bookkeeping commit together. Local content is never automatically deleted.
- Assets are SHA-256-addressed bytes in IndexedDB, exposed as `Blob`s. Byte storage avoids WebKit Blob serialization failures. GC retains assets referenced by any workspace or retained attempt.
- A fresh database initializes the complete version-1 schema; its default name is `local-atproto`. These packages are unpublished: there are no prototype migrations or old asset-format readers. Clear an old local development database explicitly before using this version; the library never automatically erases data. It closes on `versionchange` and refuses unsupported future versions. Subscribe to `storage-closed`; `onStorageEvent` also reports blocked opening before an instance exists.
- Public local-save quota failures are structured `quota` errors. Browser eviction/cleared site data can still destroy unpublished work. Request persistence explicitly and keep independent backups.
- Storage is origin-scoped, unencrypted, and accessible to JavaScript on that origin. Namespaces isolate API consumers, not malicious scripts. OAuth credentials are never owned by the outbox.

See [publication semantics](https://github.com/flo-bit/local-atproto/blob/main/PUBLICATION_SEMANTICS.md) for the lifecycle, storage contract and release verification. Strong local references, background publication, merged remote reads and CRDTs remain outside scope.
