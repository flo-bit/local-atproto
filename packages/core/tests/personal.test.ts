import 'fake-indexeddb/auto';
import { afterEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import { openPersonalData, type PersonalData } from '../src/index.js';
import { PersonalStorage, personalDatabaseName } from '../src/personal-storage.js';
import { ComExampleNote } from './fixtures/generated/index.js';
import { useDevice } from './helpers.js';
import { ALICE, BOB, SPACE_TYPE, PersonalServer, blobRef, gate, note } from './personal-helpers.js';

const instances: PersonalData[] = [];
const options = { did: ALICE, spaceType: SPACE_TYPE };
async function open(device?: string, did = ALICE) {
	useDevice(device);
	const data = await openPersonalData({ ...options, did });
	instances.push(data);
	return data;
}
const collection = (data: PersonalData) => data.collection(ComExampleNote.mainSchema);
afterEach(async () => {
	await Promise.all(instances.splice(0).map((d) => d.close()));
	vi.restoreAllMocks();
});

describe('owner-bound local records', () => {
	it('requires a DID, infers generated types, fills $type, and saves locally without network', async () => {
		await expect(openPersonalData({ ...options, did: '' as typeof ALICE })).rejects.toThrow();
		const data = await open(),
			notes = collection(data);
		const id = await notes.create({ title: 'Shopping', text: 'Coffee' });
		const entry = await notes.get(id);
		expect(entry).toMatchObject({
			id,
			pending: true,
			valid: true,
			value: { $type: 'com.example.note', text: 'Coffee' }
		});
		if (entry?.valid) expectTypeOf(entry.value.title).toEqualTypeOf<string>();
		expect(data.getSyncState()).toEqual({ status: 'local-only', pendingCount: 1 });
		await expect(data.sync()).rejects.toMatchObject({ code: 'auth-required' });
		if (false) {
			// @ts-expect-error generated schema requires text
			await notes.create({ title: 'Missing' });
			// @ts-expect-error generated schema rejects number titles
			await notes.create({ title: 123, text: '' });
		}
	});
	it('reopens the same DID offline, retains pending deletes, and never rebinds an owner', async () => {
		const device = crypto.randomUUID(),
			a = await open(device);
		await collection(a).create({ title: '', text: 'A only' }, { id: 'one' });
		const wrong = new PersonalServer().connect(BOB);
		await expect(a.connect(wrong)).rejects.toMatchObject({ code: 'unsafe-space' });
		expect(wrong.ensureSpace).not.toHaveBeenCalled();
		await a.disconnect();
		expect(await collection(a).get('one')).toMatchObject({ value: { text: 'A only' } });
		await a.close();
		const b = await open(device, BOB);
		expect(await collection(b).list()).toEqual([]);
		await collection(b).create({ title: '', text: 'B only' }, { id: 'one' });
		const reopened = await open(device);
		expect(await collection(reopened).get('one')).toMatchObject({
			pending: true,
			value: { text: 'A only' }
		});
		await collection(reopened).delete('one');
		expect(reopened.getSyncState().pendingCount).toBe(1);
		await reopened.close();
		expect((await open(device)).getSyncState().pendingCount).toBe(1);
	});
	it('rejects mismatched/missing owner metadata without adopting the database', async () => {
		const device = crypto.randomUUID(),
			data = await open(device);
		await data.close();
		const storage = await PersonalStorage.open(options, () => {});
		const state = (await storage.state())!;
		await storage.db.put('metadata', { ...state, did: BOB });
		storage.close();
		await expect(open(device)).rejects.toMatchObject({ code: 'unsafe-space' });
	});
	it('derives unambiguous database identity from DID and spaceType', () => {
		expect(personalDatabaseName(options)).not.toBe(personalDatabaseName({ ...options, did: BOB }));
		expect(personalDatabaseName(options)).not.toBe(
			personalDatabaseName({ ...options, spaceType: 'com.other.personal' })
		);
	});
	it('preserves explicit keys and rejects stale local saves and duplicate creates', async () => {
		const device = crypto.randomUUID(),
			a = await open(device),
			b = await open(device);
		const id = crypto.randomUUID();
		await collection(a).create({ title: '', text: 'original' }, { id });
		const before = (await collection(a).get(id))!;
		await collection(b).put(id, { title: '', text: 'new' }, { expectedRevision: before.revision });
		await expect(
			collection(a).put(id, { title: '', text: 'stale' }, { expectedRevision: before.revision })
		).rejects.toMatchObject({ code: 'stale-record' });
		await expect(
			collection(a).create({ title: '', text: 'duplicate' }, { id })
		).rejects.toMatchObject({ code: 'stale-record' });
	});
	it('rejects invalid keys, oversized records, raw Blobs, malformed placeholders and cycles', async () => {
		const notes = collection(await open());
		await expect(notes.create({ title: '', text: '' }, { id: 'bad/key' })).rejects.toMatchObject({
			code: 'invalid-record'
		});
		await expect(notes.create({ title: 'x'.repeat(301), text: '' })).rejects.toMatchObject({
			code: 'invalid-record'
		});
		await expect(notes.create({ title: '', text: 'x'.repeat(1024 * 1024) })).rejects.toMatchObject({
			code: 'invalid-record'
		});
		for (const image of [
			new Blob(['raw']),
			{ $atprotoLocal: 'did' },
			{ $atprotoLocal: 'blob', key: 'bad' }
		])
			await expect(notes.create({ title: '', text: '', image } as never)).rejects.toMatchObject({
				code: 'invalid-record'
			});
		const cyclic: Record<string, unknown> = { title: '', text: '' };
		cyclic.loop = cyclic;
		await expect(notes.create(cyclic as never)).rejects.toMatchObject({ code: 'invalid-record' });
	});
	it('deep-copies input, rejects missing bytes, and isolates subscriber failures', async () => {
		const data = await open(),
			notes = collection(data);
		data.subscribe(() => {
			throw new Error('subscriber');
		});
		const value = { title: '', text: 'copy' },
			save = notes.put('one', value);
		value.text = 'mutated';
		await save;
		expect(await notes.get('one')).toMatchObject({ value: { text: 'copy' } });
		const ref = await blobRef(new Blob(['missing'], { type: 'image/png' }));
		await expect(
			notes.create({
				title: '',
				text: '',
				image: { $atprotoLocal: 'blob', key: ref.ref.$link, mimeType: ref.mimeType, size: ref.size }
			})
		).rejects.toMatchObject({ code: 'missing-blob' });
	});
	it.each(['quota', 'abort'])(
		'keeps atomic pending writes and drains failed transactions (%s)',
		async (failure) => {
			const data = await open(),
				notes = collection(data);
			await notes.put('one', { title: '', text: 'safe' });
			const before = await notes.get('one'),
				original = IDBObjectStore.prototype.put;
			const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
				this: IDBObjectStore,
				...args
			) {
				if (this.name === 'records' && failure === 'quota')
					throw new DOMException('full', 'QuotaExceededError');
				const request = original.apply(this, args);
				if (this.name === 'records') queueMicrotask(() => this.transaction.abort());
				return request;
			});
			await expect(notes.put('one', { title: '', text: 'unsafe' })).rejects.toMatchObject({
				code: failure === 'quota' ? 'quota' : 'storage-error'
			});
			spy.mockRestore();
			expect(await notes.get('one')).toEqual(before);
		}
	);
	it('close is terminal immediately, drains network work, and clears state', async () => {
		const data = await open();
		let notifications = 0;
		data.subscribe(() => {
			if (data.getSyncState().status === 'closed') {
				notifications++;
				void data.close();
			}
		});
		const notes = collection(data),
			closing = data.close();
		expect(notifications).toBe(1);
		expect(data.getSyncState().status).toBe('closed');
		await expect(notes.list()).rejects.toMatchObject({ code: 'closed' });
		await closing;
	});
});

