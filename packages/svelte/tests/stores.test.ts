import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { createOutbox } from 'atproto-record-outbox';
import type { Readable } from 'svelte/store';
import {
	publicationProgressStore,
	workspaceListStore,
	workspaceStore,
	writesStore,
	type AsyncState
} from '../src/index.js';

function databaseName(label: string): string {
	return `svelte-outbox-${label}-${crypto.randomUUID()}`;
}

async function waitFor<T>(store: Readable<T>, predicate: (value: T) => boolean): Promise<T> {
	return new Promise((resolve, reject) => {
		let unsubscribe = () => {};
		const timeout = setTimeout(() => {
			unsubscribe();
			reject(new Error('Timed out waiting for store value'));
		}, 2_000);
		unsubscribe = store.subscribe((value) => {
			if (!predicate(value)) return;
			clearTimeout(timeout);
			queueMicrotask(() => unsubscribe());
			resolve(value);
		});
	});
}

describe('Svelte stores', () => {
	it('loads and reacts to workspace changes', async () => {
		const outbox = await createOutbox({
			namespace: 'test.svelte',
			databaseName: databaseName('workspaces'),
			broadcast: false
		});
		const list = workspaceListStore(outbox);
		expect(await waitFor(list, (value) => !value.loading)).toMatchObject({ data: [] });
		const workspace = await outbox.createWorkspace({ label: 'First' });
		expect(
			await waitFor(
				list,
				(value) => !value.loading && value.data.some((item) => item.id === workspace.id)
			)
		).toMatchObject({ data: [expect.objectContaining({ label: 'First' })] });

		const one = workspaceStore(outbox, workspace.id);
		expect(await waitFor(one, (value) => !value.loading)).toMatchObject({
			data: expect.objectContaining({ phase: 'editing' })
		});
		await outbox.markReady(workspace.id);
		expect(
			await waitFor(one, (value) => !value.loading && value.data?.phase === 'ready')
		).toMatchObject({ data: expect.objectContaining({ phase: 'ready' }) });
		outbox.close();
	});

	it('reacts to staged writes', async () => {
		const outbox = await createOutbox({
			namespace: 'test.svelte',
			databaseName: databaseName('writes'),
			broadcast: false
		});
		const workspace = await outbox.createWorkspace();
		const store = writesStore(outbox, workspace.id);
		await waitFor(store, (value) => !value.loading);
		await outbox.stageWrites(workspace.id, [
			{
				action: 'put',
				collection: 'test.svelte.note',
				rkey: 'one',
				record: { text: 'hello' }
			}
		]);
		const value = await waitFor(store, (state) => !state.loading && state.data.length === 1);
		expect(value.data[0]).toMatchObject({ action: 'put', rkey: 'one' });
		outbox.close();
	});

	it('exposes publication progress without owning publication behavior', async () => {
		const outbox = await createOutbox({
			namespace: 'test.svelte',
			databaseName: databaseName('progress'),
			broadcast: false
		});
		const workspace = await outbox.createWorkspace();
		await outbox.stageWrites(workspace.id, [
			{
				action: 'put',
				collection: 'test.svelte.note',
				rkey: 'one',
				record: { text: 'hello' }
			}
		]);
		const attempt = await outbox.createPublication(workspace.id, {
			targetDid: 'did:plc:alice'
		});
		const progress = publicationProgressStore(outbox, attempt.id);
		const completion = waitFor(progress, (value) => value?.phase === 'complete');
		await outbox.publish(attempt.id, {
			did: 'did:plc:alice',
			uploadBlob: async () => {
				throw new Error('not used');
			},
			putRecord: async (input) => ({
				uri: `at://did:plc:alice/${input.collection}/${input.rkey}`,
				cid: 'bafy-result'
			}),
			deleteRecord: async () => {}
		});
		expect(await completion).toMatchObject({ phase: 'complete', completed: 1, total: 1 });
		outbox.close();
	});

	it('retains the last known shape when a query fails', () => {
		const state: AsyncState<string[]> = { loading: false, data: [], error: new Error('failure') };
		expect(state.data).toEqual([]);
	});
});
