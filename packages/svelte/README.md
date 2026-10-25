# `@svelte-atproto/local`

Thin Svelte readable stores for [`local-atproto`](https://www.npmjs.com/package/local-atproto). It does not own OAuth, UI, or publication policy.

## Install

```sh
pnpm add local-atproto @svelte-atproto/local
```

## Svelte usage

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

`AsyncState` always keeps a correctly shaped `data` value and retains the latest accepted data if a refresh fails. Obsolete responses cannot replace it; workspace removal invalidates writes. Imports are SSR-safe; IndexedDB is only touched by the core when `createOutbox` is called.

See the [Field Notes example](https://github.com/flo-bit/local-atproto/tree/main/examples/field-notes) for OAuth handoff, editing, publication, retries, and continued updates.
