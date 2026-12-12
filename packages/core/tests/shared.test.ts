import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { databaseName } from '../src/storage.js';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AUTHORIZE_SPACE_SYNC, GET_RECORD, GroupsError } from '@atmo-dev/groups/space';
import { eraseSpaces, SpacesError } from '../src/index.js';
import { openSharedSpace, forgetSharedSpace } from '../src/shared-entry.js';
import { MockPds } from '../src/testing.js';
import { createSharedFixture } from '../src/shared-testing.js';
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

it('quarantines an unverifiable policy, not a transport failure, login or writer verification error', async () => {
	const { shared, sync } = await device();
	await sync();
	const invalid = (status?: number) =>
		new GroupsError('unavailable', 'invalid answer', {
			source: 'host',
			nsid: GET_RECORD,
			error: 'InvalidResponse',
			...(status === undefined ? {} : { status })
		});
	sdk.writers.mockResolvedValue([{ did: ALICE }]);
	sdk.list.mockResolvedValue({ records: [record('other')] });
	sdk.get.mockResolvedValueOnce(policy).mockRejectedValueOnce(invalid());
	await expect(sync()).rejects.toMatchObject({ code: 'network' });
	const rkey = await shared.append(note('mine'));
	for (const error of [
		invalid(503),
		new GroupsError('unavailable', 'offline', { nsid: GET_RECORD }),
		new GroupsError('reauthorize', 'login', { nsid: GET_RECORD, status: 401 })
	]) {
		sdk.get.mockRejectedValueOnce(error);
		await expect(sync()).rejects.toMatchObject({
			code: error.kind === 'reauthorize' ? 'auth-required' : 'network'
		});
		expect(await shared.view()).toMatchObject({
			status: 'active',
			entries: [{ pending: true, rkey }]
		});
	}
	sdk.get.mockRejectedValueOnce(invalid());
	await expect(sync()).rejects.toMatchObject({ code: 'access-unconfirmed' });
	expect(await shared.view()).toEqual({ status: 'blocked', entries: [] });
	await expect(sync()).rejects.toMatchObject({ code: 'access-unconfirmed' });
	expect(sdk.create).not.toHaveBeenCalled();
	sdk.writers.mockResolvedValue([]);
	await shared.sync({ ...auth(), resumePending: true });
	expect(sdk.create).toHaveBeenCalledWith(space, NOTE, record('mine').value, rkey);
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
	sdk.list.mockRejectedValueOnce(new GroupsError('too-large', 'answer limit', { status: 200 }));
	await expect(sync()).rejects.toMatchObject({ code: 'invalid-snapshot' });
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

it.each(['authorize', 'read', 'denial', 'first write', 'wrapped network'])(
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
			if (phase === 'wrapped network') throw new TypeError('Transport failed');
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

it.each(['success', 'SpaceNotFound', 'SpaceDeleted'])(
	'delayed refresh of a blocked draft after another tab resumes: %s',
	async (outcome) => {
		const a = await device(),
			b = await device();
		await a.sync();
		const rkey = await a.shared.append(note('draft'));
		sdk.get.mockRejectedValueOnce(denial());
		await expect(a.sync()).rejects.toMatchObject({ code: 'access-unconfirmed' });
		const invalidate = vi.fn();
		const off = a.shared.subscribe(invalidate);
		await expect(a.sync()).rejects.toMatchObject({ code: 'access-unconfirmed' });
		expect(invalidate).not.toHaveBeenCalled();
		off();
		const started = gate(),
			finish = gate();
		sdk.get.mockImplementationOnce(async () => {
			started.resolve();
			await finish.promise;
			if (outcome !== 'success') throw denial(outcome);
			return policy;
		});
		const late = b.sync();
		await started.promise;
		const sent = record('draft', rkey);
		sdk.writers.mockResolvedValue([{ did: BOB }]);
		sdk.list.mockResolvedValue({ records: [sent] });
		sdk.get.mockResolvedValueOnce(policy).mockResolvedValueOnce(sent);
		await a.shared.sync({ ...auth(), resumePending: true });
		const next = await a.shared.append(note('new'));
		finish.resolve();
		if (outcome === 'success') {
			await expect(late).rejects.toMatchObject({ code: 'busy' });
			expect(await a.shared.view()).toMatchObject({
				status: 'active',
				entries: [
					{ pending: false, rkey },
					{ pending: true, rkey: next }
				]
			});
		} else if (outcome === 'SpaceNotFound') {
			await expect(late).rejects.toMatchObject({ code: 'access-unconfirmed' });
			expect(await a.shared.view()).toEqual({ status: 'blocked', entries: [] });
		} else {
			await expect(late).rejects.toMatchObject({ code: 'access-lost' });
			await expect(a.shared.view()).rejects.toMatchObject({ code: 'closed' });
		}
		expect(sdk.create).toHaveBeenCalledTimes(1);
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

it('automatic erasure follows the final grant per acknowledged chunk and never targets the authority', async () => {
	const owner = await open('browser');
	const pds = new MockPds();
	await owner.createSpace({ key: 'shared' });
	await owner.connect({ did: ALICE, client: pds.client(ALICE) });
	await owner.sync();
	const members = owner.members(space);
	const grant = { did: BOB, read: true, write: false };
	const revoke = { ...grant, read: false };
	await members.put([grant]);
	const alice = await owner.joinSpace(space, options);
	const bob = await device();
	await alice.sync(auth(ALICE));
	await bob.sync();
	const mine = await alice.append(note('owner draft'));
	const theirs = await bob.shared.append(note('reader draft'));
	await members.put([{ ...revoke, did: ALICE }, revoke, grant]);
	await members.remove([ALICE]);
	expect(await members.list()).toEqual([grant]);
	expect((await alice.view()).entries).toMatchObject([{ pending: true, rkey: mine }]);
	expect((await bob.shared.view()).entries).toMatchObject([{ pending: true, rkey: theirs }]);
	// A later chunk regrant cannot undo a real revocation in the first commit.
	await members.put([...Array(99).fill(grant), revoke, grant]);
	await expect(bob.shared.view()).rejects.toMatchObject({ code: 'closed' });
	await forgetSharedSpace({ did: ALICE, spaceType: SPACE_TYPE, uri: space });
	await expect(alice.view()).rejects.toMatchObject({ code: 'closed' });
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

it('simulates only a fresh synthetic space, without the network or a real viewer', async () => {
	useDevice();
	const authority = 'did:web:alice.invalid',
		viewer = 'did:web:bob.invalid';
	const spaceType = SPACE_TYPE;
	expect(() => createSharedFixture({ authority: ALICE, spaceType })).toThrow(TypeError);
	const fixture = createSharedFixture({ authority, spaceType });
	for (const did of [BOB, 'did:web:bob.example', 'did:web:real.example:path.invalid'])
		await expect(fixture.sync(did)).rejects.toThrow(TypeError);
	expect(await indexedDB.databases()).toEqual([]);
	const open = (did: string, uri = fixture.uri) =>
		openSharedSpace({ ...options, did, spaceType, uri });
	const alice = await open(authority),
		bob = await open(viewer),
		other = await open(viewer, space);
	try {
		await fixture.sync(authority);
		await alice.append(note('simulated'));
		await fixture.sync(authority);
		await fixture.sync(viewer);
		expect((await bob.view()).entries).toMatchObject([
			{ author: authority, pending: false, value: note('simulated') }
		]);
		expect((await other.view()).status).toBe('new');
		expect(sdk.reader).not.toHaveBeenCalled();
	} finally {
		alice.close();
		bob.close();
		other.close();
	}
});

it('standalone and root handles share generations, errors, bounded values and erasure', async () => {
	const root = await device();
	const target = { did: BOB, spaceType: SPACE_TYPE, uri: space };
	const handle = await openSharedSpace({ ...target, ...options });
	try {
		await root.sync();
		await handle.append(note('from standalone'));
		expect((await root.shared.view()).entries[0]?.value.text).toBe('from standalone');
		await expect(
			handle.append({ title: 'oversize', text: '🍵'.repeat(4096) })
		).rejects.toMatchObject({ code: 'invalid-record' });
		const image = await root.data.blobs.add(new Blob(['test'], { type: 'image/png' }));
		await expect(handle.append({ ...note('blob'), image })).rejects.toMatchObject({
			code: 'invalid-record'
		});
		let invalidated = false;
		handle.subscribe(() => {
			invalidated = true;
		});
		await forgetSharedSpace(target);
		await until(() => invalidated);
		await expect(handle.view()).rejects.toBeInstanceOf(SpacesError);
		await expect(root.shared.view()).rejects.toMatchObject({ code: 'closed' });
		await forgetSharedSpace(target);
		const fresh = await openSharedSpace({ ...target, ...options });
		try {
			expect(await fresh.view()).toEqual({ status: 'new', entries: [] });
			await eraseSpaces(target);
			await expect(fresh.view()).rejects.toMatchObject({ code: 'closed' });
		} finally {
			fresh.close();
		}
	} finally {
		handle.close();
	}
});

it('forget never creates, upgrades, or clears a mismatched dataset, even without enumeration', async () => {
	useDevice();
	const target = { did: BOB, spaceType: SPACE_TYPE, uri: space };
	const list = indexedDB.databases.bind(indexedDB);
	Object.defineProperty(indexedDB, 'databases', { value: undefined });
	await forgetSharedSpace(target);
	await expect(forgetSharedSpace({ ...target, uri: 'shared' })).rejects.toMatchObject({
		code: 'invalid-record'
	});
	await expect(
		forgetSharedSpace({ ...target, spaceType: 'com.example.other' })
	).rejects.toMatchObject({ code: 'invalid-record' });
	await expect(forgetSharedSpace({ ...target, did: 'invalid' })).rejects.toMatchObject({
		code: 'invalid-record'
	});
	expect(await list()).toEqual([]);
	const name = databaseName(target);
	const old = await openDB(name, 1);
	old.close();
	await forgetSharedSpace(target);
	expect(await list()).toEqual([{ name, version: 1 }]);
	const db = await openDB(name, 2, {
		upgrade(db) {
			db.createObjectStore('meta');
			db.createObjectStore('shared');
		}
	});
	try {
		await db.put('meta', { did: ALICE, spaceType: SPACE_TYPE, version: 1 }, 'owner');
		await db.put('shared', 'keep', space);
		await expect(forgetSharedSpace(target)).rejects.toMatchObject({ code: 'unsafe-space' });
		expect(await db.get('shared', space)).toBe('keep');
	} finally {
		db.close();
	}
});

it('standalone forget is scoped to one viewer, type and full URI, without touching owner records', async () => {
	const one = await device(),
		otherViewer = await device(space, ALICE),
		otherAuthority = await device(uri('shared', BOB));
	for (const handle of [one, otherViewer, otherAuthority]) await handle.sync();
	await one.data.createSpace({ key: 'shared' });
	await one.data.collection(schema).put('shared', 'self', note('owned'));
	await forgetSharedSpace({ did: BOB, spaceType: SPACE_TYPE, uri: space });
	await expect(one.shared.view()).rejects.toMatchObject({ code: 'closed' });
	expect((await otherViewer.shared.view()).status).toBe('active');
	expect((await otherAuthority.shared.view()).status).toBe('active');
	expect(await one.data.collection(schema).list()).toMatchObject([{ value: note('owned') }]);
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
