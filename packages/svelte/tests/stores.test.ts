import 'fake-indexeddb/auto';
import { describe, expect, it } from 'vitest';
import { createOutbox, type AtprotoOutbox, type OutboxEvent, type Workspace } from 'local-atproto';
import type { Readable } from 'svelte/store';
import {
	publicationProgressStore,
	workspaceListStore,
	workspaceStore,
	writesStore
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
				cid: `bafkrei${'a'.repeat(52)}`
			}),
			deleteRecord: async () => {}
		});
		expect(await completion).toMatchObject({ phase: 'complete', completed: 1, total: 1 });
		outbox.close();
	});

	it('invalidates writes when their workspace is removed', async () => {
		const outbox = await createOutbox({
			namespace: 'test.svelte',
			databaseName: databaseName('remove'),
			broadcast: false
		});
		const workspace = await outbox.createWorkspace();
		await outbox.stageWrites(workspace.id, [
			{ action: 'put', collection: 'test.svelte.note', rkey: 'one', record: { text: 'hello' } }
		]);
		const store = writesStore(outbox, workspace.id);
		const keepActive = store.subscribe(() => {});
		await waitFor(store, (state) => state.data.length === 1);
		await outbox.removeWorkspace(workspace.id);
		expect(
			await waitFor(store, (state) => !state.loading && state.data.length === 0)
		).toMatchObject({ data: [] });
		keepActive();
		outbox.close();
	});

	it('restores publication progress for a late subscriber', async () => {
		const outbox = await createOutbox({
			namespace: 'test.svelte',
			databaseName: databaseName('durable-progress'),
			broadcast: false
		});
		const workspace = await outbox.createWorkspace();
		const attempt = await outbox.createPublication(workspace.id, { targetDid: 'did:plc:alice' });
		await outbox.publish(attempt.id, {
			did: 'did:plc:alice',
			uploadBlob: async () => {
				throw Error('unused');
			},
			putRecord: async () => {
				throw Error('unused');
			},
			deleteRecord: async () => {}
		});
		expect(
			await waitFor(
				publicationProgressStore(outbox, attempt.id),
				(progress) => progress?.phase === 'complete'
			)
		).toMatchObject({ completed: 0, total: 0 });
		outbox.close();
	});

	it('does not retain an obsolete response when a later refresh fails', async () => {
		const pending: { resolve: (value: Workspace[]) => void; reject: (error: Error) => void }[] = [];
		let listener: ((event: OutboxEvent) => void) | undefined;
		const fake = {
			listWorkspaces: () =>
				new Promise<Workspace[]>((resolve, reject) => pending.push({ resolve, reject })),
			subscribe: (callback: (event: OutboxEvent) => void) => {
				listener = callback;
				return () => {};
			}
		} as unknown as AtprotoOutbox;
		const store = workspaceListStore(fake);
		const active = store.subscribe(() => {});
		const row = (id: string): Workspace => ({
			id,
			namespace: 'test',
			schemaVersion: 1,
			phase: 'editing',
			revision: 0,
			createdAt: 0,
			updatedAt: 0
		});
		pending[0]!.resolve([row('initial')]);
		await waitFor(store, (state) => state.data[0]?.id === 'initial');
		listener!({ type: 'workspace-changed', workspaceId: 'one' });
		listener!({ type: 'workspace-changed', workspaceId: 'two' });
		pending[2]!.resolve([row('newest')]);
		await waitFor(store, (state) => state.data[0]?.id === 'newest');
		pending[1]!.resolve([row('obsolete')]);
		await Promise.resolve();
		listener!({ type: 'workspace-changed', workspaceId: 'three' });
		pending[3]!.reject(Error('offline'));
		expect((await waitFor(store, (state) => state.error !== undefined)).data[0]?.id).toBe('newest');
		active();
	});

	it('retains the last successful data when a refresh fails', async () => {
		let fail = false;
		const listeners = new Set<(event: OutboxEvent) => void>();
		const fake = {
			async listWorkspaces() {
				if (fail) throw new Error('refresh failed');
				return [
					{
						id: 'one',
						namespace: 'test.svelte',
						schemaVersion: 1,
						phase: 'editing' as const,
						revision: 0,
						createdAt: 1,
						updatedAt: 1
					}
				];
			},
			subscribe(listener: (event: OutboxEvent) => void) {
				listeners.add(listener);
				return () => listeners.delete(listener);
			}
		} as unknown as AtprotoOutbox;
		const store = workspaceListStore(fake);
		await waitFor(store, (value) => !value.loading && value.data.length === 1);
		fail = true;
		for (const listener of listeners) listener({ type: 'workspace-changed', workspaceId: 'one' });
		const failed = await waitFor(store, (value) => !value.loading && value.error !== undefined);
		expect(failed.data).toHaveLength(1);
		expect(failed.error).toBeInstanceOf(Error);
	});
});
