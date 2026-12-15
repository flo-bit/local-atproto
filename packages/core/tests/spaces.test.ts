import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SpacesError, eraseSpaces, type SpacesEvent } from '../src/index.js';
import { Storage } from '../src/storage.js';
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
	ref,
	schema,
	until,
	uri
} from './helpers.js';

afterEach(closeAll);
const code = (expected: string) => (error: unknown) =>
	error instanceof SpacesError && error.code === expected;
const rejects = (promise: Promise<unknown>, expected: string) =>
	expect(promise).rejects.toSatisfy(code(expected));
const LATEST = 'com.atproto.space.getLatestCommit',
	GET_SPACE = 'com.atproto.space.getSpace';
/** The request log with the two reads that go out together before a write in one order. */
const ordered = (log: readonly string[]) => {
	const out = [...log];
	for (let i = 0; i + 1 < out.length; i++)
		if (out[i] === GET_SPACE && out[i + 1] === LATEST) [out[i], out[i + 1]] = [LATEST, GET_SPACE];
	return out;
};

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
		await rejects(data.joinSpace('p'), 'invalid-record');
		expect(await data.writers('p')).toEqual([]);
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
			{ type: 'changed', spaces: [ref('new'), ref('old')], origin: 'local' }
		]);
	});
	it('rejects prepared operations from another account or a previous opening', async () => {
		const alice = await open('a');
		const notes = alice.collection(schema);
		const edits = [
			notes.putOp('p', 'self', note('private')),
			notes.deleteOp('p', 'self'),
			notes.putOp(uri('p', BOB), 'self', note('private'))
		];
		await alice.close();
		const bob = await open('a', { did: BOB });
		for (const edit of edits) {
			await rejects(bob.batch([{ type: 'create-space', key: 'p' }, edit]), 'invalid-record');
			expect(await bob.spaces()).toEqual([]);
		}
		const again = await open('a');
		await rejects(again.batch([{ type: 'create-space', key: 'p' }, edits[0]!]), 'invalid-record');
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
			spaces: [ref('p')],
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
		expect(pds.requests['com.atproto.space.getSpace']).toBe(5);
		pds.reset();
		await pds.put(uri('p3'), ALICE, NOTE, 'self', {
			$type: NOTE,
			title: 'x',
			text: 'changed elsewhere'
		});
		const events: SpacesEvent[] = [];
		b.subscribe((event) => events.push(event));
		await b.sync();
		// The changed space is fetched, with its policy read alongside.
		expect(pds.log[0]).toBe('com.atproto.space.listSpaces');
		expect(pds.log.slice(1).sort()).toEqual([
			'com.atproto.space.getRepo',
			'com.atproto.space.getSpace'
		]);
		expect(events.filter((e) => e.type === 'changed')).toEqual([
			{ type: 'changed', spaces: [ref('p3')], origin: 'remote' }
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
		expect(pds.log.filter((m) => m === 'com.atproto.space.listSpaces').length).toBe(3);
		expect(pds.log.filter((m) => m === 'com.atproto.space.getSpace').length).toBe(5);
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
		await until(() => a.getSyncState().pendingCount === 0 && a.getSyncState().status === 'idle');
		// Right before the write: the space's state and its policy, read together.
		expect(ordered(pds.log)).toEqual([LATEST, GET_SPACE, 'com.atproto.space.putRecord']);
		pds.reset();
		await notes.put('p2', 'self', note('typed more'));
		await notes.put('p2', 'self', note('typed even more'));
		await until(() => a.getSyncState().pendingCount === 0 && a.getSyncState().status === 'idle');
		expect(ordered(pds.log)).toEqual([LATEST, GET_SPACE, 'com.atproto.space.putRecord']);
		expect(pds.get(uri('p2'), ALICE, NOTE, 'self')).toMatchObject({ text: 'typed even more' });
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
	it.each(['empty', 'truncated'])(
		'still sends pending deletes when the listing is %s',
		async (kind) => {
			const pds = new MockPds(),
				a = await connected('a', pds);
			await a.createSpace({ key: 'gone' });
			await a.collection(schema).put('gone', 'self', note('delete me'));
			if (kind === 'truncated') await a.createSpace({ key: 'keep' });
			await a.sync();
			await a.deleteSpace('gone');
			pds.reset();
			pds.intercept = (method) =>
				method.endsWith('.listSpaces')
					? Response.json({ spaces: kind === 'empty' ? [] : [{ space: uri('keep') }] })
					: undefined;
			await a.sync();
			expect(pds.requests['com.atproto.space.deleteSpace']).toBe(1);
			expect(pds.spaces.has(uri('gone'))).toBe(false);
			expect(a.getSyncState()).toMatchObject({ pendingCount: 0, errorSpaces: 0 });
			pds.intercept = undefined;
			await a.sync();
			expect(await a.getSpace('gone')).toBeUndefined();
		}
	);
	it('preserves clean and edited records omitted from a nonempty listing until confirmed gone', async () => {
		const pds = new MockPds(),
			a = await connected('a', pds);
		const notes = a.collection(schema);
		await a.createSpace({ key: 'keep' });
		await a.createSpace({ key: 'omitted' });
		await notes.put('omitted', 'one', note('clean'));
		await notes.put('omitted', 'two', note('base'));
		await a.sync();
		await notes.put('omitted', 'two', note('pending'));
		pds.intercept = (method) =>
			method.endsWith('.listSpaces')
				? Response.json({ spaces: [{ space: uri('keep') }] })
				: undefined;
		await a.sync({ acceptRemoteDeletions: true });
		expect(await notes.get('omitted', 'one')).toMatchObject({ value: { text: 'clean' } });
		expect(await notes.get('omitted', 'two')).toMatchObject({
			value: { text: 'pending' },
			pending: true
		});
		expect(await a.getSpace('omitted')).toMatchObject({ error: { code: 'invalid-snapshot' } });
		expect(await a.conflicts.list()).toEqual([]);
		pds.intercept = undefined;
		pds.deleteSpace(uri('omitted'));
		await a.sync();
		expect(await a.getSpace('omitted')).toBeUndefined();
		expect(await a.conflicts.list()).toMatchObject([
			{ kind: 'space-deleted', local: { text: 'pending' } }
		]);
	});
	it('keeps the only synced space when an empty listing contradicts its direct lookup', async () => {
		const pds = new MockPds(),
			a = await connected('a', pds);
		await a.createSpace({ key: 'library' });
		await a.collection(schema).put('library', 'self', note('saved'));
		await a.sync();
		pds.intercept = (method) =>
			method.endsWith('.listSpaces') ? Response.json({ spaces: [] }) : undefined;
		await a.sync();
		expect(await a.collection(schema).get('library', 'self')).toMatchObject({
			value: { text: 'saved' }
		});
		expect(a.getSyncState().errorSpaces).toBe(1);
		pds.intercept = undefined;
		await a.sync();
		expect(a.getSyncState().errorSpaces).toBe(0);
		pds.deleteSpace(uri('library'));
		await a.sync();
		expect(await a.spaces()).toEqual([]);
	});
	it('keeps an omitted tombstone pending when its direct check fails', async () => {
		const pds = new MockPds(),
			a = await connected('a', pds);
		await a.createSpace({ key: 'p' });
		await a.sync();
		await a.deleteSpace('p');
		pds.intercept = (method) => {
			if (method.endsWith('.listSpaces')) return Response.json({ spaces: [] });
			if (method === GET_SPACE) return Response.json({ error: 'InvalidRequest' }, { status: 400 });
		};
		await a.sync();
		expect(a.getSyncState()).toMatchObject({ pendingCount: 1, failedDeletions: [{ key: 'p' }] });
		expect(a.getSyncState().personal).toMatchObject({
			pendingCount: 1,
			errorSpaces: 1,
			failedDeletions: [{ key: 'p' }]
		});
		expect(pds.spaces.has(uri('p'))).toBe(true);
		pds.intercept = undefined;
		await a.sync();
		expect(pds.spaces.has(uri('p'))).toBe(false);
		expect(a.getSyncState().pendingCount).toBe(0);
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
	it.each([
		['another policy type', { $type: 'com.atproto.personalspace.policy' }],
		['a publicly readable space', { $type: 'com.atproto.memberspace.policy', publicRead: true }],
		['a publicly writable space', { $type: 'com.atproto.memberspace.policy', publicWrite: true }]
	])('never writes into a listed space with %s', async (_name, policy) => {
		const pds = new MockPds();
		const u = pds.createSpace(ALICE, SPACE_TYPE, 'p', policy);
		await pds.put(u, ALICE, NOTE, 'self', { $type: NOTE, title: 'x', text: 'already public' });
		pds.createSpace(ALICE, SPACE_TYPE, 'fine');
		// The same key is created here, offline, with a private note in it.
		const a = await open('a');
		await a.batch([
			{ type: 'create-space', key: 'p' },
			a.collection(schema).putOp('p', 'self', note('private'))
		]);
		await a.connect({ did: ALICE, client: pds.client(ALICE) });
		await a.sync();
		expect(await a.getSpace('p')).toMatchObject({
			state: 'error',
			error: { code: 'unsafe-space' }
		});
		expect(await a.getSpace('fine')).toMatchObject({ state: 'synced' });
		expect(pds.get(u, ALICE, NOTE, 'self')).toMatchObject({ text: 'already public' });
		expect(pds.requests['com.atproto.space.putRecord']).toBeUndefined();
		expect(pds.requests['com.atproto.space.getRepo']).toBeUndefined();
		expect(pds.spaces.get(u)?.policy).toEqual(policy);
		// The private note stays here, pending.
		expect(await a.collection(schema).get('p', 'self')).toMatchObject({
			pending: true,
			value: { text: 'private' }
		});
		// A second device does not download it either.
		const b = await connected('b', pds);
		expect(await b.getSpace('p')).toMatchObject({
			state: 'error',
			error: { code: 'unsafe-space' }
		});
		expect(await b.collection(schema).list()).toEqual([]);
	});
	it('accepts a private member-list space with members, allowedApps or published copies', async () => {
		const pds = new MockPds();
		const u = pds.createSpace(ALICE, SPACE_TYPE, 'p', {
			$type: 'com.atproto.memberspace.policy',
			publicRead: false,
			publicWrite: false,
			allowedApps: ['https://notes.example/oauth-client-metadata.json'],
			publishPolicy: true,
			publishMembers: true
		});
		await pds.put(u, ALICE, NOTE, 'self', { $type: NOTE, title: 'x', text: 'shared later' });
		const a = await connected('a', pds);
		expect(await a.getSpace('p')).toMatchObject({ state: 'synced' });
		pds.reset();
		await a.sync();
		// Checked once per browser, not on every pass.
		expect(pds.log).toEqual(['com.atproto.space.listSpaces']);
	});
	describe('a policy changed on the server after it was read', () => {
		const PUBLIC = { $type: 'com.atproto.memberspace.policy', publicRead: true };
		/** A synced space `p` whose policy other software then makes public, with no record written. */
		async function madePublic() {
			const pds = new MockPds();
			const a = await connected('a', pds);
			const notes = a.collection(schema);
			await a.batch([{ type: 'create-space', key: 'p' }, notes.putOp('p', 'self', note('v1'))]);
			await a.sync();
			pds.spaces.get(uri('p'))!.policy = PUBLIC;
			return { pds, a, notes };
		}
		const refused = async (pds: MockPds, a: Awaited<ReturnType<typeof madePublic>>['a']) => {
			expect(await a.getSpace('p')).toMatchObject({
				state: 'error',
				error: { code: 'unsafe-space' }
			});
			expect(pds.requests['com.atproto.space.putRecord']).toBeUndefined();
			expect(await a.collection(schema).get('p', 'self')).toMatchObject({ pending: true });
		};
		it('is read with every write, so a policy made public in place is seen at the next one', async () => {
			const { pds, a, notes } = await madePublic();
			await notes.put('p', 'self', note('v2'));
			pds.reset();
			await a.sync();
			expect(pds.requests['com.atproto.space.getSpace']).toBe(1);
			await refused(pds, a);
			expect(pds.get(uri('p'), ALICE, NOTE, 'self')).toMatchObject({ text: 'v1' });
		});
		it('also in a push pass, right after the policy was read and found private', async () => {
			const pds = new MockPds();
			const a = await open('a', { syncDelay: 10 });
			await a.connect({ did: ALICE, client: pds.client(ALICE) });
			const notes = a.collection(schema);
			await a.batch([{ type: 'create-space', key: 'p' }, notes.putOp('p', 'self', note('v1'))]);
			await until(() => a.getSyncState().pendingCount === 0 && a.getSyncState().status === 'idle');
			await notes.put('p', 'self', note('v2'));
			await until(() => a.getSyncState().pendingCount === 0);
			// Made public in place: no record changes, the listing would show nothing.
			pds.spaces.get(uri('p'))!.policy = PUBLIC;
			await notes.put('p', 'self', note('v3'));
			await until(async () => (await a.getSpace('p'))?.state === 'error');
			expect(await a.getSpace('p')).toMatchObject({ error: { code: 'unsafe-space' } });
			expect(pds.get(uri('p'), ALICE, NOTE, 'self')).toMatchObject({ text: 'v2' });
		});
		it('once refused, no tab writes to it until a reading accepts it again', async () => {
			const { pds, a, notes } = await madePublic();
			await a.connect({ did: ALICE, client: pds.client(ALICE) });
			await notes.put('p', 'self', note('v2'));
			await a.sync();
			// Another tab of the same browser, whose own reading would still be recent.
			const other = await connected('a', pds);
			pds.reset();
			await other.sync();
			expect(pds.requests['com.atproto.space.putRecord']).toBeUndefined();
			expect(pds.requests['com.atproto.space.getSpace']).toBe(1);
			pds.spaces.get(uri('p'))!.policy = { $type: 'com.atproto.memberspace.policy' };
			await other.sync();
			expect(await other.getSpace('p')).toMatchObject({ state: 'synced' });
			expect(pds.get(uri('p'), ALICE, NOTE, 'self')).toMatchObject({ text: 'v2' });
		});
	});
	it('a space deleted and made again in public under the same key gets no private writes', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		await a.batch([{ type: 'create-space', key: 'p' }, notes.putOp('p', 'self', note('private'))]);
		await a.sync();
		// Other software deletes it and creates it again, public, with a record of its own.
		pds.deleteSpace(uri('p'));
		pds.createSpace(ALICE, SPACE_TYPE, 'p', {
			$type: 'com.atproto.memberspace.policy',
			publicRead: true
		});
		await pds.put(uri('p'), ALICE, NOTE, 'other', { $type: NOTE, title: 'x', text: 'public' });
		await notes.put('p', 'new', note('SECRET-NEW'));
		pds.reset();
		await a.sync();
		expect(pds.requests['com.atproto.space.getSpace']).toBe(1);
		const written = () =>
			(pds.requests['com.atproto.space.putRecord'] ?? 0) +
			(pds.requests['com.atproto.space.applyWrites'] ?? 0);
		expect(written()).toBe(0);
		expect(pds.records(uri('p'), ALICE).map((r) => r.path)).toEqual([`${NOTE}/other`]);
		expect(await a.getSpace('p')).toMatchObject({
			state: 'error',
			error: { code: 'unsafe-space' }
		});
		expect(await notes.get('p', 'new')).toMatchObject({
			pending: true,
			value: { text: 'SECRET-NEW' }
		});
		// Each later attempt reads the policy before anything else, and stops there.
		await notes.put('p', 'new', note('SECRET-NEWER'));
		pds.reset();
		await a.sync();
		expect(pds.log).toEqual(['com.atproto.space.listSpaces', 'com.atproto.space.getSpace']);
		// Made private again, it syncs, with the server's content.
		pds.spaces.get(uri('p'))!.policy = { $type: 'com.atproto.memberspace.policy' };
		await a.sync();
		expect(await a.getSpace('p')).toMatchObject({ state: 'synced' });
		expect(pds.get(uri('p'), ALICE, NOTE, 'new')).toMatchObject({ text: 'SECRET-NEWER' });
		expect((await notes.list()).map((e) => e.rkey)).toEqual(['new', 'other']);
	});
	it('the same holds for an empty space, which shows no sign of having been made again', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		await a.createSpace({ key: 'p' });
		await a.sync();
		pds.deleteSpace(uri('p'));
		pds.createSpace(ALICE, SPACE_TYPE, 'p', {
			$type: 'com.atproto.memberspace.policy',
			publicRead: true
		});
		await a.collection(schema).put('p', 'self', note('SECRET'));
		pds.reset();
		await a.sync();
		expect(pds.requests['com.atproto.space.getSpace']).toBe(1);
		expect(pds.requests['com.atproto.space.putRecord']).toBeUndefined();
		expect(pds.records(uri('p'), ALICE)).toEqual([]);
		expect(await a.getSpace('p')).toMatchObject({ error: { code: 'unsafe-space' } });
	});
	describe('a synced space deleted on the server and made again empty, with an edit waiting', () => {
		async function remadeEmpty(policy?: Record<string, unknown>) {
			const pds = new MockPds();
			const a = await connected('a', pds);
			const notes = a.collection(schema);
			await a.batch([{ type: 'create-space', key: 'p' }, notes.putOp('p', 'self', note('v1'))]);
			await a.sync();
			pds.deleteSpace(uri('p'));
			pds.createSpace(ALICE, SPACE_TYPE, 'p', policy);
			await notes.put('p', 'self', note('v2 edited here'));
			return { pds, a, notes };
		}
		it('private: it syncs, and the edit is kept as a copy of a record deleted there', async () => {
			const { pds, a, notes } = await remadeEmpty();
			await a.sync();
			await a.sync();
			expect(await a.getSpace('p')).toMatchObject({ state: 'synced' });
			expect(a.getSyncState()).toMatchObject({ errorSpaces: 0, pendingCount: 0 });
			expect(await notes.list()).toEqual([]);
			expect(await a.conflicts.list()).toMatchObject([
				{ key: 'p', kind: 'update', local: { text: 'v2 edited here' }, remote: null }
			]);
			expect(pds.records(uri('p'), ALICE)).toEqual([]);
		});
		it('public: it is refused, not reported missing', async () => {
			const { pds, a } = await remadeEmpty({
				$type: 'com.atproto.memberspace.policy',
				publicRead: true
			});
			await a.sync();
			expect(await a.getSpace('p')).toMatchObject({ error: { code: 'unsafe-space' } });
			pds.reset();
			await a.sync();
			// Unchecked again: the policy is read before anything else.
			expect(pds.log).toEqual(['com.atproto.space.listSpaces', 'com.atproto.space.getSpace']);
			expect(pds.records(uri('p'), ALICE)).toEqual([]);
		});
	});
	it('a refusal from any request, not only a policy reading, makes the space unchecked again', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		await a.batch([{ type: 'create-space', key: 'p' }, notes.putOp('p', 'self', note('v1'))]);
		await a.sync();
		await notes.put('p', 'self', note('v2'));
		// The write itself is refused for the space's policy, which is public by now.
		pds.intercept = (method) => {
			if (method !== 'com.atproto.space.putRecord') return undefined;
			pds.intercept = undefined;
			pds.spaces.get(uri('p'))!.policy = {
				$type: 'com.atproto.memberspace.policy',
				publicRead: true
			};
			return new Response(JSON.stringify({ error: 'PolicyMismatch' }), {
				status: 400,
				headers: { 'content-type': 'application/json' }
			});
		};
		await a.sync();
		expect(await a.getSpace('p')).toMatchObject({ error: { code: 'unsafe-space' } });
		pds.reset();
		await a.sync();
		expect(pds.log).toEqual(['com.atproto.space.listSpaces', 'com.atproto.space.getSpace']);
		expect(pds.get(uri('p'), ALICE, NOTE, 'self')).toMatchObject({ text: 'v1' });
	});
	it('deleting a space that is not private any more leaves it untouched, also when it is empty', async () => {
		const pds = new MockPds();
		const PUBLIC = { $type: 'com.atproto.memberspace.policy', publicRead: true };
		// Two empty spaces of other kinds, refused when listed.
		pds.createSpace(ALICE, SPACE_TYPE, 'public', PUBLIC);
		pds.createSpace(ALICE, SPACE_TYPE, 'managed', { $type: 'com.atproto.managedspace.policy' });
		const a = await connected('a', pds);
		// A synced private note whose policy is then made public in place.
		const notes = a.collection(schema);
		await a.batch([{ type: 'create-space', key: 'p' }, notes.putOp('p', 'self', note('v1'))]);
		await a.sync();
		pds.spaces.get(uri('p'))!.policy = PUBLIC;
		// An ordinary private space, deleted the normal way.
		await a.createSpace({ key: 'ok' });
		await a.sync();
		await a.deleteSpaces(['public', 'managed', 'p', 'ok']);
		pds.reset();
		await a.sync();
		expect(pds.requests['com.atproto.space.deleteSpace']).toBe(1);
		expect(pds.spaces.has(uri('ok'))).toBe(false);
		for (const key of ['public', 'managed', 'p']) {
			expect(pds.spaces.has(uri(key))).toBe(true);
			expect(await a.getSpace(key)).toMatchObject({ error: { code: 'unsafe-space' } });
		}
		expect(pds.get(uri('p'), ALICE, NOTE, 'self')).toMatchObject({ text: 'v1' });
		// A space deleted on the server already is simply gone here too.
		await a.createSpace({ key: 'gone' });
		await a.sync();
		pds.deleteSpace(uri('gone'));
		await a.deleteSpace('gone');
		await a.sync();
		expect(await a.getSpace('gone')).toBeUndefined();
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
		expect(events).toContainEqual({ type: 'conflict', id: copies[0]!.id, space: ref('p') });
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
		// The upload took time: the new space is looked at again, policy included, before the write.
		expect(ordered(pds.log)).toEqual([
			'com.atproto.space.listSpaces',
			'com.atproto.space.createSpace',
			'com.atproto.repo.uploadBlob',
			LATEST,
			GET_SPACE,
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
	describe('a space made public while its images upload gets nothing', () => {
		const PUBLIC = { $type: 'com.atproto.memberspace.policy', publicRead: true };
		/** During the first upload, other software deletes `p` and makes it again, public. */
		const remadeDuringUpload = (pds: MockPds) => {
			pds.intercept = async (method) => {
				if (method !== 'com.atproto.repo.uploadBlob') return undefined;
				pds.intercept = undefined;
				pds.deleteSpace(uri('p'));
				pds.createSpace(ALICE, SPACE_TYPE, 'p', PUBLIC);
				await pds.put(uri('p'), ALICE, NOTE, 'other', { $type: NOTE, title: 'x', text: 'public' });
				return undefined;
			};
		};
		const nothingWritten = async (pds: MockPds, a: Awaited<ReturnType<typeof open>>) => {
			expect(pds.requests['com.atproto.space.putRecord']).toBeUndefined();
			expect(pds.records(uri('p'), ALICE).map((r) => r.path)).toEqual([`${NOTE}/other`]);
			expect(await a.getSpace('p')).toMatchObject({
				state: 'error',
				error: { code: 'unsafe-space' }
			});
		};
		it('a space this pass creates', async () => {
			const pds = new MockPds();
			const a = await connected('a', pds);
			const notes = a.collection(schema);
			const image = await a.blobs.add(png());
			await a.batch([
				{ type: 'create-space', key: 'p' },
				notes.putOp('p', 'self', { ...note('private, with image'), image })
			]);
			remadeDuringUpload(pds);
			pds.reset();
			await a.sync();
			await nothingWritten(pds, a);
		});
		it('a key created offline that another device had created already', async () => {
			const pds = new MockPds();
			pds.createSpace(ALICE, SPACE_TYPE, 'p');
			const a = await open('a');
			const notes = a.collection(schema);
			const image = await a.blobs.add(png());
			await a.batch([
				{ type: 'create-space', key: 'p' },
				notes.putOp('p', 'self', { ...note('private, with image'), image })
			]);
			await a.connect({ did: ALICE, client: pds.client(ALICE) });
			remadeDuringUpload(pds);
			pds.reset();
			await a.sync();
			await nothingWritten(pds, a);
		});
		it('a space this pass creates, when the upload limit then refuses the image', async () => {
			const pds = new MockPds();
			const a = await connected('a', pds);
			const notes = a.collection(schema);
			const image = await a.blobs.add(png());
			pds.uploadLimit = 0;
			await a.batch([
				{ type: 'create-space', key: 'p' },
				notes.putOp('p', 'image', { ...note('held back'), image }),
				notes.putOp('p', 'text', note('private text'))
			]);
			remadeDuringUpload(pds);
			pds.reset();
			await a.sync();
			expect(pds.requests['com.atproto.repo.uploadBlob']).toBe(1);
			await nothingWritten(pds, a);
		});
		it('an image uploaded again because the server dropped it', async () => {
			const pds = new MockPds();
			const a = await connected('a', pds);
			const notes = a.collection(schema);
			const image = await a.blobs.add(png());
			await a.batch([
				{ type: 'create-space', key: 'p' },
				notes.putOp('p', 'self', { ...note('v1'), image })
			]);
			await a.sync();
			pds.blobs.clear();
			await notes.put('p', 'self', { ...note('v2 private'), image });
			// The policy is made public in place while the dropped image is uploaded again.
			pds.intercept = (method) => {
				if (method === 'com.atproto.repo.uploadBlob') pds.spaces.get(uri('p'))!.policy = PUBLIC;
				return undefined;
			};
			await a.sync();
			expect(pds.get(uri('p'), ALICE, NOTE, 'self')).toMatchObject({ text: 'v1' });
			expect(await a.getSpace('p')).toMatchObject({ error: { code: 'unsafe-space' } });
			expect(await notes.get('p', 'self')).toMatchObject({ pending: true });
		});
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
		await rejects(a.members('p').list(), 'auth-required');
		await a.connect({ did: ALICE, client: pds.client(ALICE) });
		await a.sync();
		expect(await a.members('p').list()).toEqual([]);
		await a.members('p').put([{ did: BOB, read: true, write: false }]);
		expect(await a.members('p').list()).toEqual([{ did: BOB, read: true, write: false }]);
		await a.members('p').remove([BOB]);
		expect(await a.members('p').list()).toEqual([]);
		// Always a rejected promise, never a synchronous throw.
		await rejects(a.members(uri('p', BOB)).list(), 'not-implemented');
		await a.disconnect();
		await rejects(a.members('p').put([]), 'auth-required');
	});
});

describe('races between local changes and a running pass', () => {
	/** Run `during` when the server receives `method`, before it answers. */
	const when = (pds: MockPds, method: string, during: () => Promise<unknown>) => {
		pds.intercept = async (called) => {
			if (called !== method) return undefined;
			pds.intercept = undefined;
			await during();
			return undefined;
		};
	};
	/** Another device's write arriving at the server. (Two datasets in one process share a Web Lock, so it cannot be a nested sync.) */
	const elsewhere = (pds: MockPds, key: string, rkey: string, text: string) =>
		pds.put(uri(key), ALICE, NOTE, rkey, { $type: NOTE, title: text, text });
	async function twoDevices() {
		const pds = new MockPds();
		const a = await connected('a', pds);
		await a.batch([
			{ type: 'create-space', key: 'keep' },
			{ type: 'create-space', key: 'p' },
			a.collection(schema).putOp('p', 'self', note('v0'))
		]);
		await a.sync();
		const b = await connected('b', pds);
		return { pds, a, b, an: a.collection(schema), bn: b.collection(schema) };
	}
	it('a space deleted during a download is not deleted on the server with unseen edits', async () => {
		const { pds, a, b, an, bn } = await twoDevices();
		await an.put('p', 'self', note('v1 from A'));
		await a.sync();
		// B starts downloading v1; its user, still looking at v0, deletes the page meanwhile.
		when(pds, 'com.atproto.space.getRepo', () => b.deleteSpace('p'));
		await b.sync();
		await b.sync();
		expect(pds.get(uri('p'), ALICE, NOTE, 'self')).toMatchObject({ text: 'v1 from A' });
		expect(await bn.get('p', 'self')).toMatchObject({ value: { text: 'v1 from A' } });
		expect(await b.conflicts.list()).toMatchObject([{ key: 'p', kind: 'space-delete-cancelled' }]);
	});
	it('a record deleted while its first upload is in flight does not come back', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		await a.batch([{ type: 'create-space', key: 'p' }, notes.putOp('p', 'gone', note('brief'))]);
		when(pds, 'com.atproto.space.putRecord', () => notes.delete('p', 'gone'));
		await a.sync();
		expect(await notes.get('p', 'gone')).toBeUndefined();
		expect(a.getSyncState().pendingCount).toBe(1); // the delete that now has to follow
		await a.sync();
		await a.sync();
		expect(pds.records(uri('p'), ALICE)).toEqual([]);
		expect(await notes.list()).toEqual([]);
		expect(a.getSyncState().pendingCount).toBe(0);
		expect(await a.conflicts.list()).toEqual([]);
	});
	it('a space deleted while a record upload is in flight is deleted, not resurrected', async () => {
		const { pds, a, an } = await twoDevices();
		await an.put('p', 'self', note('last words'));
		when(pds, 'com.atproto.space.putRecord', () => a.deleteSpace('p'));
		await a.sync();
		await a.sync();
		expect(pds.spaces.has(uri('p'))).toBe(false);
		expect((await a.spaces()).map((s) => s.key)).toEqual(['keep']);
		expect(await a.conflicts.list()).toEqual([]);
	});
	it('a cancelled space delete that cannot download leaves the delete pending, not an empty space', async () => {
		const { pds, a, b, an, bn } = await twoDevices();
		await an.put('p', 'self', note('A kept writing'));
		await a.sync();
		await b.deleteSpace('p');
		pds.intercept = (method) =>
			method === 'com.atproto.space.getRepo'
				? new Response(JSON.stringify({ error: 'InternalServerError' }), { status: 500 })
				: undefined;
		await expect(b.sync()).rejects.toMatchObject({ code: 'network' });
		expect((await b.spaces()).map((s) => s.key)).toEqual(['keep']);
		expect(await b.conflicts.list()).toEqual([]);
		pds.intercept = undefined;
		await b.sync();
		expect(await bn.get('p', 'self')).toMatchObject({ value: { text: 'A kept writing' } });
		expect(await b.conflicts.list()).toMatchObject([{ kind: 'space-delete-cancelled' }]);
	});
	it('a change made elsewhere during a blob upload still becomes a conflict copy', async () => {
		const { pds, a, b, an, bn } = await twoDevices();
		const image = await b.blobs.add(new Blob([new Uint8Array(64)], { type: 'image/png' }));
		await bn.put('p', 'self', { ...note('B with image'), image });
		// While B's image uploads, A's edit reaches the server.
		when(pds, 'com.atproto.repo.uploadBlob', () => elsewhere(pds, 'p', 'self', 'A meanwhile'));
		pds.reset();
		await b.sync();
		expect(pds.get(uri('p'), ALICE, NOTE, 'self')).toMatchObject({ text: 'A meanwhile' });
		expect(await b.conflicts.list()).toMatchObject([
			{ kind: 'update', local: { text: 'B with image' }, remote: { text: 'A meanwhile' } }
		]);
		// The upload came before the check, and the check right before the (skipped) write.
		const order = pds.log.filter((m) => /uploadBlob|getLatestCommit|putRecord/.test(m));
		expect(order.slice(0, 2)).toEqual([
			'com.atproto.repo.uploadBlob',
			'com.atproto.space.getLatestCommit'
		]);
	});
	it('a full pass does not trust its listing for a space it is about to write or delete', async () => {
		const { pds, a, b, an, bn } = await twoDevices();
		await bn.put('p', 'self', note('B edit'));
		await b.deleteSpace('keep');
		// A writes to both after B's pass has listed them.
		pds.intercept = async (method, input) => {
			// After the listing's last page was computed, before it is answered.
			if (method !== 'com.atproto.space.listSpaces') return undefined;
			pds.intercept = undefined;
			const page = await pds.fetch(ALICE, {
				url: `/xrpc/${method}?spaceDid=${ALICE}&spaceType=${SPACE_TYPE}&limit=${String(input.limit)}`
			});
			await elsewhere(pds, 'p', 'self', 'A after the listing');
			await elsewhere(pds, 'keep', 'self', 'A writes into keep');
			return page;
		};
		await b.sync();
		expect(pds.get(uri('p'), ALICE, NOTE, 'self')).toMatchObject({ text: 'A after the listing' });
		expect(pds.get(uri('keep'), ALICE, NOTE, 'self')).toMatchObject({ text: 'A writes into keep' });
		expect((await b.conflicts.list()).map((c) => [c.key, c.kind]).sort()).toEqual([
			['keep', 'space-delete-cancelled'],
			['p', 'update']
		]);
	});
	it('several pending writes in one space are one commit', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		await a.batch([
			{ type: 'create-space', key: 'p' },
			notes.putOp('p', 'one', note('1')),
			notes.putOp('p', 'two', note('2'))
		]);
		await a.sync();
		await a.batch([
			notes.putOp('p', 'one', note('1 edited')),
			notes.deleteOp('p', 'two'),
			notes.putOp('p', 'three', note('3'))
		]);
		pds.reset();
		await a.sync();
		expect(ordered(pds.log)).toEqual([
			'com.atproto.space.listSpaces',
			LATEST,
			GET_SPACE,
			'com.atproto.space.applyWrites'
		]);
		expect(pds.records(uri('p'), ALICE).map((r) => (r.value as { text: string }).text)).toEqual([
			'1 edited',
			'3'
		]);
		expect(a.getSyncState().pendingCount).toBe(0);
		pds.reset();
		await a.sync();
		expect(pds.log).toEqual(['com.atproto.space.listSpaces']); // the computed digest was right
	});
	it('a batch that meets changes twice reports a conflict on the space and converges on the next pass', async () => {
		const { pds, b, bn } = await twoDevices();
		await b.batch(['new', 'other', 'third'].map((rkey) => bn.putOp('p', rkey, note(`B ${rkey}`))));
		// A creates a record B is about to create, before each of B's two batches.
		let n = 0;
		pds.intercept = async (method) => {
			if (method !== 'com.atproto.space.applyWrites' || n >= 2) return undefined;
			await elsewhere(pds, 'p', ++n === 1 ? 'new' : 'other', `A ${n}`);
			return undefined;
		};
		await b.sync();
		// Not "invalid record": nothing is wrong with the record.
		expect(await b.getSpace('p')).toMatchObject({
			state: 'error',
			error: { code: 'conflict' }
		});
		await b.sync();
		expect(b.getSyncState()).toMatchObject({ pendingCount: 0, errorSpaces: 0 });
		expect(pds.get(uri('p'), ALICE, NOTE, 'third')).toMatchObject({ text: 'B third' });
		expect((await b.conflicts.list()).map((c) => [c.rkey, c.local?.text]).sort()).toEqual([
			['new', 'B new'],
			['other', 'B other']
		]);
	});
	/** The server applies the request, and the answer never arrives (a proxy's 502, a dropped connection). */
	const lose = (pds: MockPds, method: string, meanwhile: () => Promise<unknown>) => {
		pds.intercept = async (called, input) => {
			if (called !== method) return undefined;
			pds.intercept = undefined;
			const applied = await pds.fetch(ALICE, {
				url: `/xrpc/${method}`,
				body: JSON.stringify(input)
			});
			expect(applied.status).toBe(200);
			await meanwhile();
			return new Response(JSON.stringify({ error: 'BadGateway' }), { status: 502 });
		};
	};
	it('a write whose answer was lost, edited again meanwhile, is not a conflict', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		const text = async (key: string) =>
			(pds.get(uri(key), ALICE, NOTE, 'self') as { text: string } | undefined)?.text;
		// 1. An edit of a synced record.
		await a.batch([{ type: 'create-space', key: 'p' }, notes.putOp('p', 'self', note('v0'))]);
		await a.sync();
		await notes.put('p', 'self', note('v1'));
		let typed = 0;
		lose(pds, 'com.atproto.space.putRecord', async () => {
			typed = (await notes.put('p', 'self', note('v2'))).revision;
		});
		await rejects(a.sync(), 'network');
		expect(await text('p')).toBe('v1');
		await a.sync();
		expect(await text('p')).toBe('v2');
		expect(await notes.get('p', 'self')).toMatchObject({
			pending: false,
			revision: typed,
			value: { text: 'v2' }
		});
		// 2. The first version of a record, sent with its space.
		await a.batch([{ type: 'create-space', key: 'q' }, notes.putOp('q', 'self', note('first'))]);
		lose(pds, 'com.atproto.space.putRecord', () => notes.put('q', 'self', note('second')));
		await rejects(a.sync(), 'network');
		await a.sync();
		expect(await text('q')).toBe('second');
		// 3. A delete, and the record written again meanwhile.
		await notes.delete('p', 'self');
		lose(pds, 'com.atproto.space.deleteRecord', () => notes.put('p', 'self', note('again')));
		await rejects(a.sync(), 'network');
		expect(await text('p')).toBeUndefined();
		await a.sync();
		expect(await text('p')).toBe('again');

		expect(await a.conflicts.list()).toEqual([]);
		expect(a.getSyncState()).toMatchObject({ pendingCount: 0, errorSpaces: 0 });
		pds.reset();
		await a.sync();
		expect(pds.log).toEqual(['com.atproto.space.listSpaces']);
	});
	it('a record deleted after its first upload lost its answer does not come back', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		await a.batch([{ type: 'create-space', key: 'p' }, notes.putOp('p', 'gone', note('brief'))]);
		lose(pds, 'com.atproto.space.putRecord', () => notes.delete('p', 'gone'));
		await rejects(a.sync(), 'network');
		expect(await notes.get('p', 'gone')).toBeUndefined();
		await a.sync();
		expect(pds.records(uri('p'), ALICE)).toEqual([]);
		expect(await notes.list()).toEqual([]);
		expect(await a.conflicts.list()).toEqual([]);
		expect(a.getSyncState().pendingCount).toBe(0);
		// Deleted before anything was sent: nothing is sent, and nothing is left behind.
		await notes.put('p', 'brief', note('never sent'));
		await notes.delete('p', 'brief');
		expect(a.getSyncState().pendingCount).toBe(0);
	});
	it('a policy reading in parallel with a failed download finishes inside the pass', async () => {
		const { pds, a } = await twoDevices();
		await elsewhere(pds, 'p', 'self', 'v1 elsewhere');
		const good = await pds.fetch(ALICE, {
			url: `/xrpc/com.atproto.space.getRepo?space=${encodeURIComponent(uri('p'))}&repo=${ALICE}`
		});
		const bytes = new Uint8Array(await good.arrayBuffer());
		bytes[bytes.length - 2]! ^= 1;
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		pds.intercept = async (method) => {
			if (method === 'com.atproto.space.getSpace') await held;
			if (method === 'com.atproto.space.getRepo') return new Response(bytes);
			return undefined;
		};
		let done = false;
		const pass = a.sync().finally(() => (done = true));
		await until(() => (pds.requests['com.atproto.space.getRepo'] ?? 0) > 0);
		await new Promise((resolve) => setTimeout(resolve, 50));
		// The download failed at once; the pass still waits for the policy reading.
		expect(done).toBe(false);
		release();
		await pass;
		pds.intercept = undefined;
		expect(await a.getSpace('p')).toMatchObject({ error: { code: 'invalid-snapshot' } });
	});
	it('what was sent but refused, or never arrived, is not taken for this browser\u2019s write later', async () => {
		const { pds, a, an } = await twoDevices();
		// 1. Refused by the server. Then another device writes exactly what was sent.
		await an.put('p', 'self', note('v1'));
		pds.intercept = (method) => {
			if (method !== 'com.atproto.space.putRecord') return undefined;
			pds.intercept = undefined;
			return new Response(JSON.stringify({ error: 'InvalidRequest' }), {
				status: 400,
				headers: { 'content-type': 'application/json' }
			});
		};
		await a.sync();
		await an.put('p', 'self', note('v2'));
		await elsewhere(pds, 'p', 'self', 'v1');
		await a.sync();
		expect(await a.conflicts.list()).toMatchObject([
			{ rkey: 'self', local: { text: 'v2' }, remote: { text: 'v1' } }
		]);
		expect(pds.get(uri('p'), ALICE, NOTE, 'self')).toMatchObject({ text: 'v1' });
		for (const copy of await a.conflicts.list()) await a.conflicts.resolve(copy.id);
		// 2. Lost on the way out, and a later download shows the server never got it.
		await an.put('p', 'self', note('v3'));
		// A proxy answers 502 without passing the request on: for all this browser knows, it
		// may have arrived.
		pds.intercept = (method) => {
			if (method !== 'com.atproto.space.putRecord') return undefined;
			pds.intercept = undefined;
			return new Response(JSON.stringify({ error: 'BadGateway' }), { status: 502 });
		};
		await rejects(a.sync(), 'network');
		await elsewhere(pds, 'p', 'other', 'unrelated');
		// The user edits while that download runs, so the edit waits for the next pass.
		when(pds, 'com.atproto.space.getRepo', () => an.put('p', 'self', note('v4')));
		await a.sync();
		await elsewhere(pds, 'p', 'self', 'v3');
		await a.sync();
		expect(await a.conflicts.list()).toMatchObject([
			{ rkey: 'self', local: { text: 'v4' }, remote: { text: 'v3' } }
		]);
	});
	it('a push longer than one request looks at the space again before each further request', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		await a.batch([{ type: 'create-space', key: 'p' }, notes.putOp('p', 'self', note('v0'))]);
		await a.sync();
		// 201 records: one applyWrites of 200, then one more request.
		await a.batch(
			Array.from({ length: 201 }, (_, i) =>
				notes.putOp('p', `r${String(i).padStart(3, '0')}`, note(`n${i}`))
			)
		);
		// The policy is made public while the first request is on its way.
		pds.intercept = (method) => {
			if (method !== 'com.atproto.space.applyWrites') return undefined;
			pds.intercept = undefined;
			pds.spaces.get(uri('p'))!.policy = {
				$type: 'com.atproto.memberspace.policy',
				publicRead: true
			};
			return undefined;
		};
		pds.reset();
		await a.sync();
		expect(pds.requests['com.atproto.space.getSpace']).toBe(2);
		expect(pds.requests['com.atproto.space.putRecord']).toBeUndefined();
		expect(pds.records(uri('p'), ALICE)).toHaveLength(201); // v0 and the first 200
		expect(await a.getSpace('p')).toMatchObject({ error: { code: 'unsafe-space' } });
		expect(a.getSyncState().pendingCount).toBe(1);
	});
	it('spaces whose only waiting records are held back by the upload limit cost no requests', async () => {
		const pds = new MockPds();
		const a = await open('a', { syncDelay: 10 });
		await a.connect({ did: ALICE, client: pds.client(ALICE) });
		const notes = a.collection(schema);
		const keys = ['p1', 'p2', 'p3'];
		await a.batch(
			keys.flatMap((key) => [
				{ type: 'create-space' as const, key },
				notes.putOp(key, 'self', note(key))
			])
		);
		await until(() => a.getSyncState().pendingCount === 0 && a.getSyncState().status === 'idle');
		pds.uploadLimit = 0;
		pds.reset();
		// Each edit adds an image; push passes follow on their own.
		for (const [i, key] of keys.entries()) {
			const image = await a.blobs.add(new Blob([new Uint8Array([i, 1, 2])], { type: 'image/png' }));
			await notes.put(key, 'self', { ...note(key), image });
		}
		await until(async () =>
			(await a.spaces()).every((space) => space.error?.code === 'rate-limited')
		);
		expect(Object.keys(pds.requests)).toEqual(['com.atproto.repo.uploadBlob']);
		// A full pass lists, and asks nothing about those spaces.
		pds.reset();
		await a.sync();
		expect(Object.keys(pds.requests)).toEqual(['com.atproto.space.listSpaces']);
	});
	it('a send refused for a missing image is not taken for this browser\u2019s write when the retry fails', async () => {
		const { pds, a, an } = await twoDevices();
		const image = await a.blobs.add(new Blob([new Uint8Array([9, 9, 9])], { type: 'image/png' }));
		await an.put('p', 'self', { ...note('v1'), image });
		await a.sync();
		pds.blobs.clear();
		await an.put('p', 'self', { ...note('v2'), image });
		// The record is refused (the image is gone), and uploading the image again fails with
		// no answer: the pass stops.
		pds.intercept = (method) =>
			method === 'com.atproto.repo.uploadBlob'
				? new Response(JSON.stringify({ error: 'BadGateway' }), { status: 502 })
				: undefined;
		await rejects(a.sync(), 'network');
		pds.intercept = undefined;
		await an.put('p', 'self', { ...note('v3'), image });
		// Another device writes exactly what was refused.
		await pds.put(uri('p'), ALICE, NOTE, 'self', { $type: NOTE, ...note('v2'), image });
		await a.sync();
		expect(await a.conflicts.list()).toMatchObject([
			{ rkey: 'self', local: { text: 'v3' }, remote: { text: 'v2' } }
		]);
	});
	it('a batch that meets a change made in the last moment is redone against the new state', async () => {
		const { pds, a, b, an, bn } = await twoDevices();
		await b.batch([bn.putOp('p', 'new', note('B new')), bn.putOp('p', 'other', note('B other'))]);
		// After B's check and before its batch arrives, A creates the same record.
		when(pds, 'com.atproto.space.applyWrites', () => elsewhere(pds, 'p', 'new', 'A new'));
		await b.sync();
		expect(pds.get(uri('p'), ALICE, NOTE, 'new')).toMatchObject({ text: 'A new' });
		expect(pds.get(uri('p'), ALICE, NOTE, 'other')).toMatchObject({ text: 'B other' });
		expect(await b.conflicts.list()).toMatchObject([
			{ rkey: 'new', local: { text: 'B new' }, remote: { text: 'A new' } }
		]);
		expect(b.getSyncState()).toMatchObject({ pendingCount: 0, errorSpaces: 0 });
	});
});

