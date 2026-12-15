import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { get } from 'svelte/store';
import { MockPds } from '@atmo-dev/local-atproto/testing';
import { ALICE, closeAll, note, open, schema } from './helpers.js';
import {
	collectionStore,
	conflictsStore,
	recordStore,
	spacesStore,
	syncStore
} from '../src/index.js';

afterEach(closeAll);

describe('Svelte stores', () => {
	it('react to durable local saves, per space and across spaces', async () => {
		const data = await open('a'),
			notes = data.collection(schema);
		const all = collectionStore(notes),
			inOne = collectionStore(notes, { space: 'one' }),
			record = recordStore(notes, 'one', 'self'),
			spaces = spacesStore(data),
			sync = syncStore(data);
		const stops = [all, inOne, record, spaces, sync].map((store) => store.subscribe(() => {}));
		await vi.waitFor(() => expect(get(all)).toMatchObject({ loading: false, data: [] }));
		await data.batch([
			{ type: 'create-space', key: 'one' },
			notes.putOp('one', 'self', note('first')),
			{ type: 'create-space', key: 'two' },
			notes.putOp('two', 'self', note('second'))
		]);
		await vi.waitFor(() => expect(get(all).data.length).toBe(2));
		await vi.waitFor(() => expect(get(inOne).data.map((e) => e.key)).toEqual(['one']));
		await vi.waitFor(() =>
			expect(get(record)).toMatchObject({ data: { pending: true, value: { text: 'first' } } })
		);
		await vi.waitFor(() =>
			expect(get(spaces).data.map((s) => [s.key, s.state])).toEqual([
				['one', 'local'],
				['two', 'local']
			])
		);
		expect(get(sync)).toMatchObject({ status: 'local-only', pendingCount: 4, pendingSpaces: 2 });
		// A store scoped to one space does not reload for another space's change.
		const list = vi.spyOn(notes, 'list');
		await notes.put('two', 'self', note('second, edited'));
		await vi.waitFor(() =>
			expect(get(all).data.find((e) => e.key === 'two')).toMatchObject({
				value: { text: 'second, edited' }
			})
		);
		expect(list.mock.calls.every(([options]) => options?.space === undefined)).toBe(true);
		// A URI names the same space as its key.
		const byUri = recordStore(notes, data.spaceUri('two'), 'self', { author: ALICE });
		const stopUri = byUri.subscribe(() => {});
		await notes.put('two', 'self', note('third'));
		await vi.waitFor(() => expect(get(byUri).data).toMatchObject({ value: { text: 'third' } }));
		stopUri();
		stops.forEach((stop) => stop());
	});
	it('does not blank another tab on an identical personal save', async () => {
		const a = await open('a'),
			b = await open('a');
		await a.createSpace({ key: 'note' });
		const notes = a.collection(schema);
		await notes.put('note', 'self', note('saved'));
		const store = collectionStore(b.collection(schema));
		const seen: number[] = [];
		const stop = store.subscribe((state) => seen.push(state.data.length));
		await vi.waitFor(() => expect(get(store).data).toHaveLength(1));
		seen.length = 0;
		await notes.put('note', 'self', note('saved'));
		await notes.put('note', 'self', note('edited'));
		await vi.waitFor(() => expect(get(store).data[0]).toMatchObject({ value: note('edited') }));
		expect(seen).not.toContain(0);
		stop();
	});
	it('shows conflict copies as they appear', async () => {
		const pds = new MockPds();
		const a = await open('a'),
			b = await open('b');
		for (const data of [a, b]) await data.connect({ did: ALICE, client: pds.client(ALICE) });
		await a.batch([
			{ type: 'create-space', key: 'p' },
			a.collection(schema).putOp('p', 'self', note('base'))
		]);
		await a.sync();
		await b.sync();
		const copies = conflictsStore(b, { space: 'p' }),
			stop = copies.subscribe(() => {});
		await a.collection(schema).put('p', 'self', note('from a'));
		await b.collection(schema).put('p', 'self', note('from b'));
		await a.sync();
		await b.sync();
		await vi.waitFor(() =>
			expect(get(copies).data).toMatchObject([{ kind: 'update', local: { text: 'from b' } }])
		);
		await b.conflicts.resolve(get(copies).data[0]!.id);
		await vi.waitFor(() => expect(get(copies).data).toEqual([]));
		stop();
	});
	it('immediately clears retained values on close and on resubscription', async () => {
		const data = await open('a'),
			notes = data.collection(schema);
		await data.batch([
			{ type: 'create-space', key: 'p' },
			notes.putOp('p', 'self', note('private'))
		]);
		const list = collectionStore(notes),
			one = recordStore(notes, 'p', 'self');
		const stop = list.subscribe(() => {}),
			stopOne = one.subscribe(() => {});
		await vi.waitFor(() => expect(get(one).data).toBeDefined());
		await data.close();
		expect(get(list).data).toEqual([]);
		expect(get(one).data).toBeUndefined();
		stop();
		stopOne();
		expect(get(list).data).toEqual([]);
		expect(get(one).data).toBeUndefined();
	});
	it('does not restore a slow query after close', async () => {
		const data = await open('a'),
			notes = data.collection(schema);
		let release!: (value: Awaited<ReturnType<typeof notes.list>>) => void;
		vi.spyOn(notes, 'list').mockImplementation(
			() =>
				new Promise((resolve) => {
					release = resolve;
				})
		);
		const store = collectionStore(notes),
			stop = store.subscribe(() => {});
		await data.close();
		release([
			{
				space: 'at:space/did:plc:alice/com.example.page/p',
				key: 'p',
				authority: ALICE,
				author: ALICE,
				rkey: 'old',
				revision: 1,
				pending: false,
				valid: true,
				value: { $type: 'com.example.note', title: '', text: 'secret' }
			}
		]);
		await Promise.resolve();
		expect(get(store).data).toEqual([]);
		stop();
	});
});
