import 'fake-indexeddb/auto';
import { afterEach, expect, it } from 'vitest';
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
const LIST = 'com.atproto.space.listSpaces';
const POLICY = 'com.atproto.space.getSpace';
const REPO = 'com.atproto.space.getRepo';
const LATEST = 'com.atproto.space.getLatestCommit';
function gate() {
	let release!: () => void;
	const wait = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { wait, release };
}
async function seed(pds: MockPds, key: string) {
	const space = pds.createSpace(ALICE, SPACE_TYPE, key);
	await pds.put(space, ALICE, NOTE, 'self', { $type: NOTE, ...note(key) });
}

it('streams page one and a late key while page two is stalled, then finishes once per space', async () => {
	const pds = new MockPds();
	for (let i = 0; i < 105; i++) await seed(pds, `p${String(i).padStart(3, '0')}`);
	const a = await open('a');
	const notes = a.collection(schema);
	const page = gate();
	const reads: string[] = [];
	pds.intercept = async (method, input) => {
		if (method === LIST && input.cursor) await page.wait;
		if (method === REPO) reads.push(String(input.space));
		return undefined;
	};
	a.prioritize(['p104', 'p104']);
	await a.connect({ did: ALICE, client: pds.client(ALICE) });
	const pass = a.sync();
	try {
		await until(
			async () =>
				pds.requests[LIST] === 2 &&
				!!(await notes.get('p104', 'self')) &&
				!!(await notes.get('p000', 'self'))
		);
		expect(a.getSyncState().status).toBe('syncing');
		expect(await a.getSpace('p103')).toBeUndefined();
		// An idle pool can wake for a second, still unlisted key.
		await until(async () => (await notes.list()).length === 101);
		a.prioritize(['p103']);
		await until(async () => !!(await notes.get('p103', 'self')));
	} finally {
		page.release();
	}
	await pass;
	expect(a.getSyncState()).toMatchObject({ status: 'idle', spaceCount: 105, loadingSpaces: 0 });
	expect((await notes.list()).length).toBe(105);
	expect(new Set(reads).size).toBe(105);
	expect(pds.requests).toEqual({ [LIST]: 2, [POLICY]: 105, [REPO]: 105, [LATEST]: 2 });
	pds.reset();
	await a.sync();
	expect(pds.requests).toEqual({ [LIST]: 2 });
});

it('reorders queued work at the next free slot without preempting, duplicating or starving others', async () => {
	const pds = new MockPds();
	for (const key of 'abcdefghijkl') await seed(pds, key);
	const a = await open('a');
	const gates = Array.from({ length: 6 }, gate);
	const order: string[] = [];
	pds.intercept = async (method, input) => {
		if (method === POLICY) await gates[order.push(String(input.space)) - 1]?.wait;
		return undefined;
	};
	await a.connect({ did: ALICE, client: pds.client(ALICE) });
	const pass = a.sync();
	try {
		await until(() => order.length >= 4);
		expect(order).toHaveLength(4);
		a.prioritize(['k']);
		a.prioritize(['a', 'l', 'j', 'k']);
		gates[0]!.release();
		await until(() => order.length >= 5);
		expect(order[4]).toBe(uri('l'));
		gates[1]!.release();
		await until(() => order.length >= 6);
		expect(order[5]).toBe(uri('j'));
		a.prioritize([]);
	} finally {
		for (const g of gates) g.release();
	}
	await pass;
	expect(order[6]).toBe(uri('e'));
	expect(new Set(order).size).toBe(12);
	expect(pds.requests).toEqual({ [LIST]: 1, [POLICY]: 12, [REPO]: 12 });
});