describe('state, events and housekeeping', () => {
	it('a listed space is loading until its records are here, with a count for progress', async () => {
		const pds = new MockPds();
		for (let i = 0; i < 6; i++) {
			const u = pds.createSpace(ALICE, SPACE_TYPE, `p${i}`);
			await pds.put(u, ALICE, NOTE, 'self', { $type: NOTE, title: 'x', text: `n${i}` });
		}
		const a = await open('a');
		await a.connect({ did: ALICE, client: pds.client(ALICE) });
		const seen: Array<[number, number]> = [];
		let snapshot: string[] = [];
		let release!: () => void;
		const held = new Promise<void>((resolve) => (release = resolve));
		pds.intercept = async (method) => {
			if (method === 'com.atproto.space.getRepo') await held;
			return undefined;
		};
		a.subscribe((event) => {
			if (event.type !== 'sync-changed') return;
			const state = a.getSyncState();
			seen.push([state.loadingSpaces, state.spaceCount]);
		});
		const pass = a.sync();
		await until(() => (pds.requests['com.atproto.space.getRepo'] ?? 0) > 0);
		await until(() => a.getSyncState().spaceCount === 6);
		snapshot = (await a.spaces()).map((s) => s.state);
		expect(snapshot).toEqual(Array(6).fill('loading'));
		expect(a.getSyncState()).toMatchObject({ spaceCount: 6, loadingSpaces: 6, pendingCount: 0 });
		release();
		await pass;
		expect((await a.spaces()).map((s) => s.state)).toEqual(Array(6).fill('synced'));
		expect(a.getSyncState()).toMatchObject({ spaceCount: 6, loadingSpaces: 0 });
		expect(seen).toContainEqual([6, 6]);
		expect(seen.at(-1)).toEqual([0, 6]);
	});
	it('the upload limit holds back only records with new blobs', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		const image = await a.blobs.add(new Blob([new Uint8Array(9)], { type: 'image/png' }));
		pds.uploadLimit = 0;
		await a.batch([
			{ type: 'create-space', key: 'a-image' },
			notes.putOp('a-image', 'self', { ...note('with image'), image }),
			notes.putOp('a-image', 'text', note('text in the same space')),
			{ type: 'create-space', key: 'b-text' },
			notes.putOp('b-text', 'self', note('text only'))
		]);
		await a.sync(); // does not reject: the dataset as a whole is fine
		expect(a.getSyncState()).toMatchObject({ status: 'idle', pendingCount: 1, errorSpaces: 1 });
		expect(a.getSyncState().error).toBeUndefined();
		expect(await a.getSpace('a-image')).toMatchObject({
			state: 'error',
			error: { code: 'rate-limited' }
		});
		expect(pds.get(uri('b-text'), ALICE, NOTE, 'self')).toMatchObject({ text: 'text only' });
		expect(pds.get(uri('a-image'), ALICE, NOTE, 'text')).toMatchObject({
			text: 'text in the same space'
		});
		expect(pds.get(uri('a-image'), ALICE, NOTE, 'self')).toBeUndefined();
		// Inside the wait no further upload is attempted.
		const uploads = pds.requests['com.atproto.repo.uploadBlob'];
		await notes.put('b-text', 'self', note('still syncing'));
		await a.sync();
		expect(pds.requests['com.atproto.repo.uploadBlob']).toBe(uploads);
		expect(pds.get(uri('b-text'), ALICE, NOTE, 'self')).toMatchObject({ text: 'still syncing' });
	});
	it('a space whose failure resolved itself leaves the error state', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		// 1. An image held back by the upload limit, then its record deleted here.
		const image = await a.blobs.add(new Blob([new Uint8Array(9)], { type: 'image/png' }));
		pds.uploadLimit = 0;
		await a.batch([
			{ type: 'create-space', key: 'img' },
			notes.putOp('img', 'self', { ...note('with image'), image })
		]);
		await a.sync();
		expect(await a.getSpace('img')).toMatchObject({ error: { code: 'rate-limited' } });
		await notes.delete('img', 'self');
		expect(a.getSyncState().pendingCount).toBe(0);
		await a.sync();
		expect(await a.getSpace('img')).toMatchObject({ state: 'synced' });
		// 2. A corrupt download, and the server back where this browser last saw it.
		await a.batch([{ type: 'create-space', key: 'p' }, notes.putOp('p', 'self', note('v0'))]);
		await a.sync();
		await pds.put(uri('p'), ALICE, NOTE, 'self', { $type: NOTE, title: 'v1', text: 'v1' });
		pds.intercept = (method) =>
			method === 'com.atproto.space.getRepo' ? new Response(new Uint8Array([1, 2, 3])) : undefined;
		await a.sync();
		expect(await a.getSpace('p')).toMatchObject({ error: { code: 'invalid-snapshot' } });
		pds.intercept = undefined;
		await pds.put(uri('p'), ALICE, NOTE, 'self', { $type: NOTE, title: 'v0', text: 'v0' });
		await a.sync();
		expect(await a.getSpace('p')).toMatchObject({ state: 'synced' });
		expect(a.getSyncState().errorSpaces).toBe(0);
	});
	it('a pass that lost its lease cannot record a space\u2019s outcome', async () => {
		const a = await open('a');
		await a.createSpace({ key: 'p' });
		const storage = await Storage.open({ did: ALICE, spaceType: SPACE_TYPE }, () => {});
		try {
			expect(await storage.lease('tab-a')).toBe(true);
			// Tab A stalls; tab B takes the lease over (it holds the dataset's Web Lock).
			expect(await storage.lease('tab-b', false, false, true)).toBe(true);
			await rejects(
				storage.spaceResult('tab-a', uri('p'), { code: 'network', message: 'x' }),
				'busy'
			);
			expect(await a.getSpace('p')).not.toHaveProperty('error');
			await storage.spaceResult('tab-b', uri('p'), { code: 'invalid-snapshot', message: 'x' });
			expect(await a.getSpace('p')).toMatchObject({ error: { code: 'invalid-snapshot' } });
		} finally {
			storage.close();
		}
	});
	it('reports hidden failed deletions until a retry succeeds', async () => {
		const pds = new MockPds(),
			a = await connected('a', pds);
		await a.createSpace({ key: 'p' });
		await a.sync();
		await a.deleteSpace('p');
		pds.intercept = (method) =>
			method.endsWith('.deleteSpace')
				? Response.json({ error: 'InvalidRequest' }, { status: 400 })
				: undefined;
		await a.sync();
		expect(await a.spaces()).toEqual([]);
		expect(a.getSyncState()).toMatchObject({
			pendingCount: 1,
			errorSpaces: 1,
			failedDeletions: [{ ...ref('p'), error: { code: 'invalid-record' } }]
		});
		pds.intercept = undefined;
		await a.sync();
		expect(a.getSyncState()).toMatchObject({
			pendingCount: 0,
			errorSpaces: 0,
			failedDeletions: []
		});
	});
	it.each([1, 2])('keeps all %i writes pending when one returned CID disagrees', async (count) => {
		const pds = new MockPds(),
			a = await connected('a', pds);
		const notes = a.collection(schema);
		await a.createSpace({ key: 'p' });
		await notes.put('p', 'first', note('old'));
		await a.sync();
		const old = await notes.get('p', 'first');
		await notes.put('p', 'first', note('new'));
		if (count === 2) await notes.put('p', 'second', note('second'));
		const result = (key: string) => ({ uri: `${uri('p')}/${ALICE}/${NOTE}/${key}`, cid: old!.cid });
		pds.intercept = (method) => {
			if (method.endsWith('.putRecord')) return Response.json(result('first'));
			if (method.endsWith('.applyWrites'))
				return Response.json({ results: [result('first'), result('second')] });
		};
		await a.sync();
		expect(await a.getSpace('p')).toMatchObject({
			pendingCount: count,
			error: { code: 'invalid-snapshot' }
		});
		pds.intercept = undefined;
		await a.sync();
		expect(a.getSyncState().pendingCount).toBe(0);
		const b = await connected('b', pds);
		expect(await b.collection(schema).get('p', 'first')).toMatchObject({ value: { text: 'new' } });
	});
	it.each(['close', 'disconnect'] as const)(
		'rejects explicit sync interrupted by %s',
		async (action) => {
			const pds = new MockPds(),
				a = await connected('a', pds);
			let stopping: Promise<void> | undefined;
			pds.intercept = (method) => {
				if (method.endsWith('.listSpaces')) stopping = a[action]();
				return undefined;
			};
			await rejects(a.sync(), action === 'close' ? 'closed' : 'disconnected');
			await stopping;
			expect(a.getSyncState().status).toBe(action === 'close' ? 'closed' : 'local-only');
		}
	);
	it('a refused space counts as an error, not as loading', async () => {
		const pds = new MockPds();
		for (const [key, policy] of [
			['private', { $type: 'com.atproto.memberspace.policy' }],
			['public', { $type: 'com.atproto.memberspace.policy', publicRead: true }]
		] as const) {
			const u = pds.createSpace(ALICE, SPACE_TYPE, key, policy);
			await pds.put(u, ALICE, NOTE, 'self', { $type: NOTE, title: key, text: key });
		}
		const a = await connected('a', pds);
		expect(a.getSyncState()).toMatchObject({ spaceCount: 2, loadingSpaces: 0, errorSpaces: 1 });
		expect((await a.spaces()).map((s) => [s.key, s.state])).toEqual([
			['private', 'synced'],
			['public', 'error']
		]);
	});
	it('an operation cannot be changed between putOp and batch', async () => {
		const a = await open('a');
		const notes = a.collection(schema);
		await a.createSpace({ key: 'p' });
		const op = notes.putOp('p', 'self', note('checked'));
		const loose = op as unknown as { value: { text: unknown }; rkey: string };
		expect(() => (loose.value.text = 12345)).toThrow(TypeError);
		expect(() => (loose.rkey = 'not/a/key')).toThrow(TypeError);
		await a.batch([op]);
		expect(await notes.get('p', 'self')).toMatchObject({ valid: true, value: { text: 'checked' } });
		// What a write returns is the caller's to change; storage is not affected.
		const saved = await notes.put('p', 'self', note('two'));
		(saved.value as { text: string }).text = 'changed afterwards';
		expect(await notes.get('p', 'self')).toMatchObject({ value: { text: 'two' } });
	});
	it('eraseSpaces gives up waiting for a tab that never lets go, and the deletion still happens', async () => {
		const a = await open('a');
		await a.createSpace({ key: 'p' });
		await a.close();
		// An old build's tab: holds the database and ignores requests to close it.
		const held = await new Promise<IDBDatabase>((resolve, reject) => {
			const request = indexedDB.open(
				`local-atproto:spaces:v1:${JSON.stringify([SPACE_TYPE, ALICE])}`
			);
			request.onsuccess = () => resolve(request.result);
			request.onerror = () => reject(request.error);
		});
		await rejects(eraseSpaces({ did: ALICE, spaceType: SPACE_TYPE, timeout: 50 }), 'busy');
		held.close();
		const again = await open('a');
		expect(await again.spaces()).toEqual([]);
	});
	it('subscribers hear that storage was closed under them', async () => {
		const a = await open('a');
		const events: string[] = [];
		a.subscribe((event) => events.push(event.type));
		a.storageEvent('storage-closed');
		expect(events).toContain('storage-closed');
		expect(a.getSyncState().status).toBe('closed');
	});
	it('eraseSpaces removes the dataset from this device, also under an open instance', async () => {
		const a = await open('a');
		await a.batch([
			{ type: 'create-space', key: 'p' },
			a.collection(schema).putOp('p', 'self', note('x'))
		]);
		const events: string[] = [];
		a.subscribe((event) => events.push(event.type));
		await eraseSpaces({ did: ALICE, spaceType: SPACE_TYPE });
		expect(events).toContain('storage-closed');
		expect(a.getSyncState().status).toBe('closed');
		const again = await open('a');
		expect(await again.spaces()).toEqual([]);
		expect(await again.collection(schema).list()).toEqual([]);
		// Another account's data is untouched by the call.
		const bob = await open('a', { did: BOB });
		await bob.createSpace({ key: 'b' });
		await eraseSpaces({ did: ALICE, spaceType: SPACE_TYPE });
		expect((await bob.spaces()).length).toBe(1);
	});
	it('batch takes record operations only from a collection', async () => {
		const a = await open('a');
		const notes = a.collection(schema);
		await a.createSpace({ key: 'p' });
		await rejects(
			a.batch([
				{ type: 'put', space: 'p', collection: NOTE, rkey: 'self', value: { anything: 1 } }
			]),
			'invalid-record'
		);
		await rejects(
			a.batch([{ type: 'delete', space: 'p', collection: NOTE, rkey: 'self' }]),
			'invalid-record'
		);
		expect(await notes.list()).toEqual([]);
		await a.batch([notes.putOp('p', 'self', note('ok'))]);
		expect((await notes.list()).length).toBe(1);
	});
	it('put and createSpace return what they committed, whatever subscribers do meanwhile', async () => {
		const a = await open('a');
		const notes = a.collection(schema);
		await a.createSpace({ key: 'p' });
		let once = true;
		a.subscribe((event) => {
			if (event.type === 'changed' && once) {
				once = false;
				void notes.put('p', 'self', note('from a subscriber'));
			}
		});
		const first = await notes.put('p', 'self', note('first'));
		expect(first).toMatchObject({ value: { text: 'first' } });
		a.subscribe((event) => {
			if (event.type === 'changed' && event.spaces.some((s) => s.key === 'q'))
				void a.deleteSpace('q');
		});
		expect(await a.createSpace({ key: 'q' })).toMatchObject({ key: 'q', state: 'local' });
	});
	it('a pull that brings what is pending here does not move the record’s revision', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		await a.batch([{ type: 'create-space', key: 'p' }, notes.putOp('p', 'self', note('v1'))]);
		await a.sync();
		const edited = await notes.put('p', 'self', note('v2'));
		// The write reached the server, but this browser never learned of it (a reload).
		await pds.put(uri('p'), ALICE, NOTE, 'self', { $type: NOTE, title: 'v2', text: 'v2' });
		await a.sync();
		expect(await notes.get('p', 'self')).toMatchObject({
			pending: false,
			revision: edited.revision
		});
		expect(await a.conflicts.list()).toEqual([]);
	});
	it('a clock set back does not stop the periodic pass', async () => {
		const pds = new MockPds();
		const a = await open('a', { syncInterval: 30 });
		await a.connect({ did: ALICE, client: pds.client(ALICE) });
		await a.sync();
		// lastFullAt is now an hour in the "future".
		vi.useFakeTimers({ toFake: ['Date'], now: Date.now() - 60 * 60 * 1000 });
		try {
			pds.reset();
			await until(() => (pds.requests['com.atproto.space.listSpaces'] ?? 0) > 0);
		} finally {
			vi.useRealTimers();
		}
	});
	it('a rate limit far in the future or measured on another clock waits at most a day', async () => {
		const pds = new MockPds();
		const a = await open('a');
		await a.connect({ did: ALICE, client: pds.client(ALICE) });
		const year = Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60;
		pds.intercept = () =>
			new Response(JSON.stringify({ error: 'RateLimitExceeded' }), {
				status: 429,
				headers: { 'content-type': 'application/json', 'ratelimit-reset': String(year) }
			});
		const failure = await a.sync().catch((error: SpacesError) => error);
		expect(failure).toMatchObject({ code: 'rate-limited' });
		expect((failure as SpacesError).retryAt! - Date.now()).toBeLessThanOrEqual(24 * 60 * 60 * 1000);
		// The server's own clock is the reference when it sends one: 90 s after its Date.
		const served = new Date(Date.now() - 6 * 60 * 60 * 1000);
		pds.intercept = () =>
			new Response(JSON.stringify({ error: 'RateLimitExceeded' }), {
				status: 429,
				headers: {
					'content-type': 'application/json',
					date: served.toUTCString(),
					'ratelimit-reset': String(Math.floor(served.getTime() / 1000) + 90)
				}
			});
		const second = (await a.sync().catch((error: SpacesError) => error)) as SpacesError;
		expect(second.retryAt! - Date.now()).toBeGreaterThan(80_000);
		expect(second.retryAt! - Date.now()).toBeLessThan(100_000);
	});
	it('a long pass keeps its lease without the heartbeat timer', async () => {
		const pds = new MockPds();
		for (let i = 0; i < 3; i++) {
			const u = pds.createSpace(ALICE, SPACE_TYPE, `p${i}`);
			await pds.put(u, ALICE, NOTE, 'self', { $type: NOTE, title: 'x', text: `n${i}` });
		}
		const a = await open('a');
		await a.connect({ did: ALICE, client: pds.client(ALICE) });
		const start = Date.now();
		let shift = 0;
		// Each download "takes" 20 s; a throttled background tab runs no interval meanwhile.
		pds.intercept = (method) => {
			if (method === 'com.atproto.space.getRepo') {
				shift += 5000;
				vi.setSystemTime(start + shift);
			}
			return undefined;
		};
		vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'], now: start });
		try {
			await a.sync();
		} finally {
			vi.useRealTimers();
		}
		expect(shift).toBeGreaterThanOrEqual(15_000);
		expect((await a.collection(schema).list()).length).toBe(3);
	});
});
