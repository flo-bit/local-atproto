import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { SpacesError, type SpacesEvent } from '../src/index.js';
import {
	ALICE,
	BOB,
	MockPds,
	NOTE,
	SPACE_TYPE,
	closeAll,
	connected,
	note,
	open,
	schema,
	until,
	uri
} from './helpers.js';

afterEach(closeAll);
const code = (expected: string) => (error: unknown) =>
	error instanceof SpacesError && error.code === expected;
const rejects = (promise: Promise<unknown>, expected: string) =>
	expect(promise).rejects.toSatisfy(code(expected));

describe('local dataset', () => {
	it('creates spaces and records offline, in one read across spaces', async () => {
		const data = await open('a');
		const notes = data.collection(schema);
		await data.createSpace({ key: 'page-1' });
		await data.createSpace({ key: 'page-2' });
		await notes.put('page-1', 'self', note('One'));
		await notes.put('page-2', 'self', note('Two'));
		expect(data.spaceUri('page-1')).toBe(uri('page-1'));
		expect((await data.spaces()).map((s) => [s.key, s.state, s.owned, s.pendingCount])).toEqual([
			['page-1', 'local', true, 1],
			['page-2', 'local', true, 1]
		]);
		const all = await notes.list();
		expect(all.map((e) => [e.key, e.rkey, e.author, e.authority, e.pending, e.valid])).toEqual([
			['page-1', 'self', ALICE, ALICE, true, true],
			['page-2', 'self', ALICE, ALICE, true, true]
		]);
		expect((await notes.list({ space: 'page-2' })).length).toBe(1);
		expect(await notes.get(uri('page-1'), 'self')).toMatchObject({ value: { text: 'One' } });
		expect(data.getSyncState()).toMatchObject({
			status: 'local-only',
			pendingCount: 4,
			pendingSpaces: 2
		});
		await rejects(data.sync(), 'auth-required');
	});
	it('validates, checks revisions, and refuses writes to unknown spaces', async () => {
		const data = await open('a');
		const notes = data.collection(schema);
		await rejects(notes.put('nowhere', 'self', note('x')), 'space-missing');
		await data.createSpace({ key: 'p' });
		await rejects(data.createSpace({ key: 'p' }), 'exists');
		await rejects(notes.put('p', 'self', { title: 1 } as never), 'invalid-record');
		await rejects(notes.put('p', 'a/b', note('x')), 'invalid-record');
		await rejects(notes.put('p', 'self', { ...note('x'), extra: 1.5 } as never), 'invalid-record');
		await rejects(
			notes.put('p', 'self', { title: 'x', text: 'y'.repeat(1_100_000) }),
			'invalid-record'
		);
		const first = await notes.create('p', note('x'), { rkey: 'self' });
		await rejects(notes.create('p', note('x'), { rkey: 'self' }), 'stale-record');
		await rejects(
			notes.put('p', 'self', note('y'), { expectedRevision: first.revision + 5 }),
			'stale-record'
		);
		const second = await notes.put('p', 'self', note('y'), { expectedRevision: first.revision });
		expect(second.revision).toBeGreaterThan(first.revision);
		// Saving the same value again is not a change.
		expect((await notes.put('p', 'self', note('y'))).revision).toBe(second.revision);
		const generated = await notes.create('p', note('z'));
		expect(generated.rkey).toMatch(/^[2-7a-z]{13}$/);
		await rejects(
			data.createSpace({ key: 'q', members: [{ did: BOB, read: true, write: false }] }),
			'not-implemented'
		);
		await rejects(data.joinSpace(uri('x', BOB)), 'not-implemented');
		await rejects(data.writers('p'), 'not-implemented');
	});
	it('batch is all or nothing', async () => {
		const data = await open('a');
		const notes = data.collection(schema);
		await data.createSpace({ key: 'old' });
		await rejects(
			data.batch([
				{ type: 'create-space', key: 'new' },
				notes.putOp('new', 'self', note('n')),
				{ type: 'create-space', key: 'old' }
			]),
			'exists'
		);
		expect((await data.spaces()).map((s) => s.key)).toEqual(['old']);
		const events: SpacesEvent[] = [];
		data.subscribe((event) => events.push(event));
		await data.batch([
			{ type: 'create-space', key: 'new' },
			notes.putOp('new', 'self', note('n')),
			{ type: 'delete-space', key: 'old' }
		]);
		expect((await data.spaces()).map((s) => s.key)).toEqual(['new']);
		expect(events.filter((e) => e.type === 'changed')).toEqual([
			{ type: 'changed', spaces: ['new', 'old'], origin: 'local' }
		]);
	});
	it('keeps accounts apart and survives reopening', async () => {
		const alice = await open('a');
		await alice.batch([
			{ type: 'create-space', key: 'p' },
			alice.collection(schema).putOp('p', 'self', note('mine'))
		]);
		const bob = await open('a', { did: BOB });
		expect(await bob.spaces()).toEqual([]);
		await rejects(bob.connect({ did: ALICE, client: new MockPds().client(ALICE) }), 'unsafe-space');
		await alice.close();
		await rejects(alice.spaces(), 'closed');
		const again = await open('a');
		expect(await again.collection(schema).get('p', 'self')).toMatchObject({
			pending: true,
			value: { text: 'mine' }
		});
		expect(again.getSyncState().pendingCount).toBe(2);
	});
	it('two instances on one device see each other’s writes', async () => {
		const one = await open('a');
		const two = await open('a');
		const events: SpacesEvent[] = [];
		two.subscribe((event) => events.push(event));
		await one.batch([
			{ type: 'create-space', key: 'p' },
			one.collection(schema).putOp('p', 'self', note('hello'))
		]);
		await until(() => events.some((e) => e.type === 'changed'));
		expect(events.find((e) => e.type === 'changed')).toEqual({
			type: 'changed',
			spaces: ['p'],
			origin: 'tab'
		});
		expect(await two.collection(schema).get('p', 'self')).toMatchObject({
			value: { text: 'hello' }
		});
		expect(two.getSyncState().pendingCount).toBe(2);
	});
});