it('keeps confirmed progress and never reconciles omissions or pending deletes after a broken cursor', async () => {
	const pds = new MockPds({ listLimit: 2 });
	for (const key of ['x', 'y', 'z']) await seed(pds, key);
	const a = await connected('a', pds);
	const notes = a.collection(schema);
	const before = a.getSyncState().lastSyncedAt;
	await a.deleteSpace('x');
	await notes.put('y', 'self', note('dirty'));
	pds.deleteSpace(uri('z'));
	for (const key of ['a', 'b']) await seed(pds, key);
	pds.reset();
	pds.intercept = async (method, input) => {
		if (method === LIST && input.cursor) {
			await until(async () => !!(await notes.get('a', 'self')));
			return Response.json({ spaces: [], cursor: input.cursor });
		}
		return undefined;
	};
	await expect(a.sync()).rejects.toMatchObject({ code: 'invalid-snapshot' });
	expect(a.getSyncState()).toMatchObject({ status: 'error', lastSyncedAt: before });
	expect(await notes.get('a', 'self')).toMatchObject({ value: { text: 'a' } });
	expect(await notes.get('z', 'self')).toMatchObject({ value: { text: 'z' } });
	expect(await notes.get('y', 'self')).toMatchObject({ pending: true, value: { text: 'dirty' } });
	expect(pds.spaces.has(uri('x'))).toBe(true);
	expect(pds.requests[POLICY]).toBe(2);
	pds.intercept = undefined;
	await a.sync();
	expect(await a.getSpace('z')).toBeUndefined();
	expect(pds.spaces.has(uri('x'))).toBe(false);
	expect(pds.get(uri('y'), ALICE, NOTE, 'self')).toMatchObject({ text: 'dirty' });
});

it('reserves an eager key across page arrival, even when other workers drain the queue', async () => {
	const pds = new MockPds();
	for (const key of 'abcde') await seed(pds, key);
	const a = await open('a');
	const repo = gate();
	pds.intercept = async (method, input) => {
		if (method === REPO && input.space === uri('e')) await repo.wait;
		return undefined;
	};
	a.prioritize(['e']);
	await a.connect({ did: ALICE, client: pds.client(ALICE) });
	const pass = a.sync();
	try {
		await until(async () => (await a.collection(schema).list()).length === 4);
		expect(await a.getSpace('e')).toBeUndefined();
		expect(pds.requests[REPO]).toBe(5);
	} finally {
		repo.release();
	}
	await pass;
	expect(pds.requests).toEqual({ [LIST]: 1, [POLICY]: 5, [LATEST]: 1, [REPO]: 5 });
});

it('rejects a rate-limited direct read without marking the pass complete', async () => {
	const pds = new MockPds();
	await seed(pds, 'priority');
	const a = await open('a');
	a.prioritize(['priority']);
	pds.intercept = (method) =>
		method === LATEST
			? Response.json(
					{ error: 'RateLimitExceeded' },
					{ status: 429, headers: { 'retry-after': '90' } }
				)
			: undefined;
	await a.connect({ did: ALICE, client: pds.client(ALICE) });
	await expect(a.sync()).rejects.toMatchObject({ code: 'rate-limited' });
	expect(a.getSyncState().lastSyncedAt).toBeUndefined();
	expect(a.getSyncState().error?.code).toBe('rate-limited');
	expect(await a.getSpace('priority')).toBeUndefined();
	expect(pds.requests[REPO]).toBeUndefined();
});

it('never creates speculative spaces or reads through an unsafe policy and caps probes per pass', async () => {
	const pds = new MockPds();
	pds.createSpace(BOB, SPACE_TYPE, 'other');
	pds.createSpace(ALICE, SPACE_TYPE, 'unsafe', {
		$type: 'com.atproto.memberspace.policy',
		publicRead: true
	});
	const a = await open('a');
	expect(() => a.prioritize([uri('other', BOB)])).toThrow();
	a.prioritize(['unsafe', 'other', 'gone', 'missing', 'fifth']);
	await a.connect({ did: ALICE, client: pds.client(ALICE) });
	await a.sync();
	expect(await a.spaces()).toMatchObject([{ key: 'unsafe', error: { code: 'unsafe-space' } }]);
	expect(pds.requests).toEqual({ [LIST]: 1, [POLICY]: 5 });
});
