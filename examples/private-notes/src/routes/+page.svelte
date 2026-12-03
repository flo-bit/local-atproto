<script lang="ts">
	import { browser } from '$app/environment';
	import { atproto, session } from '$lib/atproto.js';
	import Notes from '$lib/Notes.svelte';
	const user = atproto.user;
	// Read only the public error code before auth.init() removes the callback fragment.
	const returnedError = browser
		? new URLSearchParams(window.location.hash.slice(1)).get('error')
		: null;
	const callbackError = $derived(
		$user.authorizationError === 'denied'
			? 'Sign-in was cancelled.'
			: $user.authorizationError
				? returnedError === 'invalid_scope'
					? 'Sign-in failed (invalid_scope). The app’s space Lexicon must be published and resolvable.'
					: 'Sign-in could not be completed. Please try again.'
				: ''
	);
	let identifier = $state('');
	let error = $state('');
	let signingIn = $state(false);
	async function login() {
		signingIn = true;
		error = '';
		try {
			await atproto.login(identifier || undefined);
		} catch {
			error = 'Sign-in failed. Check your handle and try again.';
		} finally {
			signingIn = false;
		}
	}
</script>

<svelte:head
	><title>Private Notes</title><meta
		name="description"
		content="Private notes, saved in this browser and synced to your account."
	/></svelte:head
>

{#if $session.status === 'ready'}
	{#key $session.data}<Notes data={$session.data} />{/key}
{:else if $session.status === 'opening'}
	<main class="signin"><p>Opening notes…</p></main>
{:else if $session.status === 'error'}
	<main class="signin">
		<p role="alert">Could not open your notes.</p>
		<button onclick={() => window.location.reload()}>Reload</button>
	</main>
{:else}
	<main class="signin">
		<h1>Notes</h1>
		<form
			onsubmit={(event) => {
				event.preventDefault();
				void login();
			}}
		>
			<label for="identifier">Handle or DID</label>
			<input
				id="identifier"
				bind:value={identifier}
				placeholder="you.example.com"
				autocomplete="username"
			/>
			<button type="submit" disabled={signingIn || $user.isInitializing}
				>{signingIn ? 'Signing in…' : 'Sign in'}</button
			>
		</form>
		{#if error || (!signingIn && callbackError)}<p role="alert">{error || callbackError}</p>{/if}
		{#if $session.status === 'signed-out' && $session.error}<p role="alert">
				Signed out locally. Remote sign-out could not be confirmed.
			</p>{/if}
		<p class="muted">Local data is unencrypted and kept after sign-out.</p>
	</main>
{/if}