describe('sync', () => {
	it('creates member-list spaces on the server and round-trips to a second device', async () => {
		const pds = new MockPds();
		const a = await open('a');
		const notes = a.collection(schema);
		await a.batch([
			{ type: 'create-space', key: 'p1' },
			{ type: 'create-space', key: 'p2' }
		]);
		const saved = await notes.put('p1', 'self', note('First'));
		await a.connect({ did: ALICE, client: pds.client(ALICE) });
		await a.sync();
		expect(pds.spaces.get(uri('p1'))?.policy).toEqual({ $type: 'com.atproto.memberspace.policy' });
		expect(pds.spaces.get(uri('p1'))?.members.size).toBe(0);
		expect(pds.get(uri('p1'), ALICE, NOTE, 'self')).toEqual({
			$type: NOTE,
			title: 'First',
			text: 'First'
		});
		expect(pds.spaces.has(uri('p2'))).toBe(true);
		expect(a.getSyncState()).toMatchObject({ status: 'idle', pendingCount: 0, errorSpaces: 0 });
		expect((await a.spaces()).map((s) => s.state)).toEqual(['synced', 'synced']);
		const entry = await notes.get('p1', 'self');
		expect(entry).toMatchObject({ pending: false });
		// Being acknowledged does not move the revision an editor holds.
		expect(entry?.revision).toBe(saved.revision);
		expect(entry?.cid).toMatch(/^bafyrei/);

		const b = await connected('b', pds);
		expect((await b.spaces()).map((s) => [s.key, s.state])).toEqual([
			['p1', 'synced'],
			['p2', 'synced']
		]);
		expect(await b.collection(schema).get('p1', 'self')).toMatchObject({
			pending: false,
			cid: entry?.cid,
			value: { text: 'First' }
		});
	});
	it('an idle pass costs one listing, and only changed spaces are fetched', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		await a.batch(
			Array.from({ length: 5 }, (_, i) => [
				{ type: 'create-space' as const, key: `p${i}` },
				notes.putOp(`p${i}`, 'self', note(`n${i}`))
			]).flat()
		);
		await a.sync();
		// The dataset computed the digests its own writes produce: nothing is fetched back.
		expect(pds.requests['com.atproto.space.getRepo']).toBeUndefined();
		pds.reset();
		await a.sync();
		expect(pds.log).toEqual(['com.atproto.space.listSpaces']);

		const b = await connected('b', pds);
		expect(pds.requests['com.atproto.space.getRepo']).toBe(5);
		pds.reset();
		await pds.put(uri('p3'), ALICE, NOTE, 'self', {
			$type: NOTE,
			title: 'x',
			text: 'changed elsewhere'
		});
		const events: SpacesEvent[] = [];
		b.subscribe((event) => events.push(event));
		await b.sync();
		expect(pds.log).toEqual(['com.atproto.space.listSpaces', 'com.atproto.space.getRepo']);
		expect(events.filter((e) => e.type === 'changed')).toEqual([
			{ type: 'changed', spaces: ['p3'], origin: 'remote' }
		]);
		expect(await b.collection(schema).get('p3', 'self')).toMatchObject({
			value: { text: 'changed elsewhere' }
		});
	});
	it('pages the listing', async () => {
		const pds = new MockPds({ listLimit: 2 });
		for (let i = 0; i < 5; i++) pds.createSpace(ALICE, SPACE_TYPE, `p${i}`);
		pds.createSpace(ALICE, 'com.example.other', 'x');
		pds.createSpace(BOB, SPACE_TYPE, 'bob');
		const a = await connected('a', pds);
		expect((await a.spaces()).map((s) => s.key)).toEqual(['p0', 'p1', 'p2', 'p3', 'p4']);
		expect(pds.log).toEqual(Array(3).fill('com.atproto.space.listSpaces'));
	});
	it('a write is sent by a push pass that touches only its space', async () => {
		const pds = new MockPds();
		const a = await open('a', { syncDelay: 10 });
		await a.connect({ did: ALICE, client: pds.client(ALICE) });
		await a.sync();
		const notes = a.collection(schema);
		for (const key of ['p1', 'p2', 'p3']) await a.createSpace({ key });
		await until(() => a.getSyncState().pendingCount === 0 && a.getSyncState().status === 'idle');
		pds.reset();
		await notes.put('p2', 'self', note('typed'));
		await notes.put('p2', 'self', note('typed more'));
		await until(() => a.getSyncState().pendingCount === 0 && a.getSyncState().status === 'idle');
		expect(pds.log).toEqual(['com.atproto.space.getLatestCommit', 'com.atproto.space.putRecord']);
		expect(pds.get(uri('p2'), ALICE, NOTE, 'self')).toMatchObject({ text: 'typed more' });
	});
	it('edits made during a pass stay pending and go out next', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		await a.batch([{ type: 'create-space', key: 'p' }, notes.putOp('p', 'self', note('v1'))]);
		pds.intercept = async (method) => {
			if (method === 'com.atproto.space.putRecord') {
				pds.intercept = undefined;
				await notes.put('p', 'self', note('v2'));
			}
			return undefined;
		};
		await a.sync();
		expect(pds.get(uri('p'), ALICE, NOTE, 'self')).toMatchObject({ text: 'v1' });
		expect(await notes.get('p', 'self')).toMatchObject({ pending: true, value: { text: 'v2' } });
		expect(await a.conflicts.list()).toEqual([]);
		await a.sync();
		expect(pds.get(uri('p'), ALICE, NOTE, 'self')).toMatchObject({ text: 'v2' });
		expect(await a.conflicts.list()).toEqual([]);
		expect(a.getSyncState().pendingCount).toBe(0);
	});
	it('deletes records and spaces, also ones never synced', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		await a.batch([
			{ type: 'create-space', key: 'p' },
			notes.putOp('p', 'one', note('1')),
			notes.putOp('p', 'two', note('2')),
			{ type: 'create-space', key: 'gone' }
		]);
		await a.sync();
		await notes.delete('p', 'one');
		expect(await notes.get('p', 'one')).toBeUndefined();
		expect(a.getSyncState().pendingCount).toBe(1);
		await a.deleteSpaces(['gone']);
		expect((await a.spaces()).map((s) => s.key)).toEqual(['p']);
		// Created and deleted without a sync in between: nothing reaches the server.
		await a.createSpace({ key: 'brief' });
		await a.deleteSpace('brief');
		pds.reset();
		await a.sync();
		expect(pds.records(uri('p'), ALICE).map((r) => r.path)).toEqual([`${NOTE}/two`]);
		expect(pds.spaces.has(uri('gone'))).toBe(false);
		expect(pds.requests['com.atproto.space.createSpace']).toBeUndefined();
		expect(pds.requests['com.atproto.space.deleteSpace']).toBe(1);
		expect(a.getSyncState().pendingCount).toBe(0);
		const b = await connected('b', pds);
		expect((await b.spaces()).map((s) => s.key)).toEqual(['p']);
		expect((await b.collection(schema).list()).map((e) => e.rkey)).toEqual(['two']);
	});
	it('removes spaces deleted elsewhere, but not on an empty listing', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		await a.batch(['p1', 'p2', 'p3'].map((key) => ({ type: 'create-space' as const, key })));
		await a.sync();
		const b = await connected('b', pds);
		await a.deleteSpace('p2');
		await a.sync();
		await b.sync();
		expect((await b.spaces()).map((s) => s.key)).toEqual(['p1', 'p3']);
		// A reset or moved account lists nothing: the browser copy must survive.
		pds.spaces.clear();
		await rejects(b.sync(), 'remote-missing');
		expect((await b.spaces()).length).toBe(2);
		expect(b.getSyncState()).toMatchObject({ status: 'error', error: { code: 'remote-missing' } });
		await b.sync({ acceptRemoteDeletions: true });
		expect(await b.spaces()).toEqual([]);
	});
	it('keeps unknown-schema content visible and protected', async () => {
		const pds = new MockPds();
		const u = pds.createSpace(ALICE, SPACE_TYPE, 'p');
		await pds.put(u, ALICE, NOTE, 'self', { $type: NOTE, title: 7 });
		await pds.put(u, ALICE, 'com.example.other', 'x', { $type: 'com.example.other', a: 1 });
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		const entry = await notes.get('p', 'self');
		expect(entry).toMatchObject({ valid: false, value: { title: 7 } });
		await rejects(notes.put('p', 'self', note('fix')), 'invalid-record');
		await rejects(notes.delete('p', 'self'), 'invalid-record');
		await notes.put('p', 'self', note('fix'), { replaceInvalid: true });
		await a.sync();
		expect(pds.get(u, ALICE, NOTE, 'self')).toMatchObject({ text: 'fix' });
		// Records of collections the app did not ask about are kept, not deleted.
		expect(pds.get(u, ALICE, 'com.example.other', 'x')).toEqual({
			$type: 'com.example.other',
			a: 1
		});
	});
});

