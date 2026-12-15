import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as v from '@atcute/lexicons/validations';
import type { Did, Nsid } from '@atcute/lexicons';
import { eraseSpaces, openSpaces, SpacesError, type Spaces } from '../src/index.js';
import { databaseName, type RecordRow } from '../src/storage.js';
import type { RepoSnapshot } from '../src/types.js';
import { listWriters, authorize } from '../src/shared-remote.js';
import {
	ALICE,
	BOB,
	NOTE,
	SPACE_TYPE,
	MockPds,
	note,
	schema,
	uri,
	useDevice,
	until
} from './helpers.js';

// Fake the verified repository boundary; the adapter itself runs on two disposable PDSes.
vi.mock('../src/shared-remote.js', async (original) => ({
	...(await original<typeof import('../src/shared-remote.js')>()),
	authorize: vi.fn()
}));
const OTHER = 'com.example.other' as Nsid;
const other = v.record(v.string(), v.object({ $type: v.literal(OTHER), text: v.string() }));
const space = uri('book');
const identity = { did: BOB, spaceType: SPACE_TYPE };
const opened: Spaces[] = [];
const remote = new Map<string, Record<string, unknown>>();
const key = (did: Did, collection: Nsid, rkey: string) => [did, collection, rkey].join('/');
let revision = 1;
function snapshot(did: Did) {
	const records = [...remote]
		.filter(([id]) => id.startsWith(did + '/'))
		.map(([id, record]) => ({
			collection: id.split('/')[1] as Nsid,
			rkey: id.split('/')[2]!,
			record,
			cid: JSON.stringify(record)
		}));
	return { records, revision: String(revision).padStart(6, '0'), digest: JSON.stringify(records) };
}
function change(did: Did, text?: string, collection = NOTE, rkey = 'same') {
	revision++;
	if (text === undefined) remote.delete(key(did, collection, rkey));
	else remote.set(key(did, collection, rkey), { $type: collection, ...note(text) });
}
const write = vi.fn(async (row: RecordRow) => {
	revision++;
	if (row.deleted) remote.delete(key(row.author, row.collection, row.rkey));
	else remote.set(key(row.author, row.collection, row.rkey), row.value);
	return snapshot(row.author);
});
const read = vi.fn(
	async (): Promise<Map<Did, RepoSnapshot>> =>
		new Map([ALICE, BOB].map((did) => [did, snapshot(did)]))
);
const authorityBlob = vi.fn(async () => new TextEncoder().encode('image'));
let pds: MockPds;
beforeEach(() => {
	useDevice();
	remote.clear();
	vi.clearAllMocks();
	pds = new MockPds();
	vi.mocked(authorize).mockResolvedValue({
		writable: true,
		authorityBlob,
		read,
		write,
		own: async () => snapshot(BOB)
	});
});
afterEach(async () => {
	await Promise.all(opened.splice(0).map((data) => data.close()));
});
async function device(did = BOB, authorityOnly = false) {
	const data = await openSpaces({
		did,
		spaceType: SPACE_TYPE,
		sharedCollections: [NOTE, OTHER],
		syncDelay: 3600000
	});
	opened.push(data);
	await data.joinSpace(space, { authorityOnly });
	return {
		data,
		notes: data.collection(schema),
		second: data.collection(other),
		async sync(resume = false) {
			await data.connect({ did, client: pds.client(did) });
			try {
				await data.sync(resume ? { resumePending: space } : {});
			} finally {
				await data.disconnect();
			}
			return (await data.getSpace(space))?.error?.code;
		}
	};
}
it('grants one read membership only after checking a private owner policy', async () => {
	const data = await openSpaces({ did: ALICE, spaceType: SPACE_TYPE });
	opened.push(data);
	await data.createSpace({ key: 'book' });
	await data.collection(schema).put(space, 'same', note('private'));
	await data.connect({ did: ALICE, client: pds.client(ALICE) });
	const members = data.members(space);
	await expect(members.shareReadOnly(BOB)).rejects.toMatchObject({ code: 'busy' });
	await data.sync();
	const original = pds.spaces.get(space)!;
	const policy = original.policy;
	for (const unsafe of [
		{ publicRead: true },
		{ publicWrite: true },
		{ publishMembers: true },
		{ $type: 'other' }
	]) {
		original.policy = { ...policy, ...unsafe };
		await expect(members.shareReadOnly(BOB)).rejects.toMatchObject({ code: 'unsafe-space' });
	}
	original.policy = policy;
	expect(await members.list()).toEqual([]);
	await members.shareReadOnly(BOB);
	expect(await members.list()).toEqual([{ did: BOB, read: true, write: false }]);
	expect(original.policy).toEqual({ $type: 'com.atproto.memberspace.policy' });
	expect((await data.getSpace(space))?.shared).toBeUndefined();
});
it('rejects late authority bytes across forget/rejoin and disconnect', async () => {
	const owner = await device(ALICE);
	const ref = await owner.data.blobs.add(new Blob(['image'], { type: 'image/png' }));
	const { data, sync } = await device(BOB, true);
	change(ALICE, 'owner');
	remote.get(key(ALICE, NOTE, 'same'))!.image = ref;
	const options = { space, author: ALICE };
	for (const disconnect of [false, true]) {
		await sync();
		await data.connect({ did: BOB, client: pds.client(BOB) });
		let release!: () => void;
		authorityBlob.mockImplementationOnce(async () => {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return new TextEncoder().encode('image');
		});
		const late = data.blobs.get(ref, options);
		await until(() => !!release);
		let stopping;
		if (disconnect) stopping = data.disconnect();
		else {
			await data.forgetSpace(space);
			await data.joinSpace(space, { authorityOnly: true });
		}
		release();
		await expect(late).rejects.toMatchObject({ code: 'disconnected' });
		await stopping;
		await sync();
		expect(await data.blobs.get(ref, { ...options, cachedOnly: true })).toBeUndefined();
	}
});
it('isolates verified authority bytes, including offline reopen, changed references and late denial', async () => {
	const owner = await device(ALICE);
	const ref = await owner.data.blobs.add(new Blob(['image'], { type: 'image/png' }));
	const { data, notes, sync } = await device(BOB, true);
	const options = { space, author: ALICE };
	change(ALICE, 'owner');
	remote.get(key(ALICE, NOTE, 'same'))!.image = ref;
	await sync();
	await expect(notes.put(space, 'same', note('edit'))).rejects.toMatchObject({
		code: 'permission-required'
	});
	await expect(data.blobs.get(ref, { space, author: BOB })).rejects.toMatchObject({
		code: 'access-unconfirmed'
	});
	await expect(data.blobs.get({ ...ref, size: 4 }, options)).rejects.toMatchObject({
		code: 'missing-blob'
	});
	await data.connect({ did: BOB, client: pds.client(BOB) });
	authorityBlob.mockResolvedValueOnce(new TextEncoder().encode('xxxxx'));
	await expect(data.blobs.get(ref, options)).rejects.toMatchObject({ code: 'invalid-snapshot' });
	expect(await (await data.blobs.get(ref, options))!.text()).toBe('image');
	expect(await data.blobs.get(ref, { cachedOnly: true })).toBeUndefined();
	await data.close();
	const reopened = await device(BOB, true);
	expect(await (await reopened.data.blobs.get(ref, options))!.text()).toBe('image');
	change(ALICE, 'without image');
	await reopened.sync();
	await expect(reopened.data.blobs.get(ref, options)).rejects.toMatchObject({
		code: 'missing-blob'
	});
	await reopened.data.forgetSpace(space);
	const next = await device(BOB, true);
	change(ALICE, 'image');
	remote.get(key(ALICE, NOTE, 'same'))!.image = ref;
	await next.sync();
	expect(await next.data.blobs.get(ref, { ...options, cachedOnly: true })).toBeUndefined();
	await next.data.connect({ did: BOB, client: pds.client(BOB) });
	vi.mocked(authorize).mockRejectedValueOnce(new SpacesError('access-unconfirmed', 'removed'));
	await expect(next.data.blobs.get(ref, options)).rejects.toMatchObject({
		code: 'access-unconfirmed'
	});
	expect((await next.data.getSpace(space))?.shared).toBe('blocked');
	expect(await next.notes.list()).toEqual([]);
	expect(next.data.getSyncState()).toMatchObject({
		errorSpaces: 1,
		personal: { spaceCount: 0, errorSpaces: 0 }
	});
});
it('uses one store for multiple collections, colliding authors and an unrelated owned space', async () => {
	const { data, notes, second, sync } = await device();
	await data.createSpace({ key: 'book' });
	await notes.put('book', 'same', note('personal'));
	expect(data.getSyncState()).toMatchObject({
		spaceCount: 2,
		loadingSpaces: 1,
		personal: {
			spaceCount: 1,
			loadingSpaces: 0,
			pendingCount: 2,
			pendingSpaces: 1,
			errorSpaces: 0,
			failedDeletions: []
		}
	});
	await expect(notes.put(space, 'same', note('early'))).rejects.toMatchObject({
		code: 'access-unconfirmed'
	});
	change(ALICE, 'owner');
	change(ALICE, 'label', OTHER);
	expect(await sync()).toBeUndefined();
	await data.batch([
		notes.putOp(space, 'same', note('mine')),
		second.putOp(space, 'same', { text: 'also mine' })
	]);
	expect(await sync()).toBeUndefined();
	expect(await data.writers(space)).toEqual([ALICE, BOB]);
	expect(await notes.list()).toHaveLength(3);
	expect(await second.list({ space })).toHaveLength(2);
	expect(await notes.get(space, 'same', { author: ALICE })).toMatchObject({ value: note('owner') });
	await notes.delete(space, 'same');
	change(ALICE, 'edited');
	await sync();
	expect(await notes.list({ space })).toMatchObject([{ author: ALICE, value: note('edited') }]);
	change(ALICE);
	await sync();
	expect(await notes.list({ space })).toEqual([]);
	expect(await notes.get('book', 'same')).toMatchObject({ value: note('personal') });
	expect(write.mock.calls.every(([row]) => row.author === BOB)).toBe(true);
});
it('installs 12 verified authors atomically and keeps all rows on a budget failure', async () => {
	const { data, notes, sync } = await device();
	const authors = [
		ALICE,
		BOB,
		...Array.from({ length: 10 }, (_, i) => `did:plc:writer${i}` as Did)
	];
	for (const did of authors) change(did, 'shared');
	const repos = new Map(authors.map((did) => [did, snapshot(did)]));
	read.mockResolvedValueOnce(repos);
	expect(await sync()).toBeUndefined();
	expect(await notes.list()).toHaveLength(12);
	expect(await data.writers(space)).toHaveLength(12);
	read.mockRejectedValueOnce(new SpacesError('resource-limit', 'Budget exhausted.'));
	expect(await sync()).toBe('resource-limit');
	expect(await notes.list()).toHaveLength(12);
});
it('retains an omitted projection without pending work, and retires only an explicitly withdrawn writer', async () => {
	const { data, notes, sync } = await device();
	const guest: Did = 'did:example:guest';
	change(ALICE, 'owner');
	change(guest, 'other');
	await data.createSpace({ key: 'book' });
	await notes.put('book', 'same', note('personal'));
	const directory = (other: RepoSnapshot) =>
		read.mockResolvedValueOnce(
			new Map<Did, RepoSnapshot>([
				[ALICE, snapshot(ALICE)],
				[BOB, snapshot(BOB)],
				[guest, other]
			])
		);
	directory(snapshot(guest));
	await sync();
	directory({ retain: true, unconfirmed: false, digest: '', records: [] });
	await sync();
	expect(await notes.list()).toHaveLength(3);
	expect((await data.getSpace(space))?.state).toBe('synced');
	directory({ withdrawn: true, digest: '', records: [] });
	await sync();
	expect((await notes.list()).map((r) => (r.value as { text: string }).text).sort()).toEqual([
		'owner',
		'personal'
	]);
	expect(await data.writers(space)).toEqual([ALICE, BOB]);
	expect(data.getSyncState().unconfirmedSpaces).toBe(0);
});
it('rejects a directory over 100 pages without returning a prefix', async () => {
	let i = 0;
	await expect(
		listWriters(async () => ({
			repos: [
				{
					$type: 'com.atproto.space.defs#repoRemoved',
					repo: `did:example:author${++i}`,
					spaceRev: '3mwcj3b6uak2f'
				}
			],
			cursor: String(i)
		}))
	).rejects.toMatchObject({ code: 'resource-limit' });
	expect(i).toBe(100);
});
it('rejects missing and regressed repositories atomically, retaining offline work', async () => {
	const { notes, sync } = await device();
	change(ALICE, 'verified');
	await sync();
	await notes.put(space, 'same', note('mine'));
	change(ALICE);
	read.mockResolvedValueOnce(new Map([[BOB, snapshot(BOB)]]));
	expect(await sync()).toBe('invalid-snapshot');
	read.mockResolvedValueOnce(
		new Map([
			[ALICE, snapshot(ALICE)],
			[BOB, { ...snapshot(BOB), revision: '0' }]
		])
	);
	expect(await sync()).toBe('invalid-snapshot');
	expect(await notes.list()).toHaveLength(2);
	expect(write).not.toHaveBeenCalled();
	expect(await sync()).toBeUndefined();
	expect(await notes.list()).toHaveLength(1);
});
it('does not send without a verified member grant, even when regranted during a pass', async () => {
	const { data, notes, sync } = await device();
	await sync();
	await notes.put(space, 'same', note('local'));
	vi.mocked(authorize).mockResolvedValueOnce({
		writable: false,
		authorityBlob,
		read,
		write,
		own: async () => snapshot(BOB)
	});
	expect(await sync()).toBe('permission-required');
	expect((await data.getSpace(space))?.writable).toBe(false);
	await expect(notes.put(space, 'another', note('new'))).rejects.toMatchObject({
		code: 'permission-required'
	});
	expect(await sync()).toBe('permission-required');
	expect(write).not.toHaveBeenCalled();
	expect(await sync(true)).toBeUndefined();
	expect(write).toHaveBeenCalledOnce();
});
it('keeps local edits and deletes as conflict copies on a changed server base', async () => {
	const { data, notes, sync } = await device();
	change(BOB, 'original');
	await sync();
	await notes.put(space, 'same', note('draft'));
	change(BOB, 'other device');
	await sync();
	await notes.delete(space, 'same');
	change(BOB, 'newer');
	await sync();
	expect(await notes.get(space, 'same')).toMatchObject({ value: note('newer') });
	expect(await data.conflicts.list({ space })).toMatchObject([
		{ kind: 'update', local: note('draft') },
		{ kind: 'delete', local: null }
	]);
	expect(write).not.toHaveBeenCalled();
});
it('offline reopen, account isolation, transient failure, denial across tabs and explicit recovery', async () => {
	const first = await device();
	change(ALICE, 'private');
	await first.sync();
	await first.notes.put(space, 'same', note('pending'));
	await first.data.close();
	const { data, notes, sync } = await device(),
		tab = await device();
	expect(await notes.list()).toHaveLength(2);
	const other = await device('did:plc:third');
	expect(await other.notes.list()).toEqual([]);
	await expect(data.connect({ did: ALICE, client: pds.client(ALICE) })).rejects.toMatchObject({
		code: 'unsafe-space'
	});
	vi.mocked(authorize).mockRejectedValueOnce(new SpacesError('network', 'offline'));
	expect(await sync()).toBe('network');
	expect(await notes.list()).toHaveLength(2);
	vi.mocked(authorize).mockRejectedValueOnce(new SpacesError('access-unconfirmed', 'unknown'));
	expect(await sync()).toBe('access-unconfirmed');
	expect(await tab.notes.list()).toEqual([]);
	expect(await tab.data.writers(space)).toEqual([]);
	await expect(tab.notes.delete(space, 'same')).rejects.toMatchObject({
		code: 'access-unconfirmed'
	});
	change(ALICE, 'changed');
	expect(await sync()).toBe('permission-required');
	expect(await tab.notes.get(space, 'same', { author: ALICE })).toMatchObject({
		value: note('changed')
	});
	expect(write).not.toHaveBeenCalled();
	expect(await sync(true)).toBeUndefined();
	expect(write).toHaveBeenCalledOnce();
});
it('continues reading through a write downgrade without retrying pending work after regrant', async () => {
	const { notes, sync } = await device();
	await sync();
	await notes.put(space, 'same', note('draft'));
	write.mockRejectedValueOnce(new SpacesError('permission-required', 'read only'));
	expect(await sync()).toBe('permission-required');
	change(ALICE, 'new');
	expect(await sync()).toBe('permission-required');
	expect(await notes.list()).toHaveLength(2);
	expect(write).toHaveBeenCalledOnce();
	await sync(true);
	expect(write).toHaveBeenCalledTimes(2);
});
it('fences stale operations, invalidates a delayed pull after erase, and reopens cleanly', async () => {
	const { data, notes, sync } = await device();
	await sync();
	await notes.put(space, 'same', note('stale'));
	const tab = await device();
	const staleOp = tab.notes.putOp(space, 'same', note('obsolete'));
	let release!: () => void;
	read.mockImplementationOnce(async () => {
		await new Promise<void>((r) => {
			release = r;
		});
		return new Map([
			[ALICE, snapshot(ALICE)],
			[BOB, snapshot(BOB)]
		]);
	});
	const late = sync();
	await until(() => !!release);
	await tab.data.forgetSpace(space);
	await tab.data.joinSpace(space);
	release();
	await expect(late).rejects.toMatchObject({ code: 'closed' });
	expect(write).not.toHaveBeenCalled();
	await tab.sync();
	await expect(tab.data.batch([staleOp])).rejects.toMatchObject({ code: 'closed' });
	expect(await tab.notes.list()).toEqual([]);
	await expect(data.forgetSpace(space)).rejects.toMatchObject({ code: 'closed' });
	await expect(notes.put(space, 'same', note('old'))).rejects.toMatchObject({ code: 'closed' });
	await eraseSpaces(identity);
	expect(tab.data.getSyncState().status).toBe('closed');
	expect((await (await device()).data.getSpace(space))?.shared).toBe('new');
});
it('applies acknowledged same-origin membership changes even between viewer passes', async () => {
	const bob = await device();
	await bob.sync();
	await bob.notes.put(space, 'same', note('pending'));
	const alice = await openSpaces({ did: ALICE, spaceType: SPACE_TYPE });
	opened.push(alice);
	pds.createSpace(ALICE, SPACE_TYPE, 'book');
	await alice.connect({ did: ALICE, client: pds.client(ALICE) });
	const members = alice.members(space);
	await members.put([{ did: BOB, read: true, write: false }]);
	await members.put([{ did: BOB, read: true, write: true }]);
	expect(await bob.sync()).toBe('permission-required');
	expect(await bob.notes.list()).toHaveLength(1);
	expect(write).not.toHaveBeenCalled();
	await members.remove([BOB]);
	expect(await bob.notes.list()).toEqual([]);
	expect(await bob.data.getSpace(space)).toBeUndefined();
	expect(await bob.data.drafts.list()).toMatchObject([{ author: BOB, value: note('pending') }]);
	expect(await alice.drafts.list()).toEqual([]);
});
it('purges confirmed denial and requires a fresh join', async () => {
	const { data, notes, sync } = await device();
	change(ALICE, 'private');
	await sync();
	await notes.put(space, 'same', note('draft'));
	vi.mocked(authorize).mockRejectedValueOnce(new SpacesError('access-lost', 'removed'));
	expect(await sync()).toBe('access-lost');
	expect(await notes.list()).toEqual([]);
	expect(data.getSyncState().pendingCount).toBe(0);
	await sync();
	expect(await notes.list()).toEqual([]);
	await data.joinSpace(space);
	await sync();
	expect(await notes.list()).toHaveLength(1);
});
it('recovers unsent own edits only, outside queries, replay and other viewers', async () => {
	const { data, notes, sync } = await device();
	const tab = await device();
	change(ALICE, 'private');
	change(BOB, 'original');
	change(BOB, 'gone', NOTE, 'deleted');
	await sync();
	await notes.put(space, 'same', note('draft'));
	await notes.delete(space, 'deleted');
	await notes.put(space, 'new', note('mine'));
	vi.mocked(authorize).mockRejectedValueOnce(new SpacesError('access-lost', 'removed'));
	await sync();
	const drafts = await tab.data.drafts.list();
	expect(drafts.map((d) => d.value.text).sort()).toEqual(['draft', 'mine']);
	expect(JSON.stringify(drafts)).not.toContain('private');
	expect(JSON.stringify(drafts)).not.toContain('original');
	await data.joinSpace(space);
	await sync(true);
	expect(write).not.toHaveBeenCalled();
	await data.drafts.discard(drafts[0]!.id);
	expect(await tab.data.drafts.list()).toHaveLength(1);
	await data.forgetSpace(space);
	expect(await tab.data.drafts.list()).toEqual([]);
});
it('recovers only the local half of an edit conflict, not a remote deletion or base', async () => {
	const { notes, data, sync } = await device();
	change(BOB, 'original');
	await sync();
	await notes.put(space, 'same', note('authored'));
	change(BOB, 'other device');
	await sync();
	expect(await data.conflicts.list()).toHaveLength(1);
	vi.mocked(authorize).mockRejectedValueOnce(new SpacesError('access-lost', 'removed'));
	await sync();
	const drafts = await data.drafts.list();
	expect(drafts).toMatchObject([{ value: note('authored') }]);
	expect(JSON.stringify(drafts)).not.toContain('other device');
});
it('reconciles an unacknowledged send before retrying and does not strand another draft', async () => {
	const { data, notes, sync } = await device();
	await sync();
	await notes.put(space, 'first', note('one'));
	await notes.put(space, 'second', note('two'));
	write.mockRejectedValueOnce(new SpacesError('network', 'offline'));
	expect(await sync()).toBe('network');
	expect(write).toHaveBeenCalledTimes(1);
	read.mockResolvedValueOnce(
		new Map<Did, RepoSnapshot>([
			[ALICE, snapshot(ALICE)],
			[BOB, { ...snapshot(BOB), changes: new Map() }]
		])
	);
	expect(await sync()).toBeUndefined();
	expect(write).toHaveBeenCalledTimes(3);
	expect(data.getSyncState().pendingCount).toBe(0);
	await notes.put(space, 'first', note('mine'));
	write.mockRejectedValueOnce(new SpacesError('network', 'offline'));
	expect(await sync()).toBe('network');
	change(BOB, 'concurrent', NOTE, 'first');
	expect(await sync()).toBeUndefined();
	expect(write).toHaveBeenCalledTimes(4);
	expect(await data.conflicts.list()).toMatchObject([
		{ local: note('mine'), remote: note('concurrent') }
	]);
});
it('recovers only uncertain writes after loss and does not replay them', async () => {
	const { data, notes, sync } = await device();
	await sync();
	await notes.put(space, 'sent', note('sent'));
	await sync();
	await notes.put(space, 'lost', note('lost'));
	write.mockRejectedValueOnce(new SpacesError('network', 'lost reply'));
	await sync();
	vi.mocked(authorize).mockRejectedValueOnce(new SpacesError('access-lost', 'removed'));
	await sync();
	expect(await data.drafts.list()).toMatchObject([{ possiblySent: true, value: note('lost') }]);
	await data.joinSpace(space);
	await sync(true);
	expect(write).toHaveBeenCalledTimes(2);
	expect(await notes.get(space, 'lost')).toBeUndefined();
});
it('refetches additions, detaches dropped drafts and fences forget without a selection', async () => {
	const { data, second, sync } = await device();
	change(ALICE, 'other', OTHER);
	await sync();
	await second.put(space, 'new', { text: 'draft' });
	const reopen = async () => {
		const copy = await openSpaces({ ...identity, sharedCollections: [NOTE] });
		opened.push(copy);
		return copy;
	};
	const stale = await reopen(),
		narrow = await reopen();
	await narrow.joinSpace(space);
	expect(await narrow.drafts.list()).toMatchObject([{ value: { text: 'draft' } }]);
	expect((await data.joinSpace(space)).state).toBe('loading');
	await sync();
	expect(await second.list()).toHaveLength(1);
	await expect(stale.forgetSpace(space)).rejects.toMatchObject({ code: 'closed' });
	const fresh = await reopen();
	await fresh.forgetSpace(space);
	expect(await data.getSpace(space)).toBeUndefined();
});
it.each([1, 3])('upgrades v%i without replacing personal edits or conflicts', async (version) => {
	const previous = await openDB(databaseName(identity), version, {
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
	const owned = uri('book', BOB);
	await previous.put('meta', { ...identity, key: 'owner', version: 1, sequence: 7 });
	await previous.put('spaces', {
		uri: owned,
		authority: BOB,
		key: 'book',
		remote: true,
		create: false,
		remove: false,
		createdAt: 1,
		attempts: 0
	});
	const row = {
		space: owned,
		author: BOB,
		collection: NOTE,
		rkey: 'self',
		revision: 7,
		dirty: 1,
		deleted: false,
		value: { $type: NOTE, ...note('personal') }
	};
	await previous.put('records', row);
	await previous.put('conflicts', {
		id: 'saved',
		space: owned,
		author: BOB,
		collection: NOTE,
		local: note('conflict'),
		at: 1
	});
	previous.close();
	const { data, notes } = await device();
	expect(await notes.get('book', 'self')).toMatchObject({
		revision: 7,
		pending: true,
		value: note('personal')
	});
	expect(await data.conflicts.list({ space: owned })).toMatchObject([{ local: note('conflict') }]);
});
it('follows short writer pages and rejects loops, malformed responses and unknown variants', async () => {
	const page = {
		repos: [{ $type: 'com.atproto.space.defs#repoRemoved', repo: BOB, spaceRev: '3mwcj3b6uak2f' }],
		cursor: 'next'
	};
	const ask = vi.fn().mockResolvedValueOnce(page).mockResolvedValueOnce({ repos: [] });
	expect(await listWriters(ask)).toEqual(new Map([[BOB, null]]));
	expect(ask).toHaveBeenLastCalledWith('next');
	for (const malformed of [
		page,
		{},
		{ repos: [], cursor: 'x' },
		{ repos: [{ ...page.repos[0], $type: 'unknown' }] }
	])
		await expect(listWriters(async () => malformed)).rejects.toMatchObject({
			code: 'invalid-snapshot'
		});
});
