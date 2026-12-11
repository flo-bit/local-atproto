<script lang="ts">
	import { untrack } from 'svelte';
	import {
		SpacesError,
		type AtprotoBlob,
		type CollectionValue,
		type Entry,
		type Spaces
	} from '@atmo-dev/local-atproto';
	import { collectionStore, conflictsStore, syncStore } from '@svelte-atproto/local';
	import { ComExampleNote } from './lexicons/index.js';
	import { atproto, session } from './atproto.js';

	// One note is one space holding one record with this key.
	const RKEY = 'self';
	let { data }: { data: Spaces } = $props();
	const notes = $derived(data.collection(ComExampleNote.mainSchema));
	const entries = $derived(collectionStore(notes));
	const copies = $derived(conflictsStore(data));
	const sync = $derived(syncStore(data));
	type Note = Entry<CollectionValue<typeof ComExampleNote.mainSchema>>;
	let selected = $state(''),
		text = $state(''),
		error = $state('');
	let image = $state<AtprotoBlob>(),
		imageUrl = $state('');
	let dirty = $state(false),
		busy = $state(false),
		stale = $state(false),
		queued = $state(0);
	let baseline: Note | undefined;
	let chain = Promise.resolve(),
		sequence = 0;
	const copy = $derived(
		$copies.data.find((c) => c.key === selected && c.kind !== 'space-delete-cancelled')
	);
	const orphans = $derived(
		$copies.data.filter((c) => c.kind === 'space-deleted' && c.local && c.key !== selected)
	);

	function load(entry: Note) {
		if (!entry.valid) return;
		selected = entry.key;
		text = entry.value.text;
		image = entry.value.image as AtprotoBlob | undefined;
		baseline = entry;
		dirty = stale = false;
		error = '';
	}
	function failed(cause: unknown) {
		error = cause instanceof Error ? cause.message : 'Could not save locally.';
		stale = cause instanceof SpacesError && cause.code === 'stale-record';
	}
	// `picture`: omitted = the image of the note being edited; null = none.
	const value = (body: string, picture: AtprotoBlob | null | undefined = image ?? null) => ({
		text: body,
		title: body.split('\n')[0]!.slice(0, 100),
		...(picture ? { image: $state.snapshot(picture) } : {})
	});
	async function attach(file: File | undefined) {
		if (!file) return;
		const target = data,
			key = selected;
		await act(async () => {
			const picture = await target.blobs.add(file);
			if (target !== data || key !== selected) return;
			image = picture;
			save();
			await chain;
		});
	}
	$effect(() => {
		const ref = image,
			space = selected;
		let url = '';
		let current = true;
		if (ref && space)
			void data.blobs
				.get($state.snapshot(ref), { space })
				.then((blob) => {
					if (!current || !blob) return;
					url = URL.createObjectURL(blob);
					imageUrl = url;
				})
				.catch(() => {});
		return () => {
			current = false;
			imageUrl = '';
			if (url) URL.revokeObjectURL(url);
		};
	});
	function save() {
		const key = selected,
			next = value(text),
			edit = ++sequence;
		dirty = true;
		queued++;
		chain = chain
			.catch(() => {})
			.then(async () => {
				baseline = await notes.put(key, RKEY, next, {
					expectedRevision: baseline?.revision ?? 0
				});
				if (edit === sequence) {
					dirty = stale = false;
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
	async function select(key: string) {
		await act(async () => {
			const entry = await notes.get(key, RKEY);
			if (entry) load(entry);
		});
	}
	async function create(body = '', picture: AtprotoBlob | null = null) {
		const key = crypto.randomUUID();
		// The space and its record are saved together: no empty note can be left behind.
		await data.batch([{ type: 'create-space', key }, notes.putOp(key, RKEY, value(body, picture))]);
		load((await notes.get(key, RKEY))!);
	}
	async function remove() {
		await act(async () => {
			await data.deleteSpace(selected);
			selected = text = '';
			baseline = image = undefined;
		});
	}
	async function reload() {
		busy = true;
		try {
			const entry = await notes.get(selected, RKEY);
			if (entry) load(entry);
			else {
				selected = text = error = '';
				baseline = undefined;
				dirty = stale = false;
			}
			chain = Promise.resolve();
		} catch (cause) {
			failed(cause);
		} finally {
			busy = false;
		}
	}
	/** Put the losing local version back as the note's content. */
	async function restore(id: string, local: Record<string, unknown> | null) {
		await act(async () => {
			if (local)
				load(
					await notes.put(
						selected,
						RKEY,
						value(String(local.text ?? ''), (local.image as AtprotoBlob | undefined) ?? null),
						{ replaceInvalid: true }
					)
				);
			await data.conflicts.resolve(id);
		});
	}
	$effect(() => {
		const list = $entries.data;
		const first = list.find((entry) => entry.valid);
		if (!selected && !busy && first)
			untrack(() => {
				void select(first.key);
			});
		const entry = list.find((entry) => entry.key === selected);
		if (selected && !$entries.loading && !entry && !dirty && !queued && !busy)
			untrack(() => {
				selected = text = '';
				baseline = undefined;
			});
		if (entry && !dirty && !queued && !busy && entry.revision !== baseline?.revision)
			untrack(() => load(entry));
	});
	const reconnect = $derived(
		$sync.status === 'local-only' ||
			$sync.error?.code === 'auth-required' ||
			$sync.error?.code === 'permission-required'
	);
	const status = $derived(
		queued
			? 'Saving…'
			: dirty
				? 'Not saved'
				: // Offline or signed out is said first: a load that cannot go on is not loading.
					$sync.status === 'local-only' || $sync.status === 'error'
					? 'Local only'
					: $sync.loadingSpaces
						? `Loading ${$sync.spaceCount - $sync.loadingSpaces} of ${$sync.spaceCount}`
						: $sync.status === 'syncing'
							? 'Syncing…'
							: $sync.errorSpaces
								? `${$sync.errorSpaces} not synced`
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
			>
			<label class="file"
				>{image ? 'Replace image' : 'Add image'}<input
					type="file"
					accept="image/*"
					disabled={busy}
					onchange={(event) => {
						void attach(event.currentTarget.files?.[0]);
						event.currentTarget.value = '';
					}}
				/></label
			>{/if}
		<span class="status" title={$sync.error?.message} role="status">{status}</span>
		{#if reconnect}
			<button
				disabled={busy}
				onclick={() => {
					void act(() => atproto.login(data.did));
				}}>Reconnect</button
			>
		{:else if $sync.error?.code === 'remote-missing'}
			<button
				onclick={() => {
					if (confirm('Your account has no notes any more. Remove them from this browser too?'))
						void data.sync({ acceptRemoteDeletions: true }).catch(() => {});
				}}>Notes are gone from your account</button
			>
		{:else if $sync.status === 'error' || $sync.errorSpaces}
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
			{#if stale}<button
					disabled={busy || queued > 0}
					onclick={() => {
						void reload();
					}}>Reload note</button
				>{/if}
		</p>
	{/if}
	{#if copy}
		<p class="message" role="alert">
			{copy.remote
				? 'Another device changed this note.'
				: 'Another device deleted this note’s text.'}
			{#if copy.local}Your version: “{String(copy.local.text ?? '').slice(0, 80)}”{/if}
			<button
				disabled={busy}
				onclick={() => {
					void restore(copy.id, copy.local);
				}}>Use mine</button
			>
			<button
				disabled={busy}
				onclick={() => {
					void data.conflicts.resolve(copy.id);
				}}>Discard mine</button
			>
		</p>
	{/if}
	{#each $copies.data.filter((c) => c.kind === 'space-delete-cancelled') as cancelled (cancelled.id)}
		<p class="message" role="alert">
			A note changed on the server and wasn’t deleted.
			<button disabled={busy} onclick={() => void data.conflicts.resolve(cancelled.id)}
				>Dismiss</button
			>
		</p>
	{/each}
	{#each orphans as orphan (orphan.id)}
		<p class="message" role="alert">
			A note you edited was deleted on another device: “{String(orphan.local?.text ?? '').slice(
				0,
				80
			)}”
			<button
				disabled={busy}
				onclick={() => {
					void act(async () => {
						let picture = (orphan.local?.image as AtprotoBlob | undefined) ?? null;
						if (picture && !(await data.blobs.get(picture, { cachedOnly: true }))) {
							if (
								!confirm(
									'The image is not on this device. Keep just the text and discard the original?'
								)
							)
								return;
							picture = null;
						}
						await create(String(orphan.local?.text ?? ''), picture);
						await data.conflicts.resolve(orphan.id);
					});
				}}>Keep as a new note</button
			>
			<button
				disabled={busy}
				onclick={() => {
					void data.conflicts.resolve(orphan.id);
				}}>Discard</button
			>
		</p>
	{/each}
	<div class="workspace">
		<nav aria-label="Notes">
			<button
				disabled={busy}
				onclick={() => {
					void act(() => create());
				}}>New note</button
			>
			{#each $entries.data as entry (entry.space)}
				<button
					class:active={entry.key === selected}
					aria-current={entry.key === selected ? 'page' : undefined}
					disabled={!entry.valid || busy}
					onclick={() => {
						void select(entry.key);
					}}>{entry.valid ? entry.value.title || 'Untitled' : 'Unsupported note'}</button
				>
			{/each}
		</nav>
		<main class="editor">
			{#if selected && imageUrl}<img src={imageUrl} alt="Attached to this note" />{/if}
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
