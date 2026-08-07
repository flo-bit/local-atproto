<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import type { Client } from '@atcute/client';
	import type { Did } from '@atcute/lexicons';
	import { createAtcutePublisher } from 'atproto-record-outbox/atcute';
	import {
		OutboxError,
		type AtprotoOutbox,
		type PublicationProgress,
		type PublicationResult,
		type RepoPublisher,
		type Workspace
	} from 'atproto-record-outbox';
	import { atproto, FIELD_NOTES_IMAGE_MIME_TYPES } from '$lib/atproto.js';
	import { ACTIVE_WORKSPACE_KEY, getOutbox } from '$lib/outbox.js';
	import OutboxInspector from '$lib/OutboxInspector.svelte';
	import {
		createNotebook,
		createNote,
		latestBaseline,
		planWrites,
		restoreDraft,
		resumablePublication,
		touchDraft,
		touchNote,
		type NotebookDraft,
		type NoteDraft
	} from '$lib/model.js';

	const { user } = atproto;
	const MAX_IMAGE_SIZE = 10_000_000;

	let outbox = $state<AtprotoOutbox>();
	let workspace = $state<Workspace>();
	let draft = $state<NotebookDraft>();
	let loading = $state(true);
	let localStatus = $state('Opening local workspace…');
	let error = $state<string>();
	let loginHandle = $state('');
	let showLogin = $state(false);
	let showConfirmation = $state(false);
	let publishing = $state(false);
	let progress = $state<PublicationProgress>();
	let result = $state<PublicationResult>();
	let failedAttemptId = $state<string>();
	let failAfterFirstOperation = $state(false);
	let readback = $state<unknown[]>();
	let previews = $state<Record<string, string>>({});
	let saveRequested = false;
	let saveLoop: Promise<void> | undefined;
	let restoredPublicationKey = '';

	$effect(() => {
		const did = $user.did;
		const currentWorkspace = workspace;
		if (!$user.isLoggedIn || !did || !currentWorkspace || publishing) {
			if (!$user.isLoggedIn) {
				restoredPublicationKey = '';
				failedAttemptId = undefined;
				result = undefined;
			}
			return;
		}
		showLogin = false;
		const key = `${currentWorkspace.id}:${did}`;
		if (restoredPublicationKey === key) return;
		restoredPublicationKey = key;
		void restoreAccountPublications(currentWorkspace, did, key);
	});

	onMount(() => {
		let active = true;
		void initialize().catch((cause) => {
			if (active) error = message(cause);
		});
		return () => {
			active = false;
		};
	});

	onDestroy(() => {
		for (const url of Object.values(previews)) URL.revokeObjectURL(url);
	});

	async function initialize() {
		outbox = await getOutbox();
		const remembered = localStorage.getItem(ACTIVE_WORKSPACE_KEY);
		workspace = remembered ? await outbox.getWorkspace(remembered) : undefined;
		if (!workspace) [workspace] = await outbox.listWorkspaces();
		if (!workspace) {
			workspace = await outbox.createWorkspace({ label: 'Field Notes notebook' });
		}
		localStorage.setItem(ACTIVE_WORKSPACE_KEY, workspace.id);
		const writes = await outbox.listWrites(workspace.id);
		draft = restoreDraft(writes);
		if (!draft) {
			draft = createNotebook();
			draft.notes.push(createNote());
			await saveNow();
		}
		await loadPreviews();
		localStatus = 'Saved in this browser';
		loading = false;
	}

	async function restoreAccountPublications(
		currentWorkspace: Workspace,
		targetDid: Did,
		key: string
	) {
		if (!outbox) return;
		try {
			const attempts = await outbox.listPublications({
				workspaceId: currentWorkspace.id,
				targetDid
			});
			if (restoredPublicationKey !== key) return;
			const resumable = resumablePublication(attempts);
			const succeeded = attempts.find((attempt) => attempt.status === 'succeeded');
			const restoredResult = succeeded
				? await outbox.getPublicationResult(succeeded.id)
				: undefined;
			if (restoredPublicationKey !== key) return;
			failedAttemptId = resumable?.id;
			result = restoredResult;
			showConfirmation = currentWorkspace.phase === 'ready' && !resumable;
		} catch (cause) {
			if (restoredPublicationKey === key) error = message(cause);
		}
	}

	function scheduleSave() {
		localStatus = 'Saving locally…';
		// Start persistence in the same event turn. A debounce window can discard
		// the final edit when the page reloads or navigates away.
		void saveNow().catch(() => {});
	}

	function saveNow(): Promise<void> {
		saveRequested = true;
		if (!saveLoop) {
			saveLoop = persistRequestedSaves().finally(() => {
				saveLoop = undefined;
			});
		}
		return saveLoop;
	}

	async function persistRequestedSaves(): Promise<void> {
		try {
			// Coalesce rapid input while still ensuring the newest state gets a turn
			// after any write already in progress.
			while (saveRequested) {
				saveRequested = false;
				if (!outbox || !workspace || !draft) continue;
				const baseline = $user.did
					? await latestBaseline(outbox, workspace.id, $user.did)
					: undefined;
				workspace = await outbox.replaceWrites(
					workspace.id,
					planWrites(draft, baseline, $user.did ?? undefined)
				);
				localStatus = 'Saved in this browser';
			}
		} catch (cause) {
			error = message(cause);
			localStatus = 'Local save failed';
			throw cause;
		}
	}

	function updateTitle(value: string) {
		if (!draft) return;
		draft.title = value;
		touchDraft(draft);
		scheduleSave();
	}

	function updateNote(note: NoteDraft, value: string) {
		note.text = value;
		touchNote(note);
		if (draft) touchDraft(draft);
		scheduleSave();
	}

	function addNote() {
		if (!draft) return;
		draft.notes.push(createNote());
		touchDraft(draft);
		scheduleSave();
	}

	async function addImage(note: NoteDraft, event: Event) {
		const input = event.currentTarget as HTMLInputElement;
		const file = input.files?.[0];
		if (!file || !outbox || !draft) return;
		error = undefined;
		try {
			if (!FIELD_NOTES_IMAGE_MIME_TYPES.some((mimeType) => mimeType === file.type)) {
				throw new Error('Choose a PNG, JPEG, WebP, or GIF image');
			}
			if (file.size > MAX_IMAGE_SIZE) throw new Error('Images must be 10 MB or smaller');
			const ref = await outbox.addBlob(file, { name: file.name });
			note.image = ref;
			touchNote(note);
			touchDraft(draft);
			setPreview(note.id, URL.createObjectURL(file));
			await saveNow();
		} catch (cause) {
			error = message(cause);
		} finally {
			input.value = '';
		}
	}

	function removeImage(note: NoteDraft) {
		delete note.image;
		setPreview(note.id, undefined);
		touchNote(note);
		if (draft) touchDraft(draft);
		scheduleSave();
	}

	function removeNote(note: NoteDraft) {
		if (!draft) return;
		draft.notes = draft.notes.filter((item) => item.id !== note.id);
		setPreview(note.id, undefined);
		touchDraft(draft);
		scheduleSave();
	}

	async function requestPublish() {
		if (!outbox || !workspace) return;
		error = undefined;
		await saveNow();
		workspace = await outbox.markReady(workspace.id);
		if ($user.isLoggedIn) showConfirmation = true;
		else showLogin = true;
	}

	async function signIn(event: SubmitEvent) {
		event.preventDefault();
		if (!loginHandle.trim()) return;
		error = undefined;
		try {
			await requestPublish();
			await atproto.login(loginHandle.trim());
		} catch (cause) {
			error = message(cause);
		}
	}

	async function signUp() {
		error = undefined;
		try {
			await requestPublish();
			await atproto.signup();
		} catch (cause) {
			error = message(cause);
		}
	}

	async function signOut() {
		error = undefined;
		try {
			await atproto.logout();
			if (outbox && workspace && draft) {
				workspace = await outbox.replaceWrites(workspace.id, planWrites(draft));
			}
		} catch (cause) {
			error = message(cause);
		}
	}

	async function confirmPublication() {
		if (!outbox || !workspace || !$user.did || !$user.client) return;
		publishing = true;
		showConfirmation = false;
		error = undefined;
		progress = undefined;
		try {
			await saveNow();
			const attempt = await outbox.createPublication(workspace.id, { targetDid: $user.did });
			failedAttemptId = attempt.id;
			let publisher: RepoPublisher = createAtcutePublisher({
				did: $user.did,
				client: $user.client
			});
			if (failAfterFirstOperation) {
				publisher = failOnceAfterOneOperation(publisher);
				failAfterFirstOperation = false;
			}
			result = await outbox.publish(attempt.id, publisher, {
				onProgress: (value) => (progress = value)
			});
			failedAttemptId = undefined;
			workspace = await outbox.markEditing(workspace.id);
			localStatus = 'Published — local workspace retained';
		} catch (cause) {
			error = message(cause);
		} finally {
			publishing = false;
		}
	}

	async function retryPublication() {
		if (!outbox || !failedAttemptId || !$user.did || !$user.client) return;
		publishing = true;
		error = undefined;
		try {
			result = await outbox.retryPublication(
				failedAttemptId,
				createAtcutePublisher({ did: $user.did, client: $user.client }),
				{ onProgress: (value) => (progress = value) }
			);
			failedAttemptId = undefined;
			if (workspace) workspace = await outbox.markEditing(workspace.id);
			localStatus = 'Published after retry';
		} catch (cause) {
			error = message(cause);
		} finally {
			publishing = false;
		}
	}

	async function readPublishedRecords() {
		if (!result || !$user.client || !$user.did) return;
		error = undefined;
		try {
			readback = await Promise.all(
				result.puts.map(async (record) => {
					const response = await ($user.client as Client).get('com.atproto.repo.getRecord', {
						params: {
							repo: $user.did!,
							collection: record.collection,
							rkey: record.rkey
						}
					});
					if (!response.ok) throw new Error(response.data.message ?? response.data.error);
					return response.data;
				})
			);
		} catch (cause) {
			error = message(cause);
		}
	}

	async function startNewNotebook() {
		if (!outbox) return;
		if (!confirm('Start a new local notebook? The current workspace will remain in IndexedDB.'))
			return;
		workspace = await outbox.createWorkspace({ label: 'Field Notes notebook' });
		localStorage.setItem(ACTIVE_WORKSPACE_KEY, workspace.id);
		draft = createNotebook();
		draft.notes.push(createNote());
		result = undefined;
		readback = undefined;
		failedAttemptId = undefined;
		for (const id of Object.keys(previews)) setPreview(id, undefined);
		await saveNow();
	}

	async function loadPreviews() {
		if (!outbox || !draft) return;
		for (const note of draft.notes) {
			if (!note.image) continue;
			const blob = await outbox.getBlob(note.image.key);
			if (blob) setPreview(note.id, URL.createObjectURL(blob));
		}
	}

	function setPreview(noteId: string, url: string | undefined) {
		const old = previews[noteId];
		if (old) URL.revokeObjectURL(old);
		if (url) previews[noteId] = url;
		else delete previews[noteId];
	}

	function failOnceAfterOneOperation(publisher: RepoPublisher): RepoPublisher {
		let completed = 0;
		const before = () => {
			if (completed >= 1) {
				throw new OutboxError('network', 'Field Notes simulated an interrupted publication', {
					retryable: true
				});
			}
		};
		return {
			did: publisher.did,
			async uploadBlob(input) {
				before();
				const value = await publisher.uploadBlob(input);
				completed += 1;
				return value;
			},
			async putRecord(input) {
				before();
				const value = await publisher.putRecord(input);
				completed += 1;
				return value;
			},
			async deleteRecord(input) {
				before();
				await publisher.deleteRecord(input);
				completed += 1;
			}
		};
	}

	function message(cause: unknown): string {
		return cause instanceof Error ? cause.message : String(cause);
	}