describe('private record sync', () => {
	it('implements LWW across independent devices with offline edits', async () => {
		const a = await open(),
			b = await open(),
			server = new PersonalServer();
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
		for (const data of [a, b])
			expect(await collection(data).get('one')).toMatchObject({
				pending: false,
				value: { text: 'phone' }
			});
	});
	it('applies complete deletions but lets delayed local edits recreate records', async () => {
		const data = await open(),
			server = new PersonalServer();
		server.set('one', note('base'));
		await data.connect(server.connect());
		await data.sync();
		server.remove('one');
		await data.sync();
		expect(await collection(data).get('one')).toBeUndefined();
		await collection(data).put('one', { title: '', text: 'offline' });
		await data.sync();
		expect(server.records.size).toBe(1);
		await collection(data).delete('one');
		await data.sync();
		expect(server.records.size).toBe(0);
		expect(data.getSyncState().pendingCount).toBe(0);
	});
	it('does not advance local revision just because remote object keys were reordered', async () => {
		const data = await open(),
			server = new PersonalServer();
		server.set('one', note('same'));
		await data.connect(server.connect());
		await data.sync();
		const before = (await collection(data).get('one'))!.revision;
		server.set('one', { text: 'same', title: 'same', $type: 'com.example.note' });
		await data.sync();
		expect((await collection(data).get('one'))!.revision).toBe(before);
	});
	it.each(['upload', 'download'])('keeps newer edits during %s', async (phase) => {
		const data = await open(),
			server = new PersonalServer(),
			connection = server.connect();
		server.set('one', note('remote'));
		const entered = gate(),
			release = gate();
		if (phase === 'upload') {
			await collection(data).put('one', { title: '', text: 'first' });
			const original = connection.putRecord;
			connection.putRecord = vi.fn(async (input) => {
				entered.resolve();
				await release.promise;
				await original(input);
			});
		} else {
			const original = connection.getRepo;
			connection.getRepo = vi.fn(async (signal) => {
				const snapshot = await original(signal);
				entered.resolve();
				await release.promise;
				return snapshot;
			});
		}
		await data.connect(connection);
		const running = data.sync();
		await entered.promise;
		await collection(data).put('one', { title: '', text: 'newer' });
		release.resolve();
		await running;
		expect(await collection(data).get('one')).toMatchObject({
			pending: true,
			value: { text: 'newer' }
		});
		await data.sync();
		expect(await collection(data).get('one')).toMatchObject({
			pending: false,
			value: { text: 'newer' }
		});
	});
	it('retries lost write responses after cold reopening without losing pending changes', async () => {
		const device = crypto.randomUUID(),
			data = await open(device),
			server = new PersonalServer(),
			connection = server.connect();
		const original = connection.putRecord;
		connection.putRecord = vi.fn(async (input) => {
			await original(input);
			throw new Error('lost response');
		});
		await data.connect(connection);
		await collection(data).put('one', { title: '', text: 'kept' });
		await expect(data.sync()).rejects.toMatchObject({ code: 'network' });
		await data.close();
		const reopened = await open(device);
		await reopened.connect(server.connect());
		await reopened.sync();
		expect(await collection(reopened).get('one')).toMatchObject({
			pending: false,
			value: { text: 'kept' }
		});
	});
	it('retains invalid remote records and requires explicit replacement', async () => {
		const data = await open(),
			server = new PersonalServer();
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
		expect(await collection(data).get('future')).toMatchObject({ valid: true });
	});
	it('refuses to recreate a missing provisioned space and keeps missing-repo caches', async () => {
		const data = await open(),
			server = new PersonalServer(),
			connection = server.connect();
		server.set('one', note('safe'));
		await data.connect(connection);
		await data.sync();
		connection.getRevision = vi.fn(async () => null);
		await expect(data.sync()).rejects.toMatchObject({ code: 'space-missing' });
		expect(await collection(data).get('one')).toMatchObject({ value: { text: 'safe' } });
		server.exists = false;
		await collection(data).put('new', { title: '', text: 'safe' });
		await expect(data.sync()).rejects.toMatchObject({ code: 'space-missing' });
		expect(server.exists).toBe(false);
	});
	it('fences tabs and rejects lease loss before acknowledging a request', async () => {
		const device = crypto.randomUUID(),
			a = await open(device),
			b = await open(device),
			server = new PersonalServer();
		const ca = server.connect(),
			cb = server.connect(),
			entered = gate(),
			release = gate(),
			original = ca.putRecord;
		ca.putRecord = vi.fn(async (input) => {
			entered.resolve();
			await release.promise;
			await original(input);
		});
		await a.connect(ca);
		await b.connect(cb);
		await collection(a).put('one', { title: '', text: 'kept' });
		const running = a.sync();
		await entered.promise;
		await expect(b.sync()).rejects.toMatchObject({ code: 'busy' });
		expect(cb.putRecord).not.toHaveBeenCalled();
		const storage = await PersonalStorage.open(options, () => {}),
			state = (await storage.state())!;
		await storage.db.put('metadata', {
			...state,
			lease: { owner: 'other', expires: Date.now() + 30_000 }
		});
		release.resolve();
		await expect(running).rejects.toMatchObject({ code: 'busy' });
		expect(await collection(a).get('one')).toMatchObject({ pending: true });
		await storage.lease('other', true);
		storage.close();
		ca.putRecord = original;
		await a.sync();
		expect(await collection(a).get('one')).toMatchObject({ pending: false });
	});
	it('disconnect drains late downloads without applying them, while leaving local editing available', async () => {
		const data = await open(),
			server = new PersonalServer(),
			connection = server.connect(),
			entered = gate(),
			release = gate();
		server.set('one', note('remote'));
		const original = connection.getRepo;
		connection.getRepo = vi.fn(async (signal) => {
			const snapshot = await original(signal);
			entered.resolve();
			await release.promise;
			return snapshot;
		});
		await data.connect(connection);
		const running = data.sync();
		await entered.promise;
		const stopping = data.disconnect();
		release.resolve();
		await running;
		await stopping;
		expect(await collection(data).list()).toEqual([]);
		await collection(data).put('one', { title: '', text: 'offline' });
		expect(data.getSyncState().status).toBe('local-only');
	});
	it('snapshot quota failure aborts clean-record replacement and remote revision together', async () => {
		const data = await open(),
			server = new PersonalServer();
		server.set('one', note('safe'));
		await data.connect(server.connect());
		await data.sync();
		const before = await collection(data).get('one');
		server.set('one', note('new'));
		server.set('two', note('new'));
		const original = IDBObjectStore.prototype.put;
		const spy = vi.spyOn(IDBObjectStore.prototype, 'put').mockImplementation(function (
			this: IDBObjectStore,
			...args
		) {
			if (this.name === 'records') throw new DOMException('full', 'QuotaExceededError');
			return original.apply(this, args);
		});
		await expect(data.sync()).rejects.toMatchObject({ code: 'quota' });
		spy.mockRestore();
		expect(await collection(data).get('one')).toEqual(before);
		expect(await collection(data).get('two')).toBeUndefined();
		await data.sync();
		expect(await collection(data).get('two')).toBeDefined();
	});
	it('automatically syncs foreground edits', async () => {
		const data = await open(),
			server = new PersonalServer();
		await data.connect(server.connect());
		await collection(data).put('one', { title: '', text: 'automatic' });
		await vi.waitFor(() =>
			expect(data.getSyncState()).toMatchObject({
				status: 'idle',
				pendingCount: 0,
				lastSyncedAt: expect.any(Number)
			})
		);
	});
});

