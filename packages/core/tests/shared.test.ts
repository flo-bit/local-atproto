import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { databaseName } from '../src/storage.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AUTHORIZE_SPACE_SYNC, GroupsError } from '@atmo-dev/groups/space';
import { eraseSpaces } from '../src/index.js';
import { MockPds } from '../src/testing.js';
import {
	ALICE,
	BOB,
	NOTE,
	SPACE_TYPE,
	closeAll,
	note,
	open,
	schema,
	uri,
	useDevice,
	until
} from './helpers.js';

// Mock the SDK boundary, not the cache/transport adapter. The PDS lane verifies real crypto.
const sdk = vi.hoisted(() => ({
	get: vi.fn(),
	list: vi.fn(),
	writers: vi.fn(),
	create: vi.fn(),
	reader: vi.fn()
}));
vi.mock('@atmo-dev/groups', () => ({
	createGroups: () => ({ person: () => ({ reader: sdk.reader }) })
}));
vi.mock('@atmo-dev/groups/space', async (importOriginal) => ({
	...(await importOriginal<typeof import('@atmo-dev/groups/space')>()),
	createSpaceRepo: () => ({ create: sdk.create })
}));
function gate() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
const policy = {
	value: { $type: 'com.atproto.space.policy', policy: { $type: 'com.atproto.memberspace.policy' } }
};
const space = uri('shared');
const options = { experimental: true, schema } as const;
const auth = (did = BOB) => ({ session: { did, handle: vi.fn() } });
const denial = (error = 'SpaceNotFound', nsid = AUTHORIZE_SPACE_SYNC as string) =>
	new GroupsError('refused', 'private detail', { nsid, error, source: 'host', status: 400 });
const device = async (target = space, did = BOB) => {
	const data = await open('browser', { did });
	const shared = await data.joinSpace(target, options);
	return { data, shared, sync: () => shared.sync(auth(did)) };
};
const record = (text: string, rkey = 'same') => ({
	value: { ...note(text), $type: NOTE },
	rkey,
	cid: `cid-${text}`
});
beforeEach(() => {
	vi.resetAllMocks();
	sdk.reader.mockReturnValue(sdk);
	sdk.writers.mockResolvedValue([]);
	sdk.get.mockResolvedValue(policy);
	sdk.list.mockResolvedValue({ records: [], cutOff: false });
	sdk.create.mockResolvedValue({});
});
afterEach(closeAll);

it('separates viewer, full URI, local owner data and author even with identical keys', async () => {
	const { data, shared, sync } = await device();
	await expect(
		data.joinSpace(`at:space/${ALICE}/com.example.wrong/shared`, options)
	).rejects.toMatchObject({ code: 'invalid-record' });
	await expect(shared.append(note('before join'))).rejects.toMatchObject({
		code: 'access-unconfirmed'
	});
	await expect(shared.sync(auth(ALICE))).rejects.toMatchObject({ code: 'unsafe-space' });
	expect(sdk.reader).not.toHaveBeenCalled();
	await data.createSpace({ key: 'shared' });
	await data.collection(schema).put('shared', 'self', note('private'));
	const own = await device(uri('shared', BOB));
	const alice = await device(space, ALICE);
	await own.sync();
	await alice.sync();
	await own.shared.append(note('same key other authority'));
	await alice.shared.append(note('other viewer'));
	sdk.writers.mockResolvedValue([{ did: ALICE }, { did: BOB }]);
	sdk.list.mockImplementation(async ({ repo }) => ({
		records: [{ ...record(repo), value: note('unauthenticated list') }]
	}));
	sdk.get.mockImplementation(async ({ repo, collection }) =>
		collection === NOTE ? record(repo) : policy
	);
	await sync();
	expect((await shared.view()).entries.map((e) => [e.author, e.value.text])).toEqual([
		[ALICE, ALICE],
		[BOB, BOB]
	]);
	expect(await data.writers(space)).toEqual([ALICE, BOB]);
	sdk.writers.mockResolvedValue([]);
	await sync();
	expect(await data.writers(space)).toEqual([ALICE, BOB]);
	await shared.append(note('offline'));
	sdk.get.mockRejectedValueOnce(denial('AccountNotAuthorized'));
	await expect(sync()).rejects.toMatchObject({ code: 'access-lost' });
	await expect(shared.view()).rejects.toMatchObject({ code: 'closed' });
	expect(await data.writers(space)).toEqual([]);
	expect((await own.shared.view()).entries[0]?.value.text).toBe('same key other authority');
	expect((await alice.shared.view()).entries[0]?.value.text).toBe('other viewer');
	expect(await data.collection(schema).list()).toMatchObject([{ value: note('private') }]);
	const fresh = await device();
	await fresh.sync();
	expect((await fresh.shared.view()).entries).toEqual([]);
	expect(sdk.create).not.toHaveBeenCalled();
});

