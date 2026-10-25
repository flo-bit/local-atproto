<script lang="ts">
	import { onDestroy, onMount } from 'svelte';
	import type { Client } from '@atcute/client';
	import type { Did } from '@atcute/lexicons';
	import { createAtcutePublisher } from 'local-atproto/atcute';
	import { loadMiniDoc } from '@svelte-atproto/oauth/helper';
	import {
		OutboxError,
		type AtprotoOutbox,
		type PublicationAttempt,
		type PublicationPreview,
		type StagedWrite,
		type PublicationProgress,
		type PublicationResult,
		type RepoPublisher,
		type Workspace
	} from 'local-atproto';
	import { atproto, FIELD_NOTES_IMAGE_MIME_TYPES } from '$lib/atproto.js';
	import { ACTIVE_WORKSPACE_KEY, getOutbox } from '$lib/outbox.js';
	import OutboxInspector from '$lib/OutboxInspector.svelte';
	import { validateDraft } from '$lib/validation.js';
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
	const STORAGE_LIFECYCLE_MESSAGE =
		'Browser storage was upgraded or blocked by another tab. Close other tabs and reload; do not publish until your local save succeeds.';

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
	let failedAttempt = $state<PublicationAttempt>();
	let preparedPlan = $state<{
		targetDid: Did;
		handle?: string;
		revision: number;
		writes: StagedWrite[];
		preview: PublicationPreview;
	}>();
	let rebaseDid: Did | undefined;
	let failAfterFirstOperation = $state(false);
	let readback = $state<unknown[]>();
	let previews = $state<Record<string, string>>({});
	let saveRequested = false;
	let saveLoop: Promise<void> | undefined;
	let restoredPublicationKey = '';
	let alive = true;
	let unsubscribeOutbox: (() => void) | undefined;

	$effect(() => {
		const did = $user.did;
		const currentWorkspace = workspace;
		if (loading || !draft) return;
		if (!$user.isLoggedIn || !did || !currentWorkspace || publishing) {
			if (!$user.isLoggedIn) {
				restoredPublicationKey = '';
				failedAttemptId = undefined;
				failedAttempt = undefined;
				preparedPlan = undefined;
				showConfirmation = false;
				rebaseDid = undefined;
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
		alive = false;
		unsubscribeOutbox?.();
		for (const url of Object.values(previews)) URL.revokeObjectURL(url);
	});

	async function initialize() {
		outbox = await getOutbox(() => {
			if (alive) error = STORAGE_LIFECYCLE_MESSAGE;
		});
		if (!alive) return;
		if (error === STORAGE_LIFECYCLE_MESSAGE) error = undefined;
		unsubscribeOutbox = outbox.subscribe((event) => {
			if (event.type === 'storage-closed' || event.type === 'storage-blocked')
				error = STORAGE_LIFECYCLE_MESSAGE;
		});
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
			await saveNow(true);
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
			failedAttempt = resumable;
			progress = resumable ? await outbox.getPublicationProgress(resumable.id) : undefined;
			result = restoredResult;
			if (currentWorkspace.phase === 'ready' && !resumable) await prepareConfirmation();
		} catch (cause) {
			if (restoredPublicationKey === key) error = message(cause);
		}
	}

	function scheduleSave() {
		localStatus = 'Saving locally…';
		// Start persistence in the same event turn. A debounce window can discard
		// the final edit when the page reloads or navigates away.
		void saveNow(true).catch(() => {});
	}

	function saveNow(force = false): Promise<void> {
		saveRequested ||= force;
		if (!saveRequested && !saveLoop) return Promise.resolve();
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
				workspace = await outbox.replaceWrites(workspace.id, planWrites(draft), {
					expectedRevision: workspace.revision
				});
				localStatus = 'Saved in this browser';
			}
		} catch (cause) {
			// Keep unsaved content dirty. Publish/OAuth must retry persistence, not
			// mistake a previously rejected save promise for a completed save.
			saveRequested = true;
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
			await saveNow(true);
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
		if (!outbox || !workspace) return false;
		error = undefined;
		try {
			if (failedAttemptId)
				throw new Error('Resume or explicitly supersede the interrupted snapshot first.');
			if (draft) validateDraft(draft);
			await saveNow();
			workspace = await outbox.markReady(workspace.id);
			if ($user.isLoggedIn) await prepareConfirmation();
			else showLogin = true;
			return true;
		} catch (cause) {
			error = message(cause);
			return false;
		}
	}

	async function prepareConfirmation() {
		if (!outbox || !workspace || !draft || !$user.did || !$user.client) return;
		await saveNow();
		const targetDid = $user.did;
		const client = $user.client;
		const current = workspace;
		const snapshot = structuredClone($state.snapshot(draft));
		validateDraft(snapshot);
		const publisher = createAtcutePublisher({ did: targetDid, client });
		const [baseline, identity] = await Promise.all([
			latestBaseline(outbox, current.id, targetDid, publisher, rebaseDid === targetDid),
			loadMiniDoc(targetDid).catch(() => undefined)
		]);
		const writes = planWrites(snapshot, baseline, targetDid);
		const preview = await outbox.previewPublication(current.id, {
			targetDid,
			writes,
			expectedRevision: current.revision
		});
		if ($user.did !== targetDid || workspace.id !== current.id)
			throw new Error('Account or workspace changed; confirm again.');
		preparedPlan = {
			targetDid,
			...(identity?.handle && identity.handle !== 'handle.invalid'
				? { handle: identity.handle }
				: {}),
			revision: current.revision,
			writes,
			preview
		};
		showConfirmation = true;
	}

	async function signIn(event: SubmitEvent) {
		event.preventDefault();
		if (!loginHandle.trim()) return;
		error = undefined;
		try {
			if (!(await requestPublish())) return;
			await atproto.login(loginHandle.trim());
		} catch (cause) {
			error = message(cause);
		}
	}

	async function signUp() {
		error = undefined;
		try {
			if (!(await requestPublish())) return;
			await atproto.signup();
		} catch (cause) {
			error = message(cause);
		}
	}

	async function signOut() {
		error = undefined;
		try {
			await atproto.logout();
			preparedPlan = undefined;
			showConfirmation = false;
		} catch (cause) {
			error = message(cause);
		}
	}

	async function confirmPublication() {
		if (!outbox || !workspace || !preparedPlan || !$user.client) return;
		const plan = preparedPlan;
		const client = $user.client;
		if ($user.did !== plan.targetDid) {
			error = 'Account changed; please confirm again.';
			showConfirmation = false;
			return;
		}
		publishing = true;
		showConfirmation = false;
		error = undefined;
		progress = undefined;
		try {
			await saveNow();
			const attempt = await outbox.createPublication(workspace.id, {
				targetDid: plan.targetDid,
				writes: plan.writes,
				expectedRevision: plan.revision
			});
			failedAttemptId = attempt.id;
			failedAttempt = attempt;
			let publisher: RepoPublisher = createAtcutePublisher({ did: plan.targetDid, client });
			if (failAfterFirstOperation) {
				publisher = failOnceAfterOneOperation(publisher);
				failAfterFirstOperation = false;
			}
			result = await outbox.publish(attempt.id, publisher, {
				onProgress: (value) => (progress = value)
			});
			failedAttemptId = undefined;
			failedAttempt = undefined;
			rebaseDid = undefined;
			const newer = workspace.revision !== result.attempt.workspaceRevision;
			workspace = await outbox.markEditing(workspace.id);
			localStatus = newer
				? 'Snapshot published; newer local changes remain unpublished'
				: 'Published — local workspace retained';
		} catch (cause) {
			error = message(cause);
			if (failedAttemptId) failedAttempt = await outbox.getPublication(failedAttemptId);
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
			failedAttempt = undefined;
			const newer = workspace && workspace.revision !== result.attempt.workspaceRevision;
			if (workspace) workspace = await outbox.markEditing(workspace.id);
			localStatus = newer
				? 'Snapshot published; newer local changes remain unpublished'
				: 'Published after retry';
		} catch (cause) {
			error = message(cause);
			if (failedAttemptId) failedAttempt = await outbox.getPublication(failedAttemptId);
		} finally {
			publishing = false;
		}
	}

	async function supersedePublication() {
		if (!outbox || !failedAttemptId || !$user.did || !$user.client) return;
		const id = failedAttemptId;
		const publisher = createAtcutePublisher({ did: $user.did, client: $user.client });
		if (
			!confirm(
				'Review and supersede this snapshot? Completed remote writes are not rolled back. The next plan will use current remote records and may overwrite remote edits when you confirm it.'
			)
		)
			return;
		publishing = true;
		try {
			try {
				await outbox.reconcilePublication(id, publisher);
			} catch (cause) {
				if (!(cause instanceof OutboxError) || cause.code !== 'indeterminate') throw cause;
			}
			if ((await outbox.getPublication(id))?.status !== 'succeeded')
				await outbox.abandonPublication(id, { acceptUncertainOutcome: true });
			failedAttemptId = undefined;
			failedAttempt = undefined;
			rebaseDid = publisher.did;
			await prepareConfirmation();
		} catch (cause) {
			error = message(cause);
		} finally {
			publishing = false;
		}
	}

	async function reviewRemoteChanges() {
		const targetDid = $user.did;
		if (
			!targetDid ||
			!confirm(
				'Use current remote records as the baseline? After your next confirmation, publication can overwrite changes made elsewhere at this notebook’s keys.'
			)
		)
			return;
		try {
			rebaseDid = targetDid;
			await prepareConfirmation();
		} catch (cause) {
			error = message(cause);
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

	async function protectLocalStorage() {
		if (!outbox) return;
		try {
			localStatus = (await outbox.requestPersistentStorage())
				? 'Browser storage persistence granted'
				: 'Persistence not granted; keep a separate backup of important work';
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
		failedAttempt = undefined;
		preparedPlan = undefined;
		rebaseDid = undefined;
		for (const id of Object.keys(previews)) setPreview(id, undefined);
		await saveNow(true);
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
			...(publisher.getRecord ? { getRecord: publisher.getRecord.bind(publisher) } : {}),
			// Deliberately omit applyWrites so this control exercises sequential recovery.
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
			<button class="text-button" onclick={signOut} disabled={publishing}>Sign out</button>
		{:else}
			<span>Local mode</span>
		{/if}
	</div>
</header>

<main>
	<section class="hero">
		<p class="eyebrow">local-atproto prototype</p>
		<h1>Make the notebook first.<br />Choose an account later.</h1>
		<p>
			Everything is saved as ATProto-shaped records in IndexedDB. Nothing leaves this browser until
			you explicitly publish it.
		</p>
	</section>

	{#if error}
		<div class="notice error" role="alert">
			<div>
				<strong>Something needs attention</strong><br />{error}
				{#if $user.isLoggedIn && !failedAttemptId && !publishing}<br /><button
						class="text-button"
						onclick={reviewRemoteChanges}>Review existing remote records and re-plan</button
					>{/if}
			</div>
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

			<button class="text-button" onclick={protectLocalStorage}
				>Request persistent browser storage</button
			>
			<div class="publish-bar">
				<div>
					<strong>{draft.notes.length} {draft.notes.length === 1 ? 'note' : 'notes'}</strong>
					<span>Workspace {workspace.id.slice(0, 8)}…</span>
				</div>
				<button class="primary" onclick={requestPublish} disabled={publishing || !!failedAttemptId}>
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

		{#if showConfirmation && preparedPlan}
			<section class="dialog paper confirmation">
				<p class="eyebrow">Account confirmation</p>
				<h2>Publish this notebook to this repo?</h2>
				{#if preparedPlan.handle}<p><strong>@{preparedPlan.handle}</strong></p>{/if}
				<code>{preparedPlan.targetDid}</code>
				<p>
					{preparedPlan.preview.puts} puts, {preparedPlan.preview.deletes} deletes, and {preparedPlan
						.preview.blobs} photos. {preparedPlan.preview.creates} creates and {preparedPlan.preview
						.updates} CID-guarded updates. New records are create-only. The browser copy is retained.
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
					<p>
						Snapshot revision {failedAttempt?.workspaceRevision}; current local revision {workspace.revision}.
						Newer edits are not part of this retry.
					</p>
					{#if failedAttempt?.status === 'indeterminate'}<p>
							The remote outcome is uncertain. Resume will read the repository before sending
							anything else.
						</p>{/if}
					{#if failedAttempt?.error?.retryable !== false || failedAttempt?.status === 'prepared' || failedAttempt?.status === 'publishing'}
						<button class="primary" onclick={retryPublication}>Resume and reconcile snapshot</button
						>
					{/if}
					<button class="secondary" onclick={supersedePublication}
						>Review remote state and supersede</button
					>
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
					<button class="text-button" onclick={startNewNotebook} disabled={publishing}
						>Start another notebook</button
					>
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
	<p>Field Notes is a test application for <strong>local-atproto</strong>.</p>
	<p>Unpublished data stays in this browser’s IndexedDB and may be lost if site data is cleared.</p>
</footer>
