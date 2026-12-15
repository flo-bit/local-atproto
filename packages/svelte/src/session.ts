import { writable, type Readable } from 'svelte/store';
import {
	eraseSpaces,
	openSpaces,
	type OpenSpacesOptions,
	type Spaces,
	type SpacesAuth
} from '@atmo-dev/local-atproto';
import type { AtprotoBrowserAuth, UserState } from '@svelte-atproto/oauth/browser';

export type SpacesSessionState =
	| { status: 'signed-out'; error?: unknown }
	| { status: 'opening' | 'closed' }
	| { status: 'ready'; data: Spaces }
	| { status: 'error'; error: unknown };
export interface SpacesSession extends Readable<SpacesSessionState> {
	init(): Promise<void>;
	/**
	 * Flush editor buffers before calling. Keeps the account's data in this browser, unless
	 * `erase` is set: then it is deleted from this device, unsynced changes included.
	 */
	logout(options?: { erase?: boolean }): Promise<void>;
	/** Teardown is not explicit logout; remembered selection remains active. */
	close(): Promise<void>;
}
type Selection = { version: 1; did: SpacesAuth['did'] | null; generation: string };

/**
 * Coordinates one browser-auth instance and the signed-in account's dataset for one space
 * type. Never reads OAuth SDK storage.
 */