it('offline reopen, failed auth, denied writes and ambiguous access retain drafts; no implicit replay after regrant', async () => {
	const first = await device();
	await first.sync();
	const rkey = await first.shared.append(note('offline'));
	await first.data.close();
	const { shared, sync } = await device();
	expect(sdk.reader).toHaveBeenCalledTimes(1);
	for (const error of [new TypeError('timeout'), new GroupsError('reauthorize', 'expired')]) {
		sdk.get.mockRejectedValueOnce(error);
		await expect(sync()).rejects.toMatchObject({
			code: error instanceof TypeError ? 'network' : 'auth-required'
		});
		expect((await shared.view()).entries).toMatchObject([{ pending: true, rkey }]);
	}
	sdk.get.mockRejectedValueOnce(denial());
	await expect(sync()).rejects.toMatchObject({ code: 'access-unconfirmed' });
	expect(await shared.view()).toEqual({ status: 'blocked', entries: [] });
	await expect(shared.append(note('blocked'))).rejects.toMatchObject({
		code: 'access-unconfirmed'
	});
	await expect(sync()).rejects.toMatchObject({ code: 'access-unconfirmed' });
	expect(sdk.create).not.toHaveBeenCalled();
	sdk.create.mockRejectedValueOnce(
		denial('AccountNotAuthorized', 'com.atproto.space.createRecord')
	);
	await expect(shared.sync({ ...auth(), resumePending: true })).rejects.toMatchObject({
		code: 'permission-required'
	});
	sdk.create.mockRejectedValueOnce(
		new GroupsError('refused', 'lost reply', { reason: 'already-exists' })
	);
	sdk.writers.mockResolvedValue([{ did: BOB }]);
	sdk.list.mockResolvedValue({ records: [record('offline', rkey)] });
	sdk.get.mockResolvedValueOnce(policy).mockResolvedValueOnce(record('offline', rkey));
	await shared.sync({ ...auth(), resumePending: true });
	expect((await shared.view()).entries).toMatchObject([{ author: BOB, pending: false, rkey }]);
	expect(sdk.create).toHaveBeenCalledWith(space, NOTE, record('offline').value, rkey);
});

it('never sends under an absent, public or foreign policy, even for the second queued create', async () => {
	const { shared, sync } = await device();
	await sync();
	await shared.append(note('one'));
	await shared.append(note('two'));
	for (const unsafe of [
		null,
		{ $type: 'other' },
		{ ...policy.value.policy, publicWrite: true },
		{ ...policy.value.policy, publicRead: true }
	]) {
		sdk.get.mockResolvedValueOnce({ value: { ...policy.value, policy: unsafe } });
		await expect(sync()).rejects.toMatchObject({ code: 'access-unconfirmed' });
	}
	expect(sdk.create).not.toHaveBeenCalled();
	sdk.get.mockResolvedValueOnce(policy).mockRejectedValueOnce(denial('SpaceDeleted'));
	await expect(shared.sync({ ...auth(), resumePending: true })).rejects.toMatchObject({
		code: 'access-lost'
	});
	expect(sdk.create).toHaveBeenCalledTimes(1);
	await expect(shared.view()).rejects.toMatchObject({ code: 'closed' });
});

