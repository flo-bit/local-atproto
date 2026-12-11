import 'fake-indexeddb/auto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { writable, get } from 'svelte/store';
import * as core from '@atmo-dev/local-atproto';
import type { UserState } from '@svelte-atproto/oauth/browser';
import { createSpacesSession, type SpacesSession } from '../src/index.js';
import { MockPds } from '@atmo-dev/local-atproto/testing';
import { ALICE, BOB, NOTE, SPACE_TYPE, note, schema, uri, useDevice } from './helpers.js';

function gate() {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}
/** One page in its own space, as an app would create it. */
const write = (data: core.Spaces, key: string, text: string) =>
	data.batch([
		{ type: 'create-space', key },
		data.collection(schema).putOp(key, 'self', note(text))
	]);
const read = (data: core.Spaces, key: string) => data.collection(schema).get(key, 'self');

class MemoryStorage {
	values = new Map<string, string>();
	getItem(key: string) {
		return this.values.get(key) ?? null;
	}
	setItem(key: string, value: string) {
		this.values.set(key, value);
	}
	removeItem(key: string) {
		this.values.delete(key);
	}
}
const sessions: SpacesSession[] = [];
const clientId = 'https://notes.example/oauth-client-metadata.json';
const markerKey = `local-atproto:selection:v1:${JSON.stringify([clientId, SPACE_TYPE])}`;
const metadata = {
	client_id: clientId,
	redirect_uris: ['https://notes.example/'],
	scope: 'atproto',
	grant_types: ['authorization_code', 'refresh_token'],
	response_types: ['code'],
	token_endpoint_auth_method: 'none' as const,
	application_type: 'web' as const,
	dpop_bound_access_tokens: true as const
};
function user(
	did: typeof ALICE | null = null,
	client = new MockPds().client(did ?? ALICE)
): UserState {
	return {
		did,
		client: did ? client : null,
		agent: null,
		isInitializing: false,
		isLoggedIn: !!did,
		authorizationError: null,
		permissions: { did, requestedScope: null, grantedScope: [] }
	};
}
function auth(initial = user()) {
	const state = writable(initial);
	return {
		user: state,
		metadata,
		init: vi.fn(async () => {}),
		logout: vi.fn(async () => {
			state.set(user());
		})
	};
}
function session(a: ReturnType<typeof auth>) {
	const s = createSpacesSession({ auth: a, spaceType: SPACE_TYPE, syncDelay: 5 });
	sessions.push(s);
	return s;
}
function ready(s: SpacesSession) {
	const state = get(s);
	if (state.status !== 'ready') throw new Error(`Expected ready, got ${state.status}`);
	return state.data;
}
beforeEach(() => {
	useDevice();
	vi.stubGlobal('localStorage', new MemoryStorage());
	const window = Object.assign(new EventTarget(), { location: { hash: '' } });
	vi.stubGlobal('window', window);
});
afterEach(async () => {
	await Promise.all(sessions.splice(0).map((s) => s.close()));
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe('browser OAuth / private-data lifecycle', () => {
	it('has no anonymous data on first visit or failed first authentication', async () => {
		const a = auth(),
			s = session(a);
		await s.init();
		expect(get(s)).toEqual({ status: 'signed-out' });
		a.user.set({ ...user(), authorizationError: 'failed' });
		await Promise.resolve();
		expect(get(s)).toEqual({ status: 'signed-out' });
		expect(localStorage.getItem(markerKey)).toBeNull();
	});
	it('opens only after a verified DID and gives initialization one owner', async () => {
		const a = auth(),
			s = session(a);
		a.init.mockImplementation(async () => {
			a.user.set(user(ALICE));
		});
		await Promise.all([s.init(), s.init()]);
		expect(a.init).toHaveBeenCalledTimes(1);
		expect(ready(s).did).toBe(ALICE);
		expect(JSON.parse(localStorage.getItem(markerKey)!)).toMatchObject({ did: ALICE });
	});
	it('reopens remembered data when OAuth restoration fails offline', async () => {
		const a = auth(user(ALICE)),
			s = session(a);
		await s.init();
		await write(ready(s), 'one', 'offline');
		await s.close();
		const offlineAuth = auth();
		offlineAuth.init.mockRejectedValue(new Error('network'));
		const offline = session(offlineAuth);
		await offline.init();
		expect(ready(offline).getSyncState()).toMatchObject({ status: 'local-only', pendingCount: 2 });
		expect(await read(ready(offline), 'one')).toMatchObject({
			value: { text: 'offline' }
		});
	});
	it('session expiry keeps local content and reauthentication resumes the same database', async () => {
		const server = new MockPds(),
			a = auth(user(ALICE, server.client(ALICE))),
			s = session(a);
		await s.init();
		const data = ready(s);
		server.online = false;
		await write(data, 'one', 'pending');
		a.user.set(user());
		await vi.waitFor(() => expect(data.getSyncState().status).toBe('local-only'));
		expect(ready(s)).toBe(data);
		expect(data.getSyncState().pendingCount).toBe(2);
		server.online = true;
		a.user.set(user(ALICE, server.client(ALICE)));
		await vi.waitFor(() => expect(data.getSyncState().status).not.toBe('local-only'));
		await data.sync();
		expect(data.getSyncState().pendingCount).toBe(0);
		expect(server.get(uri('one'), ALICE, NOTE, 'self')).toMatchObject({ text: 'pending' });
	});
	it('logout retains pending data but prevents reload from reopening even a stale OAuth session', async () => {
		const server = new MockPds();
		server.online = false;
		const a = auth(user(ALICE, server.client(ALICE))),
			s = session(a);
		await s.init();
		const data = ready(s);
		await write(data, 'one', 'retained');
		await s.logout();
		expect(get(s)).toEqual({ status: 'signed-out' });
		expect(data.getSyncState().status).toBe('closed');
		const stale = session(auth(user(ALICE)));
		await stale.init();
		expect(get(stale)).toEqual({ status: 'signed-out' });
		await stale.close();
		(window.location as { hash: string }).hash = '#code=mock-verified-callback';
		const returned = session(auth(user(ALICE)));
		await returned.init();
		expect(await read(ready(returned), 'one')).toMatchObject({
			pending: true,
			value: { text: 'retained' }
		});
	});
	it('erases the remembered account even while its database is reopening', async () => {
		const first = session(auth(user(ALICE)));
		await first.init();
		await write(ready(first), 'p', 'private');
		await first.close();
		const next = session(auth(user(ALICE)));
		const opening = next.init();
		expect(get(next).status).toBe('opening');
		await next.logout({ erase: true });
		await opening;
		expect(get(next).status).toBe('signed-out');
		const reopened = await core.openSpaces({ did: ALICE, spaceType: SPACE_TYPE });
		try {
			expect(await read(reopened, 'p')).toBeUndefined();
		} finally {
			await reopened.close();
		}
	});
	it('erasing during an account switch removes only the newly selected account', async () => {
		const bob = await core.openSpaces({ did: BOB, spaceType: SPACE_TYPE });
		await write(bob, 'p', 'Bob');
		await bob.close();
		const a = auth(user(ALICE)),
			s = session(a);
		await s.init();
		await write(ready(s), 'p', 'Alice');
		a.user.set(user(BOB));
		expect(get(s).status).toBe('opening');
		await s.logout({ erase: true });
		for (const did of [ALICE, BOB]) {
			const data = await core.openSpaces({ did, spaceType: SPACE_TYPE });
			try {
				const entry = await read(data, 'p');
				if (did === ALICE) expect(entry).toMatchObject({ value: { text: 'Alice' } });
				else expect(entry).toBeUndefined();
			} finally {
				await data.close();
			}
		}
	});
	it('rejects an erase request without a selected account', async () => {
		const s = session(auth());
		await s.init();
		await expect(s.logout({ erase: true })).rejects.toThrow('No account selected');
	});
	it('logout with erase removes the account’s data from this device', async () => {
		const a = auth(user(ALICE)),
			s = session(a);
		await s.init();
		await write(ready(s), 'one', 'gone after sign-out');
		await s.logout({ erase: true });
		expect(get(s)).toEqual({ status: 'signed-out' });
		(window.location as { hash: string }).hash = '#code=mock-verified-callback';
		const returned = session(auth(user(ALICE)));
		await returned.init();
		expect(await ready(returned).spaces()).toEqual([]);
		expect(await read(ready(returned), 'one')).toBeUndefined();
	});
	it('does not establish an initial account on callback identity mismatch', async () => {
		window.location.hash = '#code=failed';
		const a = auth({ ...user(ALICE), authorizationError: 'identity_mismatch' }),
			s = session(a);
		await s.init();
		expect(get(s)).toEqual({ status: 'signed-out' });
		expect(localStorage.getItem(markerKey)).toBeNull();
	});
	it('different users get independent data and the old instance closes before B is exposed', async () => {
		const a = auth(user(ALICE)),
			s = session(a);
		await s.init();
		const alice = ready(s);
		await write(alice, 'secret', 'alice');
		a.user.set(user(BOB));
		expect(get(s).status).not.toBe('ready');
		expect(alice.getSyncState().status).toBe('closed');
		await vi.waitFor(() => expect(ready(s).did).toBe(BOB));
		expect(await ready(s).collection(schema).list()).toEqual([]);
		expect(await ready(s).spaces()).toEqual([]);
		a.user.set(user(ALICE));
		await vi.waitFor(() => expect(ready(s).did).toBe(ALICE));
		expect(await read(ready(s), 'secret')).toMatchObject({
			value: { text: 'alice' }
		});
	});
	it('cross-tab sign-out hides data and cannot be undone by a stale same-DID store update', async () => {
		const a = auth(user(ALICE)),
			b = auth(user(ALICE)),
			sa = session(a),
			sb = session(b);
		await sa.init();
		await sb.init();
		const old = ready(sb);
		await sa.logout();
		await vi.waitFor(() => expect(get(sb)).toEqual({ status: 'signed-out' }));
		expect(old.getSyncState().status).toBe('closed');
		b.user.set(user(ALICE));
		await Promise.resolve();
		expect(get(sb)).toEqual({ status: 'signed-out' });
	});
	it('cross-tab account selection closes the prior account without attaching its old client', async () => {
		const a = auth(user(ALICE)),
			b = auth(user(ALICE)),
			sa = session(a),
			sb = session(b);
		await sa.init();
		await sb.init();
		const old = ready(sb);
		a.user.set(user(BOB));
		await vi.waitFor(() => expect(ready(sb).did).toBe(BOB));
		expect(old.getSyncState().status).toBe('closed');
		expect(ready(sb).getSyncState().status).toBe('local-only');
	});
	it('logout during slow initialization cannot revive the previous account', async () => {
		const a = auth(),
			s = session(a),
			entered = gate(),
			release = gate();
		a.init.mockImplementation(async () => {
			entered.resolve();
			await release.promise;
			a.user.set(user(ALICE));
		});
		const init = s.init();
		await entered.promise;
		await s.logout();
		release.resolve();
		await init;
		expect(get(s)).toEqual({ status: 'signed-out' });
	});
	it.each(['logout', 'close'] as const)('a late database open cannot escape %s', async (action) => {
		const a = auth(user(ALICE)),
			s = session(a),
			entered = gate(),
			release = gate();
		const original = core.openSpaces;
		let opened: core.Spaces | undefined;
		vi.spyOn(core, 'openSpaces').mockImplementation(async (options) => {
			opened = await original(options);
			entered.resolve();
			await release.promise;
			return opened;
		});
		const initializing = s.init();
		await entered.promise;
		const stopping = s[action]();
		release.resolve();
		await stopping;
		await initializing;
		expect(get(s).status).toBe(action === 'logout' ? 'signed-out' : 'closed');
		expect(opened!.getSyncState().status).toBe('closed');
	});
	it('offline revocation failure leaves the app explicitly signed out', async () => {
		const a = auth(user(ALICE)),
			s = session(a);
		await s.init();
		a.logout.mockRejectedValue(new Error('offline revocation'));
		await expect(s.logout()).rejects.toThrow('offline revocation');
		expect(get(s)).toMatchObject({ status: 'signed-out', error: expect.any(Error) });
		expect(JSON.parse(localStorage.getItem(markerKey)!)).toMatchObject({ did: null });
	});
	it('selection persistence failure leaves the current data visible instead of pretending logout succeeded', async () => {
		const a = auth(user(ALICE)),
			s = session(a);
		await s.init();
		const data = ready(s);
		vi.spyOn(localStorage, 'setItem').mockImplementation(() => {
			throw new Error('storage blocked');
		});
		await expect(s.logout()).rejects.toThrow('storage blocked');
		expect(ready(s)).toBe(data);
		expect(a.logout).not.toHaveBeenCalled();
	});
	it('rejects erase when teardown has already started instead of claiming success', async () => {
		const a = auth(user(ALICE)),
			s = session(a);
		await s.init();
		await write(ready(s), 'p', 'retained');
		const closing = s.close();
		await expect(s.logout({ erase: true })).rejects.toThrow('closed');
		await closing;
		await expect(s.logout({ erase: true })).rejects.toThrow('closed');
		await s.logout();
		expect(a.logout).not.toHaveBeenCalled();
		const reopened = session(auth());
		await reopened.init();
		expect(await read(ready(reopened), 'p')).toMatchObject({ value: { text: 'retained' } });
	});
	it('teardown retains selection and cannot be undone by late auth callbacks', async () => {
		const a = auth(user(ALICE)),
			s = session(a);
		await s.init();
		await s.close();
		a.user.set(user(BOB));
		expect(get(s)).toEqual({ status: 'closed' });
		expect(JSON.parse(localStorage.getItem(markerKey)!)).toMatchObject({ did: ALICE });
	});
});