export function createSpacesSession({
	auth,
	spaceType,
	sharedCollections,
	syncDelay,
	syncInterval
}: {
	auth: Pick<AtprotoBrowserAuth, 'user' | 'metadata' | 'init' | 'logout'>;
	spaceType: OpenSpacesOptions['spaceType'];
	sharedCollections?: OpenSpacesOptions['sharedCollections'];
	syncDelay?: number;
	syncInterval?: number;
}): SpacesSession {
	const state = writable<SpacesSessionState>({ status: 'signed-out' });
	const key = `local-atproto:selection:v1:${JSON.stringify([auth.metadata.client_id, spaceType])}`;
	let data: Spaces | undefined, latest: UserState | undefined;
	// The account this tab is showing or opening, not a newer selection in another tab.
	let selectedDid: Selection['did'] = null;
	let channel: BroadcastChannel | undefined, unsubscribe: (() => void) | undefined;
	let request = 0,
		closed = false,
		initializing = true,
		loggingOut = false;
	let initialized: Promise<void> | undefined;
	const operations = new Set<Promise<void>>();
	let attachedClient: SpacesAuth['client'] | undefined;
	const read = (): Selection | undefined => {
		const raw = localStorage.getItem(key);
		if (!raw) return undefined;
		try {
			const value = JSON.parse(raw);
			return value.version === 1 &&
				typeof value.generation === 'string' &&
				(value.did === null || typeof value.did === 'string')
				? value
				: undefined;
		} catch {
			return undefined;
		}
	};
	const current = (selection: Selection | undefined, token: number) =>
		!closed && token === request && read()?.generation === selection?.generation;
	const write = (did: Selection['did']): Selection => {
		const selection: Selection = { version: 1, did, generation: crypto.randomUUID() };
		localStorage.setItem(key, JSON.stringify(selection));
		try {
			channel?.postMessage(null);
		} catch {
			/* storage events also notify other tabs */
		}
		return selection;
	};
	const apply = (selection: Selection | undefined, user = latest): Promise<void> => {
		const token = ++request;
		const run = async () => {
			try {
				if (!current(selection, token)) return;
				selectedDid = selection?.did ?? null;
				if (data?.did !== selection?.did || !selection?.did) {
					const previous = data;
					data = undefined;
					attachedClient = undefined;
					state.set({ status: selection?.did ? 'opening' : 'signed-out' });
					await previous?.close();
				}
				if (!current(selection, token) || !selection?.did) return;
				if (!data) {
					state.set({ status: 'opening' });
					const opened = await openSpaces({
						did: selection.did,
						spaceType,
						...(sharedCollections ? { sharedCollections } : {}),
						...(syncDelay === undefined ? {} : { syncDelay }),
						...(syncInterval === undefined ? {} : { syncInterval })
					});
					if (!current(selection, token)) {
						await opened.close();
						return;
					}
					data = opened;
				}
				const instance = data;
				const client =
					user?.isLoggedIn && user.did === selection.did && !user.authorizationError
						? user.client
						: undefined;
				if (client && client !== attachedClient) {
					await instance.connect({ did: selection.did, client });
					if (!current(selection, token)) return;
					attachedClient = client;
				} else if (!client && attachedClient) {
					attachedClient = undefined;
					await instance.disconnect();
				}
				if (current(selection, token)) state.set({ status: 'ready', data: instance });
			} catch (error) {
				if (!closed && token === request) state.set({ status: 'error', error });
			}
		};
		const operation = run();
		operations.add(operation);
		void operation.then(
			() => operations.delete(operation),
			() => operations.delete(operation)
		);
		return operation;
	};
	const selectionChanged = () => {
		if (closed || loggingOut) return;
		try {
			void apply(read());
		} catch (error) {
			state.set({ status: 'error', error });
		}
	};
	const storageChanged = (event: StorageEvent) => {
		if (event.key === key || event.key === null) selectionChanged();
	};
	const cleanup = () => {
		unsubscribe?.();
		unsubscribe = undefined;
		channel?.close();
		channel = undefined;
		if (typeof window !== 'undefined') window.removeEventListener('storage', storageChanged);
	};
	return {
		subscribe: state.subscribe,
		init() {
			if (initialized) return initialized;
			if (closed) return Promise.reject(new Error('Spaces session is closed.'));
			if (typeof window === 'undefined') return Promise.resolve();
			return (initialized = (async () => {
				try {
					// Subscribe before reading persisted state; notifications carry no sensitive data.
					window.addEventListener('storage', storageChanged);
					if (typeof BroadcastChannel !== 'undefined') {
						channel = new BroadcastChannel(key);
						channel.onmessage = selectionChanged;
					}
					const before = read();
					// The OAuth SDK answers in the fragment; a query-mode callback counts too.
					const callback =
						new URLSearchParams(window.location.hash.slice(1)).has('code') ||
						new URLSearchParams(window.location.search ?? '').has('code');
					await apply(before, undefined);
					if (closed) return;
					unsubscribe = auth.user.subscribe((user) => {
						const previous = latest;
						latest = user;
						if (initializing || loggingOut || closed || user.isInitializing) return;
						try {
							let selection = read();
							const fresh =
								user.isLoggedIn &&
								user.did &&
								!user.authorizationError &&
								(!previous?.isLoggedIn || previous.did !== user.did);
							if (fresh && selection?.did !== user.did) selection = write(user.did!);
							void apply(selection, user);
						} catch (error) {
							state.set({ status: 'error', error });
						}
					});
					// Restoration failure is not sign-out. Reopen the remembered database regardless.
					let initError: unknown;
					try {
						await auth.init();
					} catch (error) {
						initError = error;
					}
					initializing = false;
					if (closed || loggingOut) return;
					let selection = read();
					const unchanged = before?.generation === selection?.generation;
					const verified = latest?.isLoggedIn && latest.did && !latest.authorizationError;
					// A retained OAuth session must not undo an explicit sign-out marker on reload.
					if (
						unchanged &&
						verified &&
						(selection === undefined || selection.did !== null || callback)
					) {
						if (selection?.did !== latest!.did) selection = write(latest!.did);
					}
					await apply(selection);
					if (initError && !selection?.did) state.set({ status: 'error', error: initError });
				} catch (error) {
					if (!closed) state.set({ status: 'error', error });
				}
			})());
		},
		async logout(options = {}) {
			if (closed) {
				if (options.erase) throw new Error('Cannot erase data from a closed Spaces session.');
				return;
			}
			loggingOut = true;
			try {
				// Persist before hiding anything: a failed selection write must not pretend sign-out succeeded.
				const selection = write(null),
					token = ++request;
				const previous = data,
					did = selectedDid;
				selectedDid = null;
				data = undefined;
				attachedClient = undefined;
				state.set({ status: 'signed-out' });
				const drain = async () => {
					await previous?.close();
					if (!options.erase) return;
					await Promise.all([...operations]);
					if (!did) throw new Error('No account selected to erase.');
					await eraseSpaces({ did, spaceType });
				};
				// Revoke promptly, but wait for both tasks and report local erasure errors first.
				const results = await Promise.allSettled([
					drain(),
					Promise.resolve().then(() => auth.logout())
				]);
				for (const result of results) {
					if (result.status === 'fulfilled') continue;
					if (current(selection, token)) state.set({ status: 'signed-out', error: result.reason });
					throw result.reason;
				}
			} finally {
				loggingOut = false;
			}
		},
		async close() {
			if (closed) return;
			closed = true;
			++request;
			cleanup();
			state.set({ status: 'closed' });
			const previous = data;
			data = undefined;
			attachedClient = undefined;
			await previous?.close();
			await Promise.allSettled([...operations]);
		}
	};
}
