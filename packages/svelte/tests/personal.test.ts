import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openPersonalData, type PersonalData } from 'local-atproto';
import { get } from 'svelte/store';
import { ComExampleNote } from '../../core/tests/fixtures/generated/index.js';
import { ALICE, SPACE_TYPE } from '../../core/tests/personal-helpers.js';
import { useDevice } from '../../core/tests/helpers.js';
import { collectionStore, recordStore, syncStore } from '../src/index.js';
const instances: PersonalData[] = [];
afterEach(async () => {
	await Promise.all(instances.splice(0).map((d) => d.close()));
});
async function open() {
	useDevice();
	const data = await openPersonalData({ did: ALICE, spaceType: SPACE_TYPE });
	instances.push(data);
	return data;
}

describe('private Svelte stores', () => {
	it('reacts to durable local saves and pending counts', async () => {
		const data = await open(),
			notes = data.collection(ComExampleNote.mainSchema);
		const list = collectionStore(notes),
			one = recordStore(notes, 'one'),
			sync = syncStore(data);
		const stop = list.subscribe(() => {}),
			stopOne = one.subscribe(() => {}),
			stopSync = sync.subscribe(() => {});
		await vi.waitFor(() => expect(get(list)).toMatchObject({ loading: false, data: [] }));
		await notes.put('one', { title: '', text: 'local' });
		await vi.waitFor(() =>
			expect(get(one)).toMatchObject({ data: { pending: true, value: { text: 'local' } } })
		);
		expect(get(sync)).toMatchObject({ status: 'local-only', pendingCount: 1 });
		stop();
		stopOne();
		stopSync();
	});
	it('immediately clears retained values on close and on resubscription', async () => {
		const data = await open(),
			notes = data.collection(ComExampleNote.mainSchema);
		await notes.put('secret', { title: '', text: 'private' });
		const list = collectionStore(notes),
			one = recordStore(notes, 'secret');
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
		const data = await open(),
			notes = data.collection(ComExampleNote.mainSchema);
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
				id: 'old',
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
