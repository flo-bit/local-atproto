import 'fake-indexeddb/auto';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { openPersonalData, type PersonalData, type PersonalConnection } from '../src/index.js';
import { ComExampleNote } from './fixtures/generated/index.js';
import { databaseName } from './helpers.js';
import { ALICE, BOB, SPACE_TYPE, PersonalServer, blobRef, gate, note } from './personal-helpers.js';

const instances: PersonalData[] = [];
async function open(name = databaseName('personal'), broadcast = false) {
	const data = await openPersonalData({
		namespace: 'example.notes',
		spaceType: SPACE_TYPE,
		databaseName: name,
		syncIntervalMs: 0,
		broadcast
	});
	instances.push(data);
	return data;
}
const collection = (data: PersonalData) => data.collection(ComExampleNote.mainSchema);
afterEach(async () => {
	await Promise.all(instances.splice(0).map((d) => d.close()));
});

describe('personal data', () => {
	it('infers generated lexicon types, fills $type, and saves before authentication', async () => {
		const data = await open();
		const notes = collection(data);
		const id = await notes.create({ title: 'Shopping', text: 'Coffee' });
		const entry = await notes.get(id);
		expect(entry).toMatchObject({
			id,
			pending: true,
			valid: true,
			value: { $type: 'com.example.note', text: 'Coffee' }
		});
		if (entry?.valid) expectTypeOf(entry.value.title).toEqualTypeOf<string>();
		expect(data.getSyncState()).toEqual({ status: 'local-only' });
		if (false) {
			// @ts-expect-error generated lexicon requires text
			await notes.create({ title: 'Missing text' });
			// @ts-expect-error generated lexicon rejects number titles
			await notes.create({ title: 123, text: 'Wrong type' });
		}
	});
	it('survives reload, preserves UUID keys and rejects stale local writes', async () => {
		const name = databaseName('reload');
		const a = await open(name);
		const id = crypto.randomUUID();
		await collection(a).create({ title: '', text: 'original' }, { id });
		const before = (await collection(a).get(id))!;
		const b = await open(name);
		await collection(b).put(id, { title: '', text: 'new' }, { expectedRevision: before.revision });
		await expect(
			collection(a).put(id, { title: '', text: 'stale' }, { expectedRevision: before.revision })
		).rejects.toMatchObject({ code: 'stale-record' });
		await expect(
			collection(a).create({ title: '', text: 'duplicate' }, { id })
		).rejects.toMatchObject({ code: 'stale-record' });
		expect(await collection(a).get(id)).toMatchObject({ value: { text: 'new' } });
	});
	it('restores the selected account dataset on a cold offline reload without restoring credentials', async () => {
		const name = databaseName('cold-offline');
		const data = await open(name);
		const server = new PersonalServer();
		server.set('one', note('cached account note'));
		await data.connect(server.connect());
		await data.sync();
		await data.close();
		const offline = await open(name);
		expect(offline.getSyncState()).toMatchObject({ status: 'local-only', target: { did: ALICE } });
		expect(await collection(offline).get('one')).toMatchObject({
			value: { text: 'cached account note' }
		});
		await collection(offline).put('one', { title: '', text: 'edited without a session' });
		await offline.sync(); // No connection means no network attempt, not a failed local edit.
		await offline.connect(server.connect());
		await offline.sync();
		expect([...server.records.values()][0]?.record.text).toBe('edited without a session');
		await offline.disconnect();
		await offline.close();
		const signedOut = await open(name);
		expect(signedOut.getSyncState()).toEqual({ status: 'local-only' });
		expect(await collection(signedOut).list()).toEqual([]);
	});
	it('validates local records and keys without touching the network', async () => {
		const data = await open();
		await expect(
			collection(data).create({ title: 'x'.repeat(301), text: '' })
		).rejects.toMatchObject({ code: 'invalid-record' });
		await expect(
			collection(data).create({ title: '', text: '' }, { id: 'bad/key' })
		).rejects.toMatchObject({ code: 'invalid-record' });
		await expect(
			collection(data).create({ title: '', text: 'x'.repeat(1024 * 1024) })
		).rejects.toMatchObject({ code: 'invalid-record' });
		expect(await collection(data).list()).toEqual([]);
	});
	it('adopts anonymous data once and downloads existing records without replacing either dataset', async () => {
		const data = await open();
		await collection(data).create({ title: '', text: 'local' }, { id: 'local' });
		const server = new PersonalServer();
		server.set('remote', note('remote'));
		const connection = server.connect();
		await data.connect(connection, { adoptAnonymous: true });
		await data.sync();
		expect((await collection(data).list()).map((e) => e.id)).toEqual(['local', 'remote']);
		expect(connection.putRecord).toHaveBeenCalledTimes(1);
		await data.sync();
		expect(connection.putRecord).toHaveBeenCalledTimes(1);
		expect(connection.getRepo).toHaveBeenCalledTimes(1);
		await data.disconnect();
		expect(await collection(data).list()).toEqual([]);
	});
	it('notifies anonymous and destination-account tabs of adoption even while offline', async () => {
		const name = databaseName('adoption-notifications');
		const author = await open(name, true);
		await collection(author).create({ title: '', text: 'adopted offline' }, { id: 'one' });
		const anonymous = await open(name, true);
		const account = await open(name, true);
		const server = new PersonalServer();
		server.available = false;
		await account.connect(server.connect());
		await expect(account.sync()).rejects.toMatchObject({ code: 'network' });
		const anonymousQueries: unknown[] = [];
		const accountQueries: unknown[] = [];
		const stopAnonymous = anonymous.subscribe((event) => {
			if (event.type === 'records-changed') anonymousQueries.push(collection(anonymous).list());
		});
		const stopAccount = account.subscribe((event) => {
			if (event.type === 'records-changed') accountQueries.push(collection(account).list());
		});
		try {
			await author.connect(server.connect(), { adoptAnonymous: true });
			await expect(author.sync()).rejects.toMatchObject({ code: 'network' });
			await vi.waitFor(() => {
				expect(anonymousQueries.length).toBeGreaterThan(0);
				expect(accountQueries.length).toBeGreaterThan(0);
			});
			expect(await anonymousQueries.at(-1)).toEqual([]);
			expect(await accountQueries.at(-1)).toMatchObject([
				{ id: 'one', pending: true, value: { text: 'adopted offline' } }
			]);
			expect(server.records.size).toBe(0);
		} finally {
			stopAnonymous();
			stopAccount();
		}
	});
	it('does not adopt on identity-only connection and isolates accounts and cached writes', async () => {
		const data = await open();
		await collection(data).create({ title: '', text: 'anonymous' }, { id: 'anonymous' });
		const alice = new PersonalServer();
		const bob = new PersonalServer();
		await data.connect(alice.connect());
		await data.sync();
		expect(await collection(data).list()).toEqual([]);
		alice.available = false;
		await collection(data).create({ title: '', text: 'alice only' }, { id: 'alice' });
		await expect(data.sync()).rejects.toMatchObject({ code: 'network' });
		await data.connect(bob.connect(BOB));
		await data.sync();
		expect(await collection(data).list()).toEqual([]);
		expect(bob.records.size).toBe(0);
		await data.disconnect();
		expect(await collection(data).get('anonymous')).toMatchObject({ value: { text: 'anonymous' } });
		alice.available = true;
		await data.connect(alice.connect());
		await data.sync();
		expect(await collection(data).get('alice')).toMatchObject({
			pending: false,
			value: { text: 'alice only' }
		});
		expect(bob.records.size).toBe(0);
	});
	it('refuses a connection to another space before making requests', async () => {
		const data = await open();
		const connection = new PersonalServer().connect();
		await expect(
			data.connect({ ...connection, space: `at://${ALICE}/space/com.example.other/main` })
		).rejects.toMatchObject({ code: 'unsafe-space' });
		expect(connection.ensureSpace).not.toHaveBeenCalled();
	});
	it('captures the connection target before async work and refuses later identity mutation', async () => {
		const data = await open();
		const connection = new PersonalServer().connect();
		await data.connect(connection);
		await collection(data).create({ title: '', text: 'private' });
		Object.assign(connection, { did: BOB, space: `at://${BOB}/space/${SPACE_TYPE}/main` });
		await expect(data.sync()).rejects.toMatchObject({ code: 'disconnected' });
		expect(connection.ensureSpace).not.toHaveBeenCalled();
		expect(connection.putRecord).not.toHaveBeenCalled();
		expect(data.getSyncState().target?.did).toBe(ALICE);
	});
	it('implements last-server-write-wins for two devices with offline edits', async () => {
		const a = await open();
		const b = await open();
		const server = new PersonalServer();
		server.set('one', note('base'));
		await a.connect(server.connect());
		await b.connect(server.connect());
		await a.sync();
		await b.sync();
		server.available = false;
		await collection(a).put('one', { title: '', text: 'laptop' });
		await collection(b).put('one', { title: '', text: 'phone' });
		await expect(a.sync()).rejects.toMatchObject({ code: 'network' });
		server.available = true;
		await a.sync();
		await b.sync();
		await a.sync();
		expect(await collection(a).get('one')).toMatchObject({
			pending: false,
			value: { text: 'phone' }
		});
		expect(await collection(b).get('one')).toMatchObject({
			pending: false,
			value: { text: 'phone' }
		});
	});
	it('recognizes remote deletions by full snapshot and permits a later offline edit to recreate a record', async () => {
		const data = await open();
		const server = new PersonalServer();
		server.set('one', note('base'));
		await data.connect(server.connect());
		await data.sync();
		server.remove('one');
		await data.sync();
		expect(await collection(data).get('one')).toBeUndefined();
		server.set('one', note('back'));
		await data.sync();
		await collection(data).put('one', { title: '', text: 'offline edit' });
		server.remove('one');
		await data.sync();
		expect(await collection(data).get('one')).toMatchObject({ value: { text: 'offline edit' } });
		await collection(data).delete('one');
		await data.sync();
		expect(server.records.size).toBe(0);
		expect(await collection(data).list()).toEqual([]);
	});
	it('retains a newer edit made during an upload instead of acknowledging it', async () => {
		const data = await open();
		const server = new PersonalServer();
		const connection = server.connect();
		await data.connect(connection);
		await collection(data).create({ title: '', text: 'first' }, { id: 'one' });
		const entered = gate();
		const release = gate();
		const original = connection.putRecord;
		connection.putRecord = vi.fn(async (input) => {
			entered.resolve();
			await release.promise;
			await original(input);
		});
		const sync = data.sync();
		await entered.promise;
		await collection(data).put('one', { title: '', text: 'second' });
		release.resolve();
		await sync;
		expect(await collection(data).get('one')).toMatchObject({
			pending: true,
			value: { text: 'second' }
		});
		await data.sync();
		expect(await collection(data).get('one')).toMatchObject({
			pending: false,
			value: { text: 'second' }
		});
	});
	it('preserves a local edit made while downloading a full snapshot', async () => {
		const data = await open();
		const server = new PersonalServer();
		server.set('one', note('remote'));
		const connection = server.connect();
		const entered = gate();
		const release = gate();
		const original = connection.getRepo;
		connection.getRepo = vi.fn(async (signal) => {
			const snapshot = await original(signal);
			entered.resolve();
			await release.promise;
			return snapshot;
		});
		await data.connect(connection);
		const sync = data.sync();
		await entered.promise;
		await collection(data).put('one', { title: '', text: 'local while downloading' });
		release.resolve();
		await sync;
		expect(await collection(data).get('one')).toMatchObject({
			pending: true,
			value: { text: 'local while downloading' }
		});
	});
	it('resumes after a lost write response, keeping the intentional LWW retry semantics', async () => {
		const name = databaseName('ambiguous');
		const data = await open(name);
		const server = new PersonalServer();
		const connection = server.connect();
		const put = connection.putRecord;
		connection.putRecord = vi.fn(async (input) => {
			await put(input);
			throw new Error('response lost');
		});
		await data.connect(connection);
		await collection(data).create({ title: '', text: 'kept' }, { id: 'one' });
		await expect(data.sync()).rejects.toMatchObject({ code: 'network' });
		expect(await collection(data).get('one')).toMatchObject({ pending: true });
		await data.close();
		const reopened = await open(name);
		await reopened.connect(server.connect());
		await reopened.sync();
		expect(await collection(reopened).get('one')).toMatchObject({
			pending: false,
			value: { text: 'kept' }
		});
	});
	it('does not recreate a previously provisioned deleted space', async () => {
		const data = await open();
		const server = new PersonalServer();
		const connection = server.connect();
		await data.connect(connection);
		await data.sync();
		server.exists = false;
		await collection(data).create({ title: '', text: 'safe' });
		await expect(data.sync()).rejects.toMatchObject({ code: 'space-missing' });
		expect(connection.putRecord).not.toHaveBeenCalled();
		expect(server.exists).toBe(false);
	});
	it('preserves unsupported remote records and requires explicit replacement or deletion', async () => {
		const data = await open();
		const server = new PersonalServer();
		server.set('future', { $type: 'com.example.note', future: 2 });
		await data.connect(server.connect());
		await data.sync();
		expect(await collection(data).get('future')).toMatchObject({
			valid: false,
			value: { future: 2 }
		});
		await expect(collection(data).put('future', { title: '', text: 'oops' })).rejects.toMatchObject(
			{ code: 'invalid-record' }
		);
		await expect(collection(data).delete('future')).rejects.toMatchObject({
			code: 'invalid-record'
		});
		await collection(data).put('future', { title: '', text: 'chosen' }, { replaceInvalid: true });
		await data.sync();
		expect(await collection(data).get('future')).toMatchObject({
			valid: true,
			value: { text: 'chosen' }
		});
	});
	it('does not apply a partial, duplicate, or failed snapshot', async () => {
		const data = await open();
		const server = new PersonalServer();
		server.set('one', note('safe'));
		const connection = server.connect();
		await data.connect(connection);
		await data.sync();
		server.remove('one');
		server.set('two', note('new'));
		connection.getRepo = vi.fn<PersonalConnection['getRepo']>(async () => ({
			revision: 'bad',
			records: [
				{ collection: 'com.example.note', rkey: 'two', record: note('a') },
				{ collection: 'com.example.note', rkey: 'two', record: note('b') }
			]
		}));
		await expect(data.sync()).rejects.toMatchObject({ code: 'invalid-snapshot' });
		expect(await collection(data).get('one')).toMatchObject({ value: { text: 'safe' } });
		expect(await collection(data).get('two')).toBeUndefined();
	});
	it('fences same-database tabs so they do not dispatch the same pending write concurrently', async () => {
		const name = databaseName('lease');
		const a = await open(name);
		const b = await open(name);
		const server = new PersonalServer();
		const ca = server.connect();
		const cb = server.connect();
		await a.connect(ca);
		await b.connect(cb);
		await collection(a).create({ title: '', text: 'one' }, { id: 'one' });
		const entered = gate();
		const release = gate();
		const original = ca.putRecord;
		ca.putRecord = vi.fn(async (input) => {
			entered.resolve();
			await release.promise;
			await original(input);
		});
		const sync = a.sync();
		await entered.promise;
		await expect(b.sync()).rejects.toMatchObject({ code: 'busy' });
		expect(cb.putRecord).not.toHaveBeenCalled();
		release.resolve();
		await sync;
		await b.sync();
		expect(cb.putRecord).not.toHaveBeenCalled();
	});
	it('disconnects without applying an old in-flight download to another account', async () => {
		const data = await open();
		const alice = new PersonalServer();
		alice.set('secret', note('alice'));
		const ca = alice.connect();
		const entered = gate();
		const release = gate();
		const original = ca.getRepo;
		ca.getRepo = vi.fn(async (signal) => {
			const snapshot = await original(signal);
			entered.resolve();
			await release.promise;
			return snapshot;
		});
		await data.connect(ca);
		const sync = data.sync();
		await entered.promise;
		const next = data.connect(new PersonalServer().connect(BOB));
		release.resolve();
		await sync;
		await next;
		await data.sync();
		expect(await collection(data).list()).toEqual([]);
	});
	it('keeps records and the pending queue unchanged when a local save hits quota', async () => {
		const data = await open();
		await collection(data).create({ title: '', text: 'safe' }, { id: 'one' });
		const before = await collection(data).get('one');
		const original = IDBObjectStore.prototype.put;
		const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
			this: IDBObjectStore,
			...args
		) {
			if (this.name === 'records') throw new DOMException('full', 'QuotaExceededError');
			return original.apply(this, args);
		});
		try {
			await expect(
				collection(data).put('one', { title: '', text: 'not saved' })
			).rejects.toMatchObject({ code: 'quota' });
		} finally {
			spy.mockRestore();
		}
		expect(await collection(data).get('one')).toEqual(before);
	});
	it('drains aborted IDB transactions without partial writes or unhandled rejections', async () => {
		const data = await open();
		const original = IDBObjectStore.prototype.put;
		const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
			this: IDBObjectStore,
			...args
		) {
			const request = original.apply(this, args);
			if (this.name === 'records') queueMicrotask(() => this.transaction.abort());
			return request;
		});
		try {
			await expect(collection(data).create({ title: '', text: 'aborted' })).rejects.toMatchObject({
				code: 'storage-error'
			});
		} finally {
			spy.mockRestore();
		}
		expect(await collection(data).list()).toEqual([]);
	});
	it('normalizes/copies inputs, rejects missing blobs, and does not let subscriber errors break saves', async () => {
		const data = await open();
		const notes = collection(data);
		data.subscribe(() => {
			throw new Error('bad subscriber');
		});
		const value = { title: '', text: 'copy me' };
		const save = notes.put('one', value);
		value.text = 'mutated';
		await save;
		expect(await notes.get('one')).toMatchObject({ value: { text: 'copy me' } });
		await expect(
			notes.create({
				title: '',
				text: '',
				image: {
					$atprotoLocal: 'blob',
					key: `sha256:${'0'.repeat(64)}`,
					size: 1,
					mimeType: 'image/png'
				}
			})
		).rejects.toMatchObject({ code: 'missing-blob' });
	});
	it('detects lease loss before acknowledging an in-flight request and can retry afterward', async () => {
		const data = await open();
		const server = new PersonalServer();
		const connection = server.connect();
		const original = connection.putRecord;
		connection.putRecord = vi.fn(async (input) => {
			await original(input);
			// Simulate a tab taking over while this request was in flight.
			const scope = JSON.stringify([connection.did, connection.space]);
			const state = (await data.storage.state(scope))!;
			await data.storage.db.put('scopes', {
				...state,
				lease: { owner: 'other-tab', expires: Date.now() + 30_000 }
			});
		});
		await data.connect(connection);
		await collection(data).create({ title: '', text: 'kept' }, { id: 'one' });
		await expect(data.sync()).rejects.toMatchObject({ code: 'busy' });
		expect(await collection(data).get('one')).toMatchObject({ pending: true });
		const scope = JSON.stringify([connection.did, connection.space]);
		await data.storage.lease(scope, 'other-tab', true);
		connection.putRecord = original;
		await data.sync();
		expect(await collection(data).get('one')).toMatchObject({ pending: false });
	});
	it('retains the cache on repeated missing-repo responses instead of treating them as an empty snapshot', async () => {
		const data = await open();
		const server = new PersonalServer();
		server.set('one', note('safe'));
		const connection = server.connect();
		await data.connect(connection);
		await data.sync();
		connection.getRevision = vi.fn(async () => null);
		await expect(data.sync()).rejects.toMatchObject({ code: 'space-missing' });
		await expect(data.sync()).rejects.toMatchObject({ code: 'space-missing' });
		expect(await collection(data).get('one')).toMatchObject({ value: { text: 'safe' } });
	});
	it('keeps namespaces and spaces isolated in shared storage', async () => {
		const name = databaseName('isolation');
		const a = await open(name);
		const b = await openPersonalData({
			namespace: 'other.app',
			spaceType: SPACE_TYPE,
			databaseName: name,
			syncIntervalMs: 0,
			broadcast: false
		});
		instances.push(b);
		await collection(a).create({ title: '', text: 'a only' }, { id: 'one' });
		expect(await collection(b).list()).toEqual([]);
		const server = new PersonalServer();
		await a.connect(server.connect(), { adoptAnonymous: true });
		await a.sync();
		const alternate = await openPersonalData({
			namespace: 'example.notes',
			spaceType: SPACE_TYPE,
			skey: 'other',
			databaseName: name,
			syncIntervalMs: 0,
			broadcast: false
		});
		instances.push(alternate);
		await alternate.connect({
			...server.connect(),
			space: `at://${ALICE}/space/${SPACE_TYPE}/other`
		});
		expect(await collection(alternate).list()).toEqual([]);
	});
	it('automatically syncs edits while connected', async () => {
		const data = await open();
		const server = new PersonalServer();
		await data.connect(server.connect());
		await collection(data).create({ title: '', text: 'automatic' }, { id: 'one' });
		await vi.waitFor(() => expect(server.records.size).toBe(1));
		await vi.waitFor(async () =>
			expect(await collection(data).get('one')).toMatchObject({ pending: false })
		);
	});
});

