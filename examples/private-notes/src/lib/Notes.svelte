<script lang="ts">
	import { untrack } from 'svelte';
	import {
		PersonalDataError,
		type CollectionValue,
		type PersonalData,
		type PersonalEntry
	} from 'local-atproto';
	import { collectionStore, syncStore } from '@svelte-atproto/local';
	import { ComExampleNote } from './personal-lexicons/index.js';
	import { atproto, session } from './atproto.js';

	let { data }: { data: PersonalData } = $props();
	const notes = $derived(data.collection(ComExampleNote.mainSchema));
	const entries = $derived(collectionStore(notes));
	const sync = $derived(syncStore(data));
	type Entry = PersonalEntry<CollectionValue<typeof ComExampleNote.mainSchema>>;
	let selected = $state(''),
		text = $state(''),
		error = $state('');
	let dirty = $state(false),
		busy = $state(false),
		conflict = $state(false),
		queued = $state(0);
	let baseline: Entry | undefined;
	let chain = Promise.resolve(),
		sequence = 0;

	function load(entry: Entry) {
		if (!entry.valid) return;
		selected = entry.id;
		text = entry.value.text;
		baseline = entry;
		dirty = conflict = false;
		error = '';
	}
	function failed(cause: unknown) {
		error = cause instanceof Error ? cause.message : 'Could not save locally.';
		conflict = cause instanceof PersonalDataError && cause.code === 'stale-record';
	}
	async function current() {
		const entry = await notes.get(selected);
		if (
			!entry?.valid ||
			!baseline?.valid ||
			entry.value.text !== baseline.value.text ||
			entry.value.title !== baseline.value.title
		)
			throw new PersonalDataError(
				'stale-record',
				'This note changed elsewhere. Reload it before saving.'
			);
		return entry;
	}
	function save() {
		const value = { text, title: text.split('\n')[0]!.slice(0, 100) },
			edit = ++sequence;
		dirty = true;
		queued++;
		chain = chain
			.catch(() => {})
			.then(async () => {
				const entry = await current();
				baseline = await notes.put(selected, value, { expectedRevision: entry.revision });
				if (edit === sequence) {
					dirty = conflict = false;
					error = '';
				}
			})
			.catch((cause) => {
				failed(cause);
				throw cause;
			})
			.finally(() => {
				queued--;
			});
		void chain.catch(() => {});
	}
	async function act(task: () => Promise<void>) {
		if (busy) return;
		busy = true;
		try {
			await chain;
			if (!dirty) await task();
		} catch (cause) {
			failed(cause);
		} finally {
			busy = false;
		}
	}
	async function select(id: string) {
		await act(async () => {
			const entry = await notes.get(id);
			if (entry) load(entry);
		});
	}
	async function create() {
		await act(async () => {
			const id = await notes.create({ title: '', text: '' });
			load((await notes.get(id))!);
		});
	}
	async function remove() {
		await act(async () => {
			const entry = await current();
			await notes.delete(selected, { expectedRevision: entry.revision });
			selected = text = '';
			baseline = undefined;
		});
	}
	async function reload() {
		if (dirty && !confirm('Discard unsaved changes and reload this note?')) return;
		busy = true;
		try {
			const entry = await notes.get(selected);
			if (entry) load(entry);
			else {
				selected = text = error = '';
				baseline = undefined;
				dirty = conflict = false;
			}
			chain = Promise.resolve();
		} catch (cause) {
			failed(cause);
		} finally {
			busy = false;
		}
	}
	$effect(() => {
		const list = $entries.data;
		const first = list.find((entry) => entry.valid);
		if (!selected && !busy && first)
			untrack(() => {
				void select(first.id);
			});
		const entry = list.find((entry) => entry.id === selected);
		if (entry && !dirty && !queued && !busy && entry.revision !== baseline?.revision)
			untrack(() => load(entry));
	});
	const reconnect = $derived(
		$sync.status === 'local-only' || $sync.error?.code === 'auth-required'
	);
	const status = $derived(
		queued
			? 'Saving…'
			: dirty
				? 'Not saved'
				: $sync.status === 'syncing'
					? 'Syncing…'
					: $sync.status === 'local-only' || $sync.status === 'error'
						? 'Local only'
						: !$sync.pendingCount && $sync.lastSyncedAt
							? 'Synced'
							: 'Saved locally'
	);
</script>

<div class="notes-app">
	<div class="toolbar">
		{#if selected}<button
				disabled={busy}
				onclick={() => {
					void remove();
				}}
				aria-label="Delete note">Delete</button
			>{/if}
		<span class="status" title={$sync.error?.message} role="status">{status}</span>
		{#if reconnect}
			<button
				disabled={busy}
				onclick={() => {
					void act(() => atproto.login(data.did));
				}}>Reconnect</button
			>
		{:else if $sync.status === 'error'}
			<button
				onclick={() => {
					void data.sync().catch(() => {});
				}}>Retry</button
			>
		{/if}
		<button
			disabled={busy}
			onclick={() => {
				void act(() => session.logout());
			}}>Sign out</button
		>
	</div>
	{#if error || $entries.error}
		<p class="message" role="alert">
			{error || 'Could not read local notes.'}
			{#if conflict}<button
					disabled={busy || queued > 0}
					onclick={() => {
						void reload();
					}}>Reload note</button
				>{/if}
		</p>
	{/if}
	<div class="workspace">
		<nav aria-label="Notes">
			<button
				disabled={busy}
				onclick={() => {
					void create();
				}}>New note</button
			>
			{#each $entries.data as entry (entry.id)}
				<button
					class:active={entry.id === selected}
					aria-current={entry.id === selected ? 'page' : undefined}
					disabled={!entry.valid || busy}
					onclick={() => {
						void select(entry.id);
					}}>{entry.valid ? entry.value.title || 'Untitled' : 'Unsupported note'}</button
				>
			{/each}
		</nav>
		<main class="editor">
			{#if selected}<textarea
					aria-label="Note"
					placeholder="Write a note…"
					value={text}
					oninput={(event) => {
						text = event.currentTarget.value;
						save();
					}}
					disabled={busy}></textarea>{/if}
		</main>
	</div>
</div>