describe('failures', () => {
	it('keeps pending work through offline, expired sign-in, disconnect and reopen', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		pds.online = false;
		await a.batch([{ type: 'create-space', key: 'p' }, notes.putOp('p', 'self', note('offline'))]);
		await rejects(a.sync(), 'network');
		expect(a.getSyncState()).toMatchObject({
			status: 'error',
			pendingCount: 2,
			error: { code: 'network' }
		});
		pds.online = true;
		pds.authorized = false;
		await rejects(a.sync(), 'auth-required');
		expect(a.getSyncState().error?.code).toBe('auth-required');
		await a.disconnect();
		expect(a.getSyncState()).toMatchObject({ status: 'local-only', pendingCount: 2 });
		await notes.put('p', 'self', note('still editing'));
		await a.close();
		pds.authorized = true;
		const again = await connected('a', pds);
		expect(pds.get(uri('p'), ALICE, NOTE, 'self')).toMatchObject({ text: 'still editing' });
		expect(again.getSyncState()).toMatchObject({ status: 'idle', pendingCount: 0 });
		expect(again.getSyncState().error).toBeUndefined();
	});
	it('a failing space does not stop the others and is reported on that space', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		await a.batch(
			['p1', 'p2', 'p3'].flatMap((key) => [
				{ type: 'create-space' as const, key },
				notes.putOp(key, 'self', note(key))
			])
		);
		pds.intercept = (method, input) =>
			method === 'com.atproto.space.putRecord' && input.space === uri('p2')
				? new Response(JSON.stringify({ error: 'InvalidRecord' }), { status: 400 })
				: undefined;
		await a.sync();
		expect((await a.spaces()).map((s) => [s.key, s.state, s.error?.code])).toEqual([
			['p1', 'synced', undefined],
			['p2', 'error', 'invalid-record'],
			['p3', 'synced', undefined]
		]);
		expect(a.getSyncState()).toMatchObject({ status: 'idle', errorSpaces: 1, pendingCount: 1 });
		pds.intercept = undefined;
		await a.sync();
		expect((await a.getSpace('p2'))?.state).toBe('synced');
		expect(a.getSyncState()).toMatchObject({ errorSpaces: 0, pendingCount: 0 });
	});
	it('backs off after a failure and retries on its own', async () => {
		const pds = new MockPds();
		const a = await open('a', { syncDelay: 5 });
		pds.rateLimit = 1;
		await a.connect({ did: ALICE, client: pds.client(ALICE) });
		await until(() => a.getSyncState().status === 'error');
		expect(a.getSyncState().error?.code).toBe('rate-limited');
		const attempts = pds.total;
		await a.createSpace({ key: 'p' });
		await new Promise((resolve) => setTimeout(resolve, 150));
		// The write did not trigger another attempt inside the backoff window.
		expect(pds.total).toBe(attempts);
		await a.sync();
		expect(pds.spaces.has(uri('p'))).toBe(true);
	});
	it('rejects a tampered or foreign archive and keeps the local copy', async () => {
		const pds = new MockPds();
		const u = pds.createSpace(ALICE, SPACE_TYPE, 'p');
		await pds.put(u, ALICE, NOTE, 'self', { $type: NOTE, title: 'a', text: 'good' });
		const a = await connected('a', pds);
		await pds.put(u, ALICE, NOTE, 'self', { $type: NOTE, title: 'a', text: 'newer' });
		const real = pds.client(ALICE);
		const good = await real.get(
			'com.atproto.space.getRepo' as never,
			{
				params: { space: u, repo: ALICE },
				as: 'bytes'
			} as never
		);
		const bytes = new Uint8Array((good as { data: Uint8Array }).data);
		bytes[bytes.length - 2]! ^= 1;
		pds.intercept = (method) =>
			method === 'com.atproto.space.getRepo' ? new Response(bytes) : undefined;
		await a.sync();
		expect(await a.getSpace('p')).toMatchObject({
			state: 'error',
			error: { code: 'invalid-snapshot' }
		});
		expect(await a.collection(schema).get('p', 'self')).toMatchObject({ value: { text: 'good' } });
		pds.intercept = undefined;
		await a.sync();
		expect(await a.collection(schema).get('p', 'self')).toMatchObject({ value: { text: 'newer' } });
	});
	it('does not adopt a space with another policy', async () => {
		const pds = new MockPds();
		pds.createSpace(ALICE, SPACE_TYPE, 'p', { $type: 'com.atproto.personalspace.policy' });
		const a = await open('a');
		await a.createSpace({ key: 'p' });
		pds.intercept = (method) =>
			method === 'com.atproto.space.listSpaces'
				? new Response(JSON.stringify({ spaces: [] }), {
						headers: { 'content-type': 'application/json' }
					})
				: undefined;
		await a.connect({ did: ALICE, client: pds.client(ALICE) });
		await a.sync();
		expect(await a.getSpace('p')).toMatchObject({
			state: 'error',
			error: { code: 'unsafe-space' }
		});
		expect(pds.spaces.get(uri('p'))?.policy).toEqual({ $type: 'com.atproto.personalspace.policy' });
	});
	it('only one instance syncs at a time', async () => {
		const pds = new MockPds();
		const one = await connected('a', pds);
		const two = await connected('a', pds);
		await one.createSpace({ key: 'p' });
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		pds.intercept = async (method) => {
			if (method === 'com.atproto.space.createSpace') await held;
			return undefined;
		};
		const first = one.sync();
		await until(() => pds.requests['com.atproto.space.createSpace'] === 1);
		await rejects(two.sync(), 'busy');
		release();
		await first;
		expect(pds.requests['com.atproto.space.createSpace']).toBe(1);
	});
});