</script>

<svelte:head>
	<title>Field Notes — local-first ATProto demo</title>
	<meta
		name="description"
		content="Create a photo notebook before signing in, then publish it to your ATProto repo."
	/>
</svelte:head>

<header class="site-header">
	<a class="brand" href="/" aria-label="Field Notes home">
		<span>🌿</span>
		<strong>Field Notes</strong>
	</a>
	<div class="account">
		<a class="nav-link" href="/view">Browse notebooks</a>
		{#if $user.isInitializing}
			<span>Checking account…</span>
		{:else if $user.isLoggedIn}
			<span class="did">{$user.did}</span>
			<button class="text-button" onclick={signOut}>Sign out</button>
		{:else}
			<span>Local mode</span>
		{/if}
	</div>
</header>

<main>
	<section class="hero">
		<p class="eyebrow">ATProto Outbox prototype</p>
		<h1>Make the notebook first.<br />Choose an account later.</h1>
		<p>
			Everything is saved as ATProto-shaped records in IndexedDB. Nothing leaves this browser until
			you explicitly publish it.
		</p>
	</section>

	{#if error}
		<div class="notice error" role="alert">
			<div><strong>Something needs attention</strong><br />{error}</div>
			<button aria-label="Dismiss error" onclick={() => (error = undefined)}>×</button>
		</div>
	{/if}

	{#if loading || !draft || !workspace || !outbox}
		<section class="paper loading-card">Opening your local notebook…</section>
	{:else}
		<section class="editor paper">
			<div class="editor-heading">
				<div>
					<label for="notebook-title">Notebook title</label>
					<input
						id="notebook-title"
						class="title-input"
						value={draft.title}
						oninput={(event) => updateTitle(event.currentTarget.value)}
					/>
				</div>
				<span class="local-status"><i></i>{localStatus}</span>
			</div>

			<div class="notes">
				{#each draft.notes as note, index (note.id)}
					<article class="note">
						<div class="note-number">{String(index + 1).padStart(2, '0')}</div>
						{#if previews[note.id]}
							<img src={previews[note.id]} alt="Local note attachment" />
						{/if}
						<textarea
							value={note.text}
							placeholder="What did you notice?"
							aria-label="Note text"
							oninput={(event) => updateNote(note, event.currentTarget.value)}></textarea>
						<div class="note-actions">
							<label class="text-button file-button">
								{note.image ? 'Replace photo' : 'Add photo'}
								<input
									type="file"
									accept={FIELD_NOTES_IMAGE_MIME_TYPES.join(',')}
									onchange={(event) => addImage(note, event)}
								/>
							</label>
							{#if note.image}
								<button class="text-button" onclick={() => removeImage(note)}>Remove photo</button>
							{/if}
							<button class="text-button danger" onclick={() => removeNote(note)}
								>Delete note</button
							>
						</div>
					</article>
				{/each}
			</div>

			<button class="add-note" onclick={addNote}>＋ Add another note</button>

			<div class="publish-bar">
				<div>
					<strong>{draft.notes.length} {draft.notes.length === 1 ? 'note' : 'notes'}</strong>
					<span>Workspace {workspace.id.slice(0, 8)}…</span>
				</div>
				<button class="primary" onclick={requestPublish} disabled={publishing}>
					{result ? 'Publish changes' : 'Publish to ATProto'}
				</button>
			</div>
		</section>

		{#if showLogin && !$user.isLoggedIn}
			<section class="dialog paper">
				<p class="eyebrow">Your notebook is safe locally</p>
				<h2>Sign in only when you’re ready to publish</h2>
				<form onsubmit={signIn}>
					<label for="handle">ATProto handle or DID</label>
					<div class="login-row">
						<input id="handle" bind:value={loginHandle} placeholder="alice.bsky.social" required />
						<button class="primary" type="submit">Continue</button>
					</div>
				</form>
				<button class="text-button" onclick={signUp}>Create an account instead</button>
			</section>
		{/if}

		{#if showConfirmation && $user.did}
			<section class="dialog paper confirmation">
				<p class="eyebrow">Account confirmation</p>
				<h2>Publish this notebook to this repo?</h2>
				<code>{$user.did}</code>
				<p>
					This writes {draft.notes.length + 1} records and any local photos. It does not delete the browser
					copy.
				</p>
				<div class="dialog-actions">
					<button class="primary" onclick={confirmPublication}>Yes, publish</button>
					<button class="secondary" onclick={() => (showConfirmation = false)}>Not now</button>
				</div>
			</section>
		{/if}

		{#if publishing || progress || failedAttemptId}
			<section class="paper progress-card">
				<div>
					<p class="eyebrow">Publication attempt</p>
					<h2>{publishing ? 'Publishing…' : failedAttemptId ? 'Interrupted' : 'Complete'}</h2>
				</div>
				{#if progress}
					<div class="progress-track">
						<span style={`width: ${(progress.completed / Math.max(progress.total, 1)) * 100}%`}
						></span>
					</div>
					<p>{progress.phase} · {progress.completed}/{progress.total}</p>
				{/if}
				{#if failedAttemptId && !publishing}
					<button class="primary" onclick={retryPublication}>Retry from checkpoint</button>
				{/if}
			</section>
		{/if}

		{#if result}
			<section class="paper published-card">
				<p class="eyebrow">Published</p>
				<h2>{result.puts.length} records written to your repo</h2>
				<ul>
					{#each result.puts as record}
						<li><code>{record.uri}</code><small>{record.cid}</small></li>
					{/each}
				</ul>
				<div class="dialog-actions">
					<button class="secondary" onclick={readPublishedRecords}>Read back from PDS</button>
					<button class="text-button" onclick={startNewNotebook}>Start another notebook</button>
				</div>
				{#if readback}
					<details>
						<summary>PDS readback</summary>
						<pre>{JSON.stringify(readback, null, 2)}</pre>
					</details>
				{/if}
			</section>
		{/if}

		<section class="test-controls paper">
			<div>
				<p class="eyebrow">Resilience test</p>
				<h2>Try the retry path</h2>
				<p>The next publication will stop after one successful network operation.</p>
			</div>
			<label class="switch">
				<input type="checkbox" bind:checked={failAfterFirstOperation} />
				<span>Interrupt next publish</span>
			</label>
		</section>

		{#key workspace.id}
			<OutboxInspector {outbox} workspaceId={workspace.id} />
		{/key}
	{/if}
</main>

<footer>
	<p>Field Notes is a test application for <strong>ATProto Outbox</strong>.</p>
	<p>Unpublished data stays in this browser’s IndexedDB and may be lost if site data is cleared.</p>
</footer>