describe('personal blobs', () => {
	it('stages typed document/image blobs, uploads before records, and keeps acknowledged blobs cached offline', async () => {
		const data = await open();
		const document = await data.blobs.add(
			new Blob(['{"version":1}'], { type: 'application/json' })
		);
		const image = await data.blobs.add(new Blob(['pixels'], { type: 'image/png' }));
		await collection(data).create({ title: '', text: '', document, image }, { id: 'one' });
		const server = new PersonalServer();
		const connection = server.connect();
		await data.connect(connection, { adoptAnonymous: true });
		await data.sync();
		expect(connection.uploadBlob).toHaveBeenCalledTimes(2);
		const entry = (await collection(data).get('one'))!;
		if (!entry.valid || !entry.value.document) throw new Error('Missing document');
		server.available = false;
		expect(await (await data.blobs.get(entry.value.document, { cachedOnly: true }))?.text()).toBe(
			'{"version":1}'
		);
	});
	it('downloads remote blobs lazily, caches them, and supports prefetch', async () => {
		const server = new PersonalServer();
		const bytes = new Blob(['body'], { type: 'application/json' });
		const ref = await blobRef(bytes);
		server.blobs.set(ref.ref.$link, bytes);
		server.set('one', { ...note('body'), document: ref });
		const data = await open();
		const connection = server.connect();
		await data.connect(connection);
		await data.sync();
		expect(connection.getBlob).not.toHaveBeenCalled();
		expect(await data.blobs.get(ref, { cachedOnly: true })).toBeUndefined();
		await data.blobs.prefetch([ref]);
		expect(connection.getBlob).toHaveBeenCalledTimes(1);
		server.available = false;
		expect(await (await data.blobs.get(ref))!.text()).toBe('body');
		await data.disconnect();
		expect(await data.blobs.get(ref, { cachedOnly: true })).toBeUndefined();
	});
	it('rejects invalid local blob constraints and corrupt downloaded bytes', async () => {
		const data = await open();
		const json = await data.blobs.add(new Blob(['{}'], { type: 'application/json' }));
		await expect(
			collection(data).create({ title: '', text: '', image: json })
		).rejects.toMatchObject({ code: 'invalid-record' });
		const server = new PersonalServer();
		const connection = server.connect();
		const ref = await blobRef(new Blob(['correct'], { type: 'image/png' }));
		connection.getBlob = vi.fn(async () => new Blob(['wrong!!'], { type: 'image/png' }));
		await data.connect(connection);
		await expect(data.blobs.get(ref)).rejects.toMatchObject({ code: 'invalid-snapshot' });
		expect(await data.blobs.get(ref, { cachedOnly: true })).toBeUndefined();
	});
	it('protects anonymous drafts on an adoption collision', async () => {
		const data = await open();
		const server = new PersonalServer();
		server.set('same', note('account'));
		await data.connect(server.connect());
		await data.sync();
		await data.disconnect();
		await collection(data).create({ title: '', text: 'anonymous' }, { id: 'same' });
		await expect(data.connect(server.connect(), { adoptAnonymous: true })).rejects.toMatchObject({
			code: 'stale-record'
		});
		expect(await collection(data).get('same')).toMatchObject({ value: { text: 'anonymous' } });
	});
});
