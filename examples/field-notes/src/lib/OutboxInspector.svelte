<script lang="ts">
	import type { AtprotoOutbox } from 'atproto-record-outbox';
	import { workspaceStore, writesStore } from '@svelte-atproto/outbox';

	let {
		outbox,
		workspaceId
	}: {
		outbox: AtprotoOutbox;
		workspaceId: string;
	} = $props();

	// The parent keys this component by workspaceId, so these stores intentionally
	// live for exactly one immutable prop pair.
	// svelte-ignore state_referenced_locally
	const workspace = workspaceStore(outbox, workspaceId);
	// svelte-ignore state_referenced_locally
	const writes = writesStore(outbox, workspaceId);
</script>

<details class="inspector">
	<summary>Outbox inspector</summary>
	<div class="inspector-grid">
		<section>
			<h3>Workspace</h3>
			<pre>{JSON.stringify($workspace.data, null, 2)}</pre>
		</section>
		<section>
			<h3>Compacted writes</h3>
			<pre>{JSON.stringify($writes.data, null, 2)}</pre>
		</section>
	</div>
</details>