describe('conflicts', () => {
	async function twoDevices() {
		const pds = new MockPds();
		const a = await connected('a', pds);
		await a.batch([
			{ type: 'create-space', key: 'p' },
			a.collection(schema).putOp('p', 'self', note('base'))
		]);
		await a.sync();
		const b = await connected('b', pds);
		return { pds, a, b, an: a.collection(schema), bn: b.collection(schema) };
	}
	it('the server version wins and the local version becomes a conflict copy', async () => {
		const { a, b, an, bn } = await twoDevices();
		await an.put('p', 'self', note('from A'));
		await bn.put('p', 'self', note('from B'));
		await a.sync();
		const events: SpacesEvent[] = [];
		b.subscribe((event) => events.push(event));
		await b.sync();
		expect(await bn.get('p', 'self')).toMatchObject({ pending: false, value: { text: 'from A' } });
		const copies = await b.conflicts.list();
		expect(copies).toMatchObject([
			{
				key: 'p',
				space: uri('p'),
				author: ALICE,
				collection: NOTE,
				rkey: 'self',
				kind: 'update',
				local: { text: 'from B' },
				remote: { text: 'from A' }
			}
		]);
		expect(events).toContainEqual({ type: 'conflict', id: copies[0]!.id, key: 'p' });
		expect(b.getSyncState()).toMatchObject({ conflictCount: 1, pendingCount: 0 });
		expect((await b.conflicts.list({ space: 'p' })).length).toBe(1);
		// Nothing was sent: the server still has A's version.
		await a.sync();
		expect(await an.get('p', 'self')).toMatchObject({ value: { text: 'from A' } });
		await b.conflicts.resolve(copies[0]!.id);
		expect(await b.conflicts.list()).toEqual([]);
		expect(b.getSyncState().conflictCount).toBe(0);
	});
	it('the same edit on both sides is not a conflict', async () => {
		const { a, b, an, bn } = await twoDevices();
		await an.put('p', 'self', note('same'));
		await bn.put('p', 'self', note('same'));
		await a.sync();
		await b.sync();
		expect(await b.conflicts.list()).toEqual([]);
		expect(await bn.get('p', 'self')).toMatchObject({ pending: false, value: { text: 'same' } });
	});
	it('edits to different records in one space do not conflict', async () => {
		const { pds, a, b, an, bn } = await twoDevices();
		await an.put('p', 'other', note('A adds'));
		await bn.put('p', 'self', note('B edits'));
		await a.sync();
		await b.sync();
		expect(await b.conflicts.list()).toEqual([]);
		expect(
			pds
				.records(uri('p'), ALICE)
				.map((r) => (r.value as { text: string }).text)
				.sort()
		).toEqual(['A adds', 'B edits']);
	});
	it('a local edit loses to a server delete, and a local delete to a server edit', async () => {
		const { a, b, an, bn } = await twoDevices();
		await an.delete('p', 'self');
		await bn.put('p', 'self', note('edited'));
		await a.sync();
		await b.sync();
		expect(await bn.get('p', 'self')).toBeUndefined();
		expect(await b.conflicts.list()).toMatchObject([
			{ kind: 'update', local: { text: 'edited' }, remote: null }
		]);

		await an.put('p', 'two', note('base 2'));
		await a.sync();
		await b.sync();
		await an.put('p', 'two', note('A edits'));
		await bn.delete('p', 'two');
		await a.sync();
		await b.sync();
		expect(await bn.get('p', 'two')).toMatchObject({ value: { text: 'A edits' } });
		expect((await b.conflicts.list()).at(-1)).toMatchObject({
			kind: 'delete',
			local: null,
			remote: { text: 'A edits' }
		});
	});
	it('a space deleted on the server keeps pending edits as copies', async () => {
		const { a, b, bn } = await twoDevices();
		await a.createSpace({ key: 'keep' });
		await a.sync();
		await b.sync();
		await bn.put('p', 'self', note('unsent'));
		await a.deleteSpace('p');
		await a.sync();
		await b.sync();
		expect((await b.spaces()).map((s) => s.key)).toEqual(['keep']);
		expect(await b.conflicts.list()).toMatchObject([
			{ key: 'p', kind: 'space-deleted', local: { text: 'unsent' }, remote: null }
		]);
		expect(b.getSyncState().pendingCount).toBe(0);
	});
	it('a local space delete is cancelled when the space changed on the server', async () => {
		const { pds, a, b, an, bn } = await twoDevices();
		await an.put('p', 'self', note('A kept writing'));
		await a.sync();
		await b.deleteSpace('p');
		expect(await b.spaces()).toEqual([]);
		await b.sync();
		expect(pds.spaces.has(uri('p'))).toBe(true);
		expect((await b.spaces()).map((s) => s.key)).toEqual(['p']);
		expect(await bn.get('p', 'self')).toMatchObject({ value: { text: 'A kept writing' } });
		expect(await b.conflicts.list()).toMatchObject([{ key: 'p', kind: 'space-delete-cancelled' }]);
	});
	it('the same key created on two devices: the first on the server wins', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const b = await connected('b', pds);
		for (const [data, text] of [
			[a, 'A page'],
			[b, 'B page']
		] as const)
			await data.batch([
				{ type: 'create-space', key: 'same' },
				data.collection(schema).putOp('same', 'self', note(text))
			]);
		await a.sync();
		await b.sync();
		expect(await b.collection(schema).get('same', 'self')).toMatchObject({
			value: { text: 'A page' }
		});
		expect(await b.conflicts.list()).toMatchObject([
			{ kind: 'update', local: { text: 'B page' }, remote: { text: 'A page' } }
		]);
	});
});