it('rejects partial, changed or conflicting reads atomically; does not trust a writer to revoke access', async () => {
	const { shared, sync } = await device();
	await sync();
	sdk.writers.mockResolvedValue([{ did: ALICE }]);
	sdk.list.mockResolvedValueOnce({ cutOff: true, records: [] });
	await expect(sync()).rejects.toMatchObject({ code: 'invalid-snapshot' });
	sdk.list.mockResolvedValue({ records: [record('verified'), record('second', 'two')] });
	sdk.get
		.mockResolvedValueOnce(policy)
		.mockResolvedValueOnce(record('verified'))
		.mockResolvedValueOnce(record('changed', 'two'));
	await expect(sync()).rejects.toMatchObject({ code: 'invalid-snapshot' });
	expect((await shared.view()).entries).toEqual([]);
	sdk.list.mockResolvedValue({ records: [record('verified')] });
	sdk.get.mockResolvedValueOnce(policy).mockResolvedValueOnce(record('verified'));
	await sync();
	sdk.list.mockRejectedValueOnce(denial('SpaceDeleted', 'com.atproto.space.listRecords'));
	await expect(sync()).rejects.toMatchObject({ code: 'permission-required' });
	sdk.list.mockResolvedValue({ records: [record('changed')] });
	sdk.get.mockResolvedValueOnce(policy).mockResolvedValueOnce(record('changed'));
	await expect(sync()).rejects.toMatchObject({ code: 'conflict' });
	expect((await shared.view()).entries).toMatchObject([{ value: note('verified') }]);
});

it.each(['authorize', 'read', 'denial', 'first write'])(
	'fences a late %s after another tab purges and rejoins',
	async (phase) => {
		const { shared, sync } = await device();
		await sync();
		const other = await device();
		if (phase !== 'read') await shared.append(note('stale'));
		if (phase === 'first write') await shared.append(note('also stale'));
		const started = gate(),
			finish = gate();
		async function pause() {
			started.resolve();
			await finish.promise;
			if (phase === 'denial') throw denial('SpaceDeleted');
			return phase === 'read' ? [] : policy;
		}
		(phase === 'read'
			? sdk.writers
			: phase === 'first write'
				? sdk.create
				: sdk.get
		).mockImplementationOnce(pause);
		const late = sync();
		await started.promise;
		let invalidated = false;
		shared.subscribe(() => {
			invalidated = true;
		});
		await other.shared.forget();
		await until(() => invalidated);
		const fresh = await device();
		await fresh.sync();
		await fresh.shared.append(note('new'));
		finish.resolve();
		await expect(late).rejects.toMatchObject({ code: 'closed' });
		expect(sdk.create).toHaveBeenCalledTimes(phase === 'first write' ? 1 : 0);
		expect((await fresh.shared.view()).entries).toMatchObject([{ value: note('new') }]);
	}
);

it('rejects stale reads after quarantine and keeps concurrent local appends', async () => {
	const { shared, sync } = await device();
	const other = await device();
	await sync();
	for (const block of [false, true]) {
		const started = gate(),
			finish = gate();
		sdk.writers.mockImplementationOnce(async () => {
			started.resolve();
			await finish.promise;
			return [];
		});
		const late = sync();
		await started.promise;
		if (block) {
			sdk.get.mockRejectedValueOnce(denial());
			await expect(other.sync()).rejects.toMatchObject({ code: 'access-unconfirmed' });
		} else await other.shared.append(note('during read'));
		finish.resolve();
		if (block) {
			await expect(late).rejects.toMatchObject({ code: 'busy' });
			expect(await shared.view()).toEqual({ status: 'blocked', entries: [] });
		} else {
			await late;
			expect((await shared.view()).entries).toMatchObject([
				{ pending: true, value: note('during read') }
			]);
		}
	}
});

