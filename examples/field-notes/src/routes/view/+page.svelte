<script lang="ts">
	import { onMount } from 'svelte';
	import { replaceState } from '$app/navigation';
	import { Client, simpleFetchHandler } from '@atcute/client';
	import type { Did } from '@atcute/lexicons';
	import { listRecords, loadMiniDoc, type MiniDoc } from '@svelte-atproto/oauth/helper';
	import { atproto } from '$lib/atproto.js';
	import { NOTEBOOK_COLLECTION, NOTE_COLLECTION } from '$lib/model.js';
	import { assembleNotebooks, type ListedRecord, type ViewedNotebook } from '$lib/viewer.js';

	const { user } = atproto;
	let actor = $state('');
	let account = $state<MiniDoc>();
	let notebooks = $state<ViewedNotebook[]>([]);
	let loading = $state(false);
	let searched = $state(false);
	let error = $state<string>();
	let requestId = 0;

	onMount(() => {
		const initial = new URL(window.location.href).searchParams.get('actor');
		if (initial) {
			actor = initial;
			void loadAccount(initial);
		}
	});

	async function submit(event: SubmitEvent) {
		event.preventDefault();
		await loadAccount(actor);
	}

	async function loadAccount(input: string) {
		const identifier = input.trim().replace(/^@/, '');
		if (!identifier) return;
		const currentRequest = ++requestId;
		loading = true;
		searched = true;
		error = undefined;
		notebooks = [];
		account = undefined;
		try {
			const resolved = await loadMiniDoc(identifier);
			if (!resolved) throw new Error(`Could not resolve ${identifier}`);
			const client = new Client({ handler: simpleFetchHandler({ service: resolved.pds }) });
			const [notebookRecords, noteRecords] = await Promise.all([
				listRecords({
					did: resolved.did,
					collection: NOTEBOOK_COLLECTION,
					client,
					limit: 1_000
				}),
				listRecords({
					did: resolved.did,
					collection: NOTE_COLLECTION,
					client,
					limit: 1_000
				})
			]);
			if (requestId !== currentRequest) return;
			account = resolved;
			notebooks = assembleNotebooks({
				did: resolved.did,
				pds: resolved.pds,
				notebooks: notebookRecords.map(toListedRecord),
				notes: noteRecords.map(toListedRecord)
			});
			actor = resolved.handle === 'handle.invalid' ? resolved.did : resolved.handle;
			const url = new URL(window.location.href);
			url.searchParams.set('actor', actor);
			replaceState(url, {});
		} catch (cause) {
			if (requestId === currentRequest) {
				error = cause instanceof Error ? cause.message : String(cause);
			}
		} finally {
			if (requestId === currentRequest) loading = false;
		}
	}

	function toListedRecord(record: {
		uri: string;
		cid: string;
		value: Record<string, unknown>;
	}): ListedRecord {
		return { uri: record.uri, cid: record.cid, value: record.value };
	}

	function displayDate(value: string | undefined): string {
		if (!value) return '';
		const date = new Date(value);
		return Number.isNaN(date.valueOf())
			? value
			: new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' }).format(
					date
				);
	}

	function useSignedInAccount(did: Did) {
		actor = did;
		void loadAccount(did);
	}
</script>

<svelte:head>
	<title>Browse notebooks — Field Notes</title>
	<meta
		name="description"
		content="Read public Field Notes notebooks directly from an ATProto account's PDS."
	/>
</svelte:head>

<header class="site-header">
	<a class="brand" href="/" aria-label="Field Notes home">
		<span>🌿</span>
		<strong>Field Notes</strong>
	</a>
	<div class="account">
		{#if $user.did}
			<button class="text-button" onclick={() => useSignedInAccount($user.did!)}
				>My notebooks</button
			>
		{/if}
		<a class="nav-link" href="/">Create a notebook</a>
	</div>
</header>

<main class="viewer-main">
	<section class="hero viewer-hero">
		<p class="eyebrow">Public PDS reader</p>
		<h1>See what an account<br />has observed.</h1>
		<p>
			Enter an ATProto handle or DID. Field Notes reads the public notebook and note records
			directly from that account’s PDS—no login required.
		</p>
	</section>

	<section class="paper viewer-search-card">
		<form class="viewer-search" onsubmit={submit}>
			<div>
				<label for="viewer-actor">ATProto handle or DID</label>
				<input
					id="viewer-actor"
					bind:value={actor}
					placeholder="alice.bsky.social"
					autocomplete="off"
					required
				/>
			</div>
			<button class="primary" type="submit" disabled={loading}>
				{loading ? 'Loading…' : 'View notebooks'}
			</button>
		</form>
	</section>

	{#if error}
		<div class="notice error" role="alert">
			<div><strong>Could not load that account</strong><br />{error}</div>
			<button aria-label="Dismiss error" onclick={() => (error = undefined)}>×</button>
		</div>
	{/if}

	{#if loading}
		<section class="paper viewer-state">
			<p class="eyebrow">Reading repository</p>
			<h2>Loading public records…</h2>
		</section>
	{:else if account}
		<section class="viewer-account" aria-label="Loaded account">
			<div>
				<p class="eyebrow">Account</p>
				<h2>@{account.handle}</h2>
				<code>{account.did}</code>
			</div>
			<div class="viewer-count">
				<strong>{notebooks.length}</strong>
				<span>{notebooks.length === 1 ? 'notebook' : 'notebooks'}</span>
			</div>
		</section>

		{#if notebooks.length === 0}
			<section class="paper viewer-state empty-state">
				<p class="eyebrow">Nothing here yet</p>
				<h2>No Field Notes notebooks found</h2>
				<p>This account has no public records in the Field Notes notebook collection.</p>
			</section>
		{:else}
			<div class="remote-notebooks">
				{#each notebooks as notebook (notebook.uri)}
					<article class="paper remote-notebook">
						<header>
							<div>
								<p class="eyebrow">Field notebook</p>
								<h2>{notebook.title}</h2>
							</div>
							{#if notebook.updatedAt}
								<time datetime={notebook.updatedAt}>{displayDate(notebook.updatedAt)}</time>
							{/if}
						</header>

						<div class="remote-notes">
							{#if notebook.notes.length === 0}
								<p class="remote-notes-empty">No observations in this notebook.</p>
							{/if}
							{#each notebook.notes as note, index (note.uri)}
								<section class:missing-note={note.missing} class="remote-note">
									<div class="note-number">{String(index + 1).padStart(2, '0')}</div>
									<div>
										{#if note.imageUrl}
											<img
												src={note.imageUrl}
												alt="Attachment for this field note"
												loading="lazy"
											/>
										{/if}
										{#if note.missing}
											<p class="missing-copy">Referenced note {note.rkey} is unavailable.</p>
										{:else}
											<p>{note.text || 'No written observation.'}</p>
											{#if note.createdAt}
												<time datetime={note.createdAt}>{displayDate(note.createdAt)}</time>
											{/if}
										{/if}
									</div>
								</section>
							{/each}
						</div>

						<footer class="record-footer">
							<code>{notebook.uri}</code>
							<small>{notebook.cid}</small>
						</footer>
					</article>
				{/each}
			</div>
		{/if}
	{:else if searched}
		<section class="paper viewer-state"><h2>No account loaded</h2></section>
	{/if}
</main>

<footer>
	<p>Records and images are loaded directly from the account’s public PDS.</p>
	<p><a class="nav-link" href="/">Create your own Field Notes notebook</a></p>
</footer>
