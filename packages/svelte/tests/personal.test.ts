import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it } from 'vitest';
import { openPersonalData, type PersonalData } from 'local-atproto';
import { ComExampleNote } from '../../core/tests/fixtures/generated/index.js';
import { PersonalServer, BOB, SPACE_TYPE, note } from '../../core/tests/personal-helpers.js';
import {
	personalCollectionStore,
	personalRecordStore,
	personalSyncStore,
	type AsyncState
} from '../src/index.js';
import { get, type Readable } from 'svelte/store';

async function waitFor<T>(store: Readable<T>, predicate: (value: T) => boolean): Promise<T> {
	return new Promise((resolve, reject) => {
		let unsubscribe = () => {};
		const timer = setTimeout(() => {
			unsubscribe();
			reject(new Error('Timed out waiting for store'));
		}, 2_000);
		unsubscribe = store.subscribe((value) => {
			if (!predicate(value)) return;
			clearTimeout(timer);
			queueMicrotask(() => unsubscribe());
			resolve(value);
		});
	});
}
const instances: PersonalData[] = [];
afterEach(async () => {
	await Promise.all(instances.splice(0).map((d) => d.close()));
});
async function open() {
	const data = await openPersonalData({
		namespace: 'com.example.notes',
		spaceType: SPACE_TYPE,
		databaseName: `svelte-personal-${crypto.randomUUID()}`,
		broadcast: false,
		syncIntervalMs: 0
	});
	instances.push(data);
	return data;
}

describe('personal data Svelte stores', () => {
	it('reacts to local saves and incoming snapshots through the same queries', async () => {
		const data = await open();
		const notes = data.collection(ComExampleNote.mainSchema);
		const list = personalCollectionStore(notes);
		const one = personalRecordStore(notes, 'one');
		const stop = list.subscribe(() => {});
		const stopOne = one.subscribe(() => {});
		expect(await waitFor(list, (s) => !s.loading)).toMatchObject({ data: [] });
		await notes.create({ title: '', text: 'local' }, { id: 'one' });
		expect(await waitFor(one, (s) => !s.loading && !!s.data)).toMatchObject({
			data: { pending: true, value: { text: 'local' } }
		});
		const server = new PersonalServer();
		await data.connect(server.connect(), { adoptAnonymous: true });
		await data.sync();
		server.set('remote', note('incoming'));
		await data.sync();
		expect(await waitFor(list, (s) => s.data.length === 2)).toMatchObject({
			data: [
				{ id: 'one', pending: false },
				{ id: 'remote', pending: false }
			]
		});
		stop();
		stopOne();
	});
	it('clears previous-account values immediately on account changes, including loading/error states', async () => {
		const data = await open();
		const a = new PersonalServer();
		a.set('secret', note('alice secret'));
		await data.connect(a.connect());
		await data.sync();
		const store = personalCollectionStore(data.collection(ComExampleNote.mainSchema));
		const seen: AsyncState<unknown[]>[] = [];
		const stop = store.subscribe((s) => seen.push(s));
		await waitFor(store, (s) => !s.loading && s.data.length === 1);
		const start = seen.length;
		await data.connect(new PersonalServer().connect(BOB));
		expect(seen[start]).toEqual({ loading: true, data: [] });
		await waitFor(store, (s) => !s.loading);
		expect(seen.slice(start).every((s) => s.data.length === 0)).toBe(true);
		stop();
	});
	it.each(['account switch', 'sign-out'] as const)(
		'clears retained collection and record values on resubscription after %s',
		async (transition) => {
			const data = await open();
			const alice = new PersonalServer();
			alice.set('secret', note('alice secret'));
			await data.connect(alice.connect());
			await data.sync();
			const notes = data.collection(ComExampleNote.mainSchema);
			const list = personalCollectionStore(notes);
			const one = personalRecordStore(notes, 'secret');
			const stopList = list.subscribe(() => {});
			const stopOne = one.subscribe(() => {});
			await waitFor(list, (s) => !s.loading && s.data.length === 1);
			await waitFor(one, (s) => !s.loading && !!s.data);
			stopList();
			stopOne();

			if (transition === 'account switch') await data.connect(new PersonalServer().connect(BOB));
			else await data.disconnect();

			// One-shot reads must not return retained data from an unsubscribed account.
			expect(get(list)).toEqual({ loading: true, data: [] });
			expect(get(one)).toEqual({ loading: true, data: undefined });
			const lists: AsyncState<unknown[]>[] = [];
			const records: AsyncState<unknown>[] = [];
			const stopNextList = list.subscribe((s) => lists.push(s));
			const stopNextOne = one.subscribe((s) => records.push(s));
			try {
				expect(lists[0]).toEqual({ loading: true, data: [] });
				expect(records[0]).toEqual({ loading: true, data: undefined });
				await waitFor(list, (s) => !s.loading);
				await waitFor(one, (s) => !s.loading);
				expect(lists.every((s) => s.data.length === 0)).toBe(true);
				expect(records.every((s) => s.data === undefined)).toBe(true);
			} finally {
				stopNextList();
				stopNextOne();
			}
		}
	);
	it('exposes connection, errors and sign-out through the sync status store', async () => {
		const data = await open();
		const server = new PersonalServer();
		const store = personalSyncStore(data);
		const stop = store.subscribe(() => {});
		expect(await waitFor(store, (s) => s.status === 'local-only')).toEqual({
			status: 'local-only'
		});
		await data.connect(server.connect());
		await data.sync();
		expect(await waitFor(store, (s) => s.status === 'idle')).toMatchObject({
			target: { did: 'did:plc:alice' }
		});
		server.available = false;
		await data.sync().catch(() => {});
		expect(await waitFor(store, (s) => s.status === 'error')).toMatchObject({
			error: { code: 'network' }
		});
		await data.disconnect();
		expect(await waitFor(store, (s) => s.status === 'local-only')).not.toHaveProperty('target');
		stop();
	});
});
