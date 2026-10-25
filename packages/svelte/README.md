# `@svelte-atproto/local`

Thin Svelte readable stores for [`local-atproto`](https://www.npmjs.com/package/local-atproto). It does not own OAuth, UI, or publication policy.

## Install

```sh
pnpm add local-atproto @svelte-atproto/local
```

## Personal-data stores

```ts
import {
	personalCollectionStore,
	personalRecordStore,
	personalSyncStore
} from '@svelte-atproto/local';

const notes = data.collection(ComExampleNote.mainSchema);
const allNotes = personalCollectionStore(notes);
const currentNote = personalRecordStore(notes, id);
const sync = personalSyncStore(data);
```

Collection/record stores expose `AsyncState` containing typed entries (`id`, local `revision`, `pending`, `valid`, and `value`). Invalid remote records are retained as invalid entries rather than removed. Check `entry.valid` before using the inferred value. Queries react to local writes and incoming snapshots and immediately clear previous-account data on account transitions. Use `expectedRevision` when saving a previously loaded editor buffer; incoming UI updates must not themselves trigger outgoing writes.

The sync store exposes local-only/idle/syncing/error/closed status and the current target. See [the personal-data guide](https://github.com/flo-bit/local-atproto/blob/main/PERSONAL_DATA.md). Personal-data synchronization is owned by the core, not these bindings.

## Explicit outbox usage

Create the outbox in the browser:

```ts
// src/lib/outbox.ts
import { createOutbox } from 'local-atproto';

let instance: ReturnType<typeof createOutbox> | undefined;

export function getOutbox() {
	return (instance ??= createOutbox({ namespace: 'com.example.notes' }));
}
```

Then bind a workspace and its staged writes:

```svelte
<script lang="ts">
	import type { AtprotoOutbox } from 'local-atproto';
	import { workspaceStore, writesStore } from '@svelte-atproto/local';

	let {
		outbox,
		workspaceId
	}: {
		outbox: AtprotoOutbox;
		workspaceId: string;
	} = $props();

	// If workspaceId can change, key/remount this component for the new ID.
	const workspace = workspaceStore(outbox, workspaceId);
	const writes = writesStore(outbox, workspaceId);
</script>

{#if $workspace.loading}
	<p>Loading local workspace…</p>
{:else if $workspace.error}
	<p>{String($workspace.error)}</p>
{:else}
	<p>Revision {$workspace.data?.revision}</p>
	<pre>{JSON.stringify($writes.data, null, 2)}</pre>
{/if}
```

Publication state and progress:

```svelte
<script lang="ts">
	import { publicationStore, publicationProgressStore } from '@svelte-atproto/local';

	const attempt = publicationStore(outbox, attemptId);
	const progress = publicationProgressStore(outbox, attemptId);
</script>

<p>Status: {$attempt.data?.status}</p>
{#if $progress}
	<progress value={$progress.completed} max={$progress.total}></progress>
{/if}
```

## Stores

- `workspaceStore(outbox, id)` → `AsyncState<Workspace | undefined>`
- `workspaceListStore(outbox, query?)` → `AsyncState<Workspace[]>`
- `writesStore(outbox, workspaceId)` → `AsyncState<StagedWrite[]>`
- `publicationStore(outbox, attemptId)` → `AsyncState<PublicationAttempt | undefined>`
- `publicationListStore(outbox, query?)` → `AsyncState<PublicationAttempt[]>`
- `publicationProgressStore(outbox, attemptId)` → durable checkpoint-derived `PublicationProgress | undefined`, then live updates

`AsyncState` always keeps a correctly shaped `data` value and retains the latest accepted data if a refresh fails. Obsolete responses cannot replace it; workspace removal invalidates writes. Imports are SSR-safe; IndexedDB is only touched when the core's `createOutbox` or `openPersonalData` is called.

See the [Field Notes example](https://github.com/flo-bit/local-atproto/tree/main/examples/field-notes) for OAuth handoff, editing, publication, retries, and continued updates.
