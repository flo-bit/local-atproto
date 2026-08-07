# `atproto-record-outbox`

Framework-neutral IndexedDB staging for ATProto records. Records can be prepared before authentication and later published to an explicitly confirmed repo through an application-provided publisher.

## Install

```sh
pnpm add atproto-record-outbox
```

The package is browser-only at runtime. Imports are SSR-safe, but call `createOutbox` after reaching the browser.

## Vanilla usage

```ts
import { createOutbox, localDid, localUri } from 'atproto-record-outbox';
import { createAtcutePublisher } from 'atproto-record-outbox/atcute';

const outbox = await createOutbox({ namespace: 'com.example.notes' });
const workspace = await outbox.createWorkspace({ label: 'New notebook' });

// Finalize/compress application assets first, then ingest them explicitly.
const image = await outbox.addBlob(file);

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
		record: {
			$type: 'com.example.note',
			notebook: localUri({ collection: 'com.example.notebook', rkey: 'main' }),
			image,
			text: 'Created before sign-in'
		}
	}
]);
```

`replaceWrites` atomically replaces the workspace's complete write set. Use `stageWrites` when changing only selected record keys. Repeated operations for `(collection, rkey)` are compacted to the latest operation.

### OAuth handoff

When an unauthenticated user presses Publish:

```ts
await outbox.markReady(workspace.id);
// Start your OAuth flow. Keep workspace.id in the return URL or local state.
```

After OAuth, ask the user to confirm the account. Do not publish automatically merely because a session exists. The OAuth request must grant both the record collections and every blob MIME type the app can upload—for example, `repo:com.example.note blob:image/jpeg blob:image/png`. Otherwise `uploadBlob` fails with `ScopeMissingError` even when record writes are authorized.

```ts
const attempt = await outbox.createPublication(workspace.id, {
	targetDid: session.did
});

const publisher = createAtcutePublisher({
	did: session.did,
	client: authenticatedAtcuteClient
});

const result = await outbox.publish(attempt.id, publisher, {
	onProgress(progress) {
		console.log(progress.phase, progress.completed, progress.total);
	}
});
```

`localDid()` becomes the confirmed DID, `localUri(...)` becomes an `at://<did>/<collection>/<rkey>` string, and local blob refs become the values returned by `com.atproto.repo.uploadBlob`. Materialization operates on copies; the workspace remains portable.

### Retry

Publication checkpoints every successful blob upload, put, and delete. A retry of the same immutable attempt skips completed operations:

```ts
try {
	await outbox.publish(attempt.id, publisher);
} catch (error) {
	// Later, after connectivity/auth is restored:
	await outbox.retryPublication(attempt.id, publisher);
}
```

A publication attempt is permanently bound to `targetDid`. Passing a publisher for another DID fails before network access. Successful attempts cannot subsequently be marked abandoned; use explicit history removal only when the application intentionally wants to discard their checkpoints.

### Updates, deletes, and conflicts

Stage deletes explicitly:

```ts
await outbox.stageWrites(workspace.id, [
	{ action: 'delete', collection: 'com.example.note', rkey: 'old' }
]);
```

When editing data loaded from a PDS, pass its CID as `swapRecord` on a put/delete. Use `swapRecord: null` on a put to require that the record does not exist yet. The atcute adapter classifies failed compare-and-swap requests as `conflict`; merging is left to the application.

Writes are sequential and checkpointed in v1, not atomic. Puts run before deletes. A failed attempt can therefore be partially visible remotely, and `getPublicationResult(attempt.id)` reports completed operations.

## Custom publishers

The core does not own OAuth. Browser clients and authenticated server proxies can both implement:

```ts
interface RepoPublisher {
	did: Did;
	uploadBlob(input): Promise<AtprotoBlob>;
	putRecord(input): Promise<{ uri: string; cid: string }>;
	deleteRecord(input): Promise<void>; // missing record must count as success
}
```

Throw `OutboxError` with `network`, `auth-required`, `conflict`, or another documented code to preserve structured retry/error behavior. `createAtcutePublisher` provides this mapping for an authenticated `@atcute/client` `Client`.

## Main API

- Workspaces: `createWorkspace`, `getWorkspace`, `listWorkspaces`, `markReady`, `markEditing`, `removeWorkspace`.
- Writes: `stageWrites`, `replaceWrites`, `getWrite`, `listWrites`, `removeWrite`.
- Assets: `addBlob`, `getBlob`, `hasBlob`, `collectGarbage`, `requestPersistentStorage`.
- Publication: `createPublication`, `publish`, `retryPublication`, `getPublicationResult`, `abandonPublication`, `removePublication`.
- Reactivity: `subscribe` emits workspace, write, attempt, asset, and progress events, including changes from another tab through `BroadcastChannel`. Subscriber failures are reported through `globalThis.reportError` when available and do not turn committed mutations into rejected calls.

## Type-safe local records

Generated lexicon types can be widened without replacing them with `unknown`:

```ts
const record = {
	$type: 'com.example.note',
	notebook: localUri({ collection: 'com.example.notebook', rkey: 'main' }),
	image
} satisfies LocalRecord<GeneratedNoteRecord>;
```

Final lexicon validation can be supplied through `createOutbox({ validateRecord })`; it runs after placeholders are materialized and before a network put.

## Storage and limitations

- Data is origin-scoped IndexedDB, unencrypted, and accessible to JavaScript on the same origin.
- Clearing site data or browser eviction can remove unpublished work. Applications should communicate this and may call `requestPersistentStorage()` after user consent.
- IndexedDB cannot carry data between custom domains/origins.
- V1 has no merged remote reads, local strong refs, `applyWrites`, service worker, cross-tab publication lock, or CRDT implementation.
- A successful publication does not delete its workspace or attempt; cleanup is always explicit.