describe('content-addressed blobs', () => {
	it('uploads before records and retains one byte copy across acknowledgement/disconnect/reload', async () => {
		const device = crypto.randomUUID(),
			data = await open(device),
			bytes = new Blob(['{}'], { type: 'application/json' });
		const document = await data.blobs.add(bytes);
		expect(await data.blobs.add(bytes)).toEqual(document);
		await expect(data.blobs.add(new Blob(['{}'], { type: 'image/png' }))).rejects.toMatchObject({
			code: 'invalid-record'
		});
		await collection(data).put('one', { title: '', text: '', document });
		const server = new PersonalServer(),
			connection = server.connect();
		await data.connect(connection);
		await data.sync();
		expect(connection.uploadBlob).toHaveBeenCalledTimes(1);
		const entry = await collection(data).get('one');
		if (!entry?.valid || !entry.value.document) throw new Error('missing');
		await data.disconnect();
		expect(await (await data.blobs.get(entry.value.document))!.text()).toBe('{}');
		await data.close();
		const reopened = await open(device);
		expect(await (await reopened.blobs.get(document))!.text()).toBe('{}');
		const storage = await PersonalStorage.open(options, () => {});
		expect(await storage.db.count('blobs')).toBe(1);
		storage.close();
	});
	it('disconnect aborts/drains a late blob download without caching it', async () => {
		const data = await open(),
			server = new PersonalServer(),
			connection = server.connect(),
			entered = gate(),
			release = gate();
		const bytes = new Blob(['late'], { type: 'image/png' }),
			ref = await blobRef(bytes);
		server.blobs.set(ref.ref.$link, bytes);
		connection.getBlob = vi.fn(async () => {
			entered.resolve();
			await release.promise;
			return bytes;
		});
		await data.connect(connection);
		const download = data.blobs.get(ref);
		await entered.promise;
		const stopping = data.disconnect();
		release.resolve();
		await expect(download).rejects.toMatchObject({ code: 'disconnected' });
		await stopping;
		expect(await data.blobs.get(ref, { cachedOnly: true })).toBeUndefined();
	});
	it('downloads lazily, prefetches, and refuses corrupt bytes without cache mutation', async () => {
		const data = await open(),
			server = new PersonalServer(),
			connection = server.connect();
		const bytes = new Blob(['body'], { type: 'application/json' }),
			ref = await blobRef(bytes);
		server.blobs.set(ref.ref.$link, bytes);
		server.set('one', { ...note('body'), document: ref });
		await data.connect(connection);
		await data.sync();
		expect(connection.getBlob).not.toHaveBeenCalled();
		expect(await data.blobs.get(ref, { cachedOnly: true })).toBeUndefined();
		await data.blobs.prefetch([ref]);
		await data.disconnect();
		expect(await (await data.blobs.get(ref))!.text()).toBe('body');
		const wrong = await blobRef(new Blob(['correct'], { type: 'image/png' }));
		connection.getBlob = vi.fn(async () => new Blob(['wrong!!']));
		await data.connect(connection);
		await expect(data.blobs.get(wrong)).rejects.toMatchObject({ code: 'invalid-snapshot' });
		expect(await data.blobs.get(wrong, { cachedOnly: true })).toBeUndefined();
	});
});