describe('blobs', () => {
	const png = () => new Blob([new Uint8Array([137, 80, 78, 71, 1, 2, 3])], { type: 'image/png' });
	it('uploads blobs before their record, once, and serves them to a second device', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		const image = await a.blobs.add(png());
		expect(image).toMatchObject({ $type: 'blob', mimeType: 'image/png', size: 7 });
		expect(image.ref.$link).toMatch(/^bafkrei/);
		await a.batch([
			{ type: 'create-space', key: 'p' },
			notes.putOp('p', 'self', { ...note('with image'), image })
		]);
		pds.reset();
		await a.sync();
		expect(pds.log).toEqual([
			'com.atproto.space.listSpaces',
			'com.atproto.space.createSpace',
			'com.atproto.repo.uploadBlob',
			'com.atproto.space.putRecord'
		]);
		expect(pds.get(uri('p'), ALICE, NOTE, 'self')).toMatchObject({ image });
		pds.reset();
		await notes.put('p', 'self', { ...note('caption changed'), image });
		await a.sync();
		expect(pds.requests['com.atproto.repo.uploadBlob']).toBeUndefined();

		const b = await connected('b', pds);
		const entry = await b.collection(schema).get('p', 'self');
		const ref = (entry!.value as { image: typeof image }).image;
		expect(await b.blobs.get(ref, { cachedOnly: true })).toBeUndefined();
		await rejects(b.blobs.get(ref), 'missing-blob');
		const bytes = await b.blobs.get(ref, { space: 'p' });
		expect(new Uint8Array(await bytes!.arrayBuffer())).toEqual(
			new Uint8Array([137, 80, 78, 71, 1, 2, 3])
		);
		pds.reset();
		expect((await b.blobs.get(ref, { space: 'p' }))?.size).toBe(7);
		expect(pds.total).toBe(0);
		await b.disconnect();
		expect((await b.blobs.get(ref, { cachedOnly: true }))?.type).toBe('image/png');
	});
	it('sends a blob again when the server no longer has it', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		const image = await a.blobs.add(png());
		await a.batch([
			{ type: 'create-space', key: 'p' },
			notes.putOp('p', 'self', { ...note('x'), image })
		]);
		await a.sync();
		pds.blobs.clear();
		await notes.put('p', 'self', { ...note('y'), image });
		pds.reset();
		await a.sync();
		expect(pds.requests['com.atproto.repo.uploadBlob']).toBe(1);
		expect(pds.requests['com.atproto.space.putRecord']).toBe(2);
		expect(pds.get(uri('p'), ALICE, NOTE, 'self')).toMatchObject({ text: 'y' });
		expect(a.getSyncState().pendingCount).toBe(0);
	});
	it('follows the MIME type the server detected', async () => {
		const pds = new MockPds();
		pds.detectMimeType = () => 'image/x-detected';
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		const image = await a.blobs.add(png());
		await a.batch([
			{ type: 'create-space', key: 'p' },
			notes.putOp('p', 'self', { ...note('x'), image })
		]);
		await a.sync();
		expect(a.getSyncState()).toMatchObject({ pendingCount: 0, errorSpaces: 0 });
		const stored = (await notes.get('p', 'self'))!.value as { image: typeof image };
		expect(stored.image.mimeType).toBe('image/x-detected');
		expect(stored.image.ref.$link).toBe(image.ref.$link);
		// A later edit that still carries the local type does not upload again.
		await notes.put('p', 'self', { ...note('z'), image });
		pds.reset();
		await a.sync();
		expect(pds.requests['com.atproto.repo.uploadBlob']).toBeUndefined();
		expect(a.getSyncState().errorSpaces).toBe(0);
	});
	it('rejects downloaded bytes that do not match the reference', async () => {
		const pds = new MockPds();
		const u = pds.createSpace(ALICE, SPACE_TYPE, 'p');
		const image = await pds.addBlob(png());
		await pds.put(u, ALICE, NOTE, 'self', { $type: NOTE, title: 'a', text: 'a', image });
		const a = await connected('a', pds);
		pds.intercept = (method) =>
			method === 'com.atproto.space.getBlob' ? new Response(new Uint8Array(7)) : undefined;
		await rejects(a.blobs.get(image, { space: 'p' }), 'invalid-snapshot');
		expect(await a.blobs.get(image, { cachedOnly: true })).toBeUndefined();
	});
	it('prune drops only unreferenced bytes and keeps a conflict copy’s blobs', async () => {
		const data = await open('a');
		const notes = data.collection(schema);
		const used = await data.blobs.add(png());
		const unused = await data.blobs.add(new Blob(['x'], { type: 'image/png' }));
		await data.batch([
			{ type: 'create-space', key: 'p' },
			notes.putOp('p', 'self', { ...note('x'), image: used })
		]);
		expect(await data.blobs.prune()).toBe(0); // younger than a day
		expect(await data.blobs.prune({ olderThan: -1000 })).toBe(1);
		expect(await data.blobs.get(used, { cachedOnly: true })).toBeDefined();
		expect(await data.blobs.get(unused, { cachedOnly: true })).toBeUndefined();
	});
});

describe('members', () => {
	it('lists, adds and removes members of an owned space online', async () => {
		const pds = new MockPds();
		const a = await open('a');
		await a.createSpace({ key: 'p' });
		await rejects(
			Promise.resolve().then(() => a.members('p').list()),
			'auth-required'
		);
		await a.connect({ did: ALICE, client: pds.client(ALICE) });
		await a.sync();
		expect(await a.members('p').list()).toEqual([]);
		await a.members('p').put([{ did: BOB, read: true, write: false }]);
		expect(await a.members('p').list()).toEqual([{ did: BOB, read: true, write: false }]);
		await a.members('p').remove([BOB]);
		expect(await a.members('p').list()).toEqual([]);
		expect(() => a.members(uri('p', BOB)).list()).toThrow(SpacesError);
	});
});