it('a confirmed local owner removal purges only the affected viewer, not a read-preserving downgrade', async () => {
	const owner = await open('browser');
	const pds = new MockPds();
	await owner.createSpace({ key: 'shared' });
	await owner.connect({ did: ALICE, client: pds.client(ALICE) });
	await owner.sync();
	const members = owner.members(space);
	await members.put([{ did: BOB, read: true, write: true }]);
	const member = await device();
	await member.sync();
	await member.shared.append(note('draft'));
	await members.put([{ did: BOB, read: true, write: false }]);
	expect((await member.shared.view()).entries).toHaveLength(1);
	pds.online = false;
	await expect(members.remove([BOB])).rejects.toMatchObject({ code: 'network' });
	expect((await member.shared.view()).entries).toHaveLength(1);
	pds.online = true;
	await members.remove([BOB]);
	await expect(member.shared.view()).rejects.toMatchObject({ code: 'closed' });
	expect(await owner.getSpace('shared')).toBeDefined();
	const ownerCopy = await owner.joinSpace(space, options);
	await owner.deleteSpace('shared');
	await owner.sync();
	await expect(ownerCopy.view()).rejects.toMatchObject({ code: 'closed' });
});

it('preserves v1 owner data and pending work on upgrade without joining it', async () => {
	useDevice('browser');
	const identity = { did: BOB, spaceType: SPACE_TYPE };
	const previous = await openDB(databaseName(identity), 1, {
		upgrade(db) {
			db.createObjectStore('meta', { keyPath: 'key' });
			db.createObjectStore('spaces', { keyPath: 'uri' });
			const records = db.createObjectStore('records', {
				keyPath: ['space', 'author', 'collection', 'rkey']
			});
			for (const name of ['collection', 'space', 'dirty']) records.createIndex(name, name);
			db.createObjectStore('blobs', { keyPath: 'cid' });
			db.createObjectStore('conflicts', { keyPath: 'id' }).createIndex('space', 'space');
		}
	});
	const owned = uri('shared', BOB);
	await previous.put('meta', { ...identity, key: 'owner', version: 1, sequence: 7 });
	await previous.put('spaces', {
		uri: owned,
		authority: BOB,
		key: 'shared',
		remote: true,
		create: false,
		remove: false,
		createdAt: 1,
		attempts: 0
	});
	await previous.put('records', {
		space: owned,
		author: BOB,
		collection: NOTE,
		rkey: 'self',
		revision: 7,
		dirty: 1,
		deleted: false,
		value: record('v1').value
	});
	previous.close();
	const { data, shared } = await device();
	expect(await data.collection(schema).get('shared', 'self')).toMatchObject({
		revision: 7,
		pending: true,
		value: note('v1')
	});
	expect(data.getSyncState().pendingCount).toBe(1);
	expect(await shared.view()).toEqual({ status: 'new', entries: [] });
});

it('disconnect and viewer changes fence late authorizations without losing drafts', async () => {
	const { data, shared, sync } = await device();
	await sync();
	await shared.append(note('draft'));
	for (const accountChange of [false, true]) {
		const started = gate(),
			finish = gate();
		sdk.get.mockImplementationOnce(async () => {
			started.resolve();
			await finish.promise;
			return policy;
		});
		const options = auth();
		const late = shared.sync(options);
		await started.promise;
		if (accountChange) options.session.did = ALICE;
		else await data.disconnect();
		finish.resolve();
		await expect(late).rejects.toMatchObject({ code: accountChange ? 'unsafe-space' : 'closed' });
	}
	expect(sdk.create).not.toHaveBeenCalled();
	expect((await shared.view()).entries).toMatchObject([{ pending: true }]);
});

it('dataset erasure closes every shared handle and clears the viewer cache', async () => {
	const one = await device(),
		two = await device();
	await one.sync();
	await one.shared.append(note('draft'));
	await eraseSpaces({ did: BOB, spaceType: SPACE_TYPE });
	for (const { shared } of [one, two])
		await expect(shared.view()).rejects.toMatchObject({ code: 'closed' });
	expect(await (await device()).shared.view()).toEqual({ status: 'new', entries: [] });
});
