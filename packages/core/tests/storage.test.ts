import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { createOutbox, localUri, type StagedWrite } from '../src/index.js';
import { databaseName, DID } from './helpers.js';

const collection = 'test.storage.note' as const;

function put(rkey: string, text: string): StagedWrite {
	return {
		action: 'put',
		collection,
		rkey,
		record: { $type: collection, text }
	};
}

describe('workspaces and IndexedDB storage', () => {
	it('persists workspaces and compacted writes across instances', async () => {
		const name = databaseName('persist');
		const first = await createOutbox({
			namespace: 'test.storage',
			databaseName: name,
			broadcast: false
		});
		const workspace = await first.createWorkspace({ id: 'draft', label: 'Draft' });
		await first.stageWrites(workspace.id, [put('a', 'first'), put('b', 'second')]);
		await first.stageWrites(workspace.id, [put('a', 'updated')]);
		first.close();

		const second = await createOutbox({
			namespace: 'test.storage',
			databaseName: name,
			broadcast: false
		});
		expect(await second.getWorkspace('draft')).toMatchObject({ label: 'Draft', revision: 2 });
		expect(await second.listWrites('draft')).toEqual([put('b', 'second'), put('a', 'updated')]);
		second.close();
	});

	it('atomically replaces a complete write set', async () => {
		const outbox = await createOutbox({
			namespace: 'test.storage',
			databaseName: databaseName('replace'),
			broadcast: false
		});
		const workspace = await outbox.createWorkspace();
		await outbox.stageWrites(workspace.id, [put('a', 'a'), put('b', 'b')]);
		await outbox.replaceWrites(workspace.id, [
			put('c', 'c'),
			{ action: 'delete', collection, rkey: 'a' }
		]);
		expect(await outbox.listWrites(workspace.id)).toEqual([
			put('c', 'c'),
			{ action: 'delete', collection, rkey: 'a' }
		]);
		outbox.close();
	});

	it('keeps namespaces isolated inside one database', async () => {
		const name = databaseName('namespaces');
		const left = await createOutbox({
			namespace: 'test.storage.left',
			databaseName: name,
			broadcast: false
		});
		const right = await createOutbox({
			namespace: 'test.storage.right',
			databaseName: name,
			broadcast: false
		});
		await left.createWorkspace({ id: 'left' });
		await right.createWorkspace({ id: 'right' });
		expect((await left.listWorkspaces()).map((item) => item.id)).toEqual(['left']);
		expect((await right.listWorkspaces()).map((item) => item.id)).toEqual(['right']);
		left.close();
		right.close();
	});

	it('stores blobs by content hash and rejects unknown local assets', async () => {
		const outbox = await createOutbox({
			namespace: 'test.storage',
			databaseName: databaseName('assets'),
			broadcast: false
		});
		const workspace = await outbox.createWorkspace();
		const first = await outbox.addBlob(new Blob(['same'], { type: 'image/png' }));
		const second = await outbox.addBlob(new Blob(['same'], { type: 'image/jpeg' }));
		expect(second.key).toBe(first.key);
		expect(second.mimeType).toBe('image/png');
		expect(await outbox.getBlob(first.key)).toBeInstanceOf(Blob);

		await expect(
			outbox.stageWrites(workspace.id, [
				{
					action: 'put',
					collection,
					rkey: 'missing',
					record: {
						image: {
							$atprotoLocal: 'blob',
							key: `sha256:${'0'.repeat(64)}`,
							mimeType: 'image/png',
							size: 1
						}
					}
				}
			])
		).rejects.toMatchObject({ code: 'missing-asset' });
		await expect(
			outbox.stageWrites(workspace.id, [
				{
					action: 'put',
					collection,
					rkey: 'wrong-metadata',
					record: { image: { ...first, size: first.size + 1 } }
				}
			])
		).rejects.toMatchObject({ code: 'invalid-record' });
		outbox.close();
	});

	it('normalizes records and rejects values outside the ATProto data model', async () => {
		const outbox = await createOutbox({
			namespace: 'test.storage',
			databaseName: databaseName('normalize'),
			broadcast: false
		});
		const workspace = await outbox.createWorkspace();
		await outbox.stageWrites(workspace.id, [
			{
				action: 'put',
				collection,
				rkey: 'clean',
				record: {
					$type: collection,
					text: 'hello',
					removed: undefined,
					link: localUri({ collection, rkey: 'other' })
				}
			}
		]);
		expect(await outbox.getWrite(workspace.id, { collection, rkey: 'clean' })).toEqual({
			action: 'put',
			collection,
			rkey: 'clean',
			record: {
				$type: collection,
				text: 'hello',
				link: localUri({ collection, rkey: 'other' })
			}
		});
		await outbox.stageWrites(workspace.id, [
			{
				action: 'put',
				collection,
				rkey: 'create-only',
				record: { text: 'new' },
				swapRecord: null
			}
		]);
		expect(await outbox.getWrite(workspace.id, { collection, rkey: 'create-only' })).toMatchObject({
			swapRecord: null
		});

		await expect(
			outbox.stageWrites(workspace.id, [
				{ action: 'put', collection, rkey: 'float', record: { value: 1.5 } }
			])
		).rejects.toMatchObject({ code: 'invalid-record' });
		await expect(
			outbox.stageWrites(workspace.id, [
				{
					action: 'put',
					collection,
					rkey: 'placeholder',
					record: { owner: { $atprotoLocal: 'did', extra: true } }
				}
			])
		).rejects.toThrow(/Malformed local placeholder/);
		await expect(
			outbox.stageWrites(workspace.id, [
				{
					action: 'put',
					collection,
					rkey: 'blob',
					record: { value: new Blob(['raw']) }
				}
			])
		).rejects.toThrow(/addBlob/);
		await expect(
			outbox.stageWrites(workspace.id, [
				{
					action: 'put',
					collection,
					rkey: 'bad-cid',
					record: { text: 'hello' },
					swapRecord: 'not-a-cid'
				}
			])
		).rejects.toThrow(/Invalid swapRecord CID/);
		outbox.close();
	});

	it('freezes publication snapshots while the workspace keeps changing', async () => {
		const outbox = await createOutbox({
			namespace: 'test.storage',
			databaseName: databaseName('snapshot'),
			broadcast: false
		});
		const workspace = await outbox.createWorkspace();
		await outbox.stageWrites(workspace.id, [put('a', 'snapshot')]);
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		await outbox.replaceWrites(workspace.id, [put('a', 'newer')]);
		expect(attempt.workspaceRevision).not.toBe((await outbox.getWorkspace(workspace.id))?.revision);
		// The immutable value itself is exercised by the publication tests.
		outbox.close();
	});

	it('isolates subscriber failures from committed mutations and other listeners', async () => {
		const reportError = vi.fn();
		vi.stubGlobal('reportError', reportError);
		const outbox = await createOutbox({
			namespace: 'test.storage.events',
			databaseName: databaseName('listener-errors'),
			broadcast: false
		});
		const received = vi.fn();
		outbox.subscribe(() => {
			throw new Error('broken listener');
		});
		outbox.subscribe(received);
		await expect(outbox.createWorkspace({ id: 'committed' })).resolves.toMatchObject({
			id: 'committed'
		});
		expect(await outbox.getWorkspace('committed')).toBeDefined();
		expect(received).toHaveBeenCalledOnce();
		expect(reportError).toHaveBeenCalledOnce();
		outbox.close();
		vi.unstubAllGlobals();
	});

	it('broadcasts mutation events to another instance on the same origin', async () => {
		const name = databaseName('broadcast');
		const first = await createOutbox({ namespace: 'test.storage.events', databaseName: name });
		const second = await createOutbox({ namespace: 'test.storage.events', databaseName: name });
		const received = new Promise<string>((resolve, reject) => {
			const timeout = setTimeout(() => reject(new Error('Broadcast event timed out')), 2_000);
			const unsubscribe = second.subscribe((event) => {
				if (event.type !== 'workspace-changed') return;
				clearTimeout(timeout);
				unsubscribe();
				resolve(event.workspaceId);
			});
		});
		await first.createWorkspace({ id: 'shared' });
		await expect(received).resolves.toBe('shared');
		first.close();
		second.close();
	});

	it('collects assets only after no workspace or snapshot references them', async () => {
		const outbox = await createOutbox({
			namespace: 'test.storage',
			databaseName: databaseName('gc'),
			broadcast: false
		});
		const workspace = await outbox.createWorkspace();
		const image = await outbox.addBlob(new Blob(['asset'], { type: 'image/png' }));
		await outbox.stageWrites(workspace.id, [
			{ action: 'put', collection, rkey: 'a', record: { image } }
		]);
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		await outbox.removeWorkspace(workspace.id);
		expect(await outbox.collectGarbage()).toEqual({ deletedAssets: 0 });
		await outbox.removePublication(attempt.id);
		expect(await outbox.collectGarbage()).toEqual({ deletedAssets: 1 });
		expect(await outbox.hasBlob(image.key)).toBe(false);
		outbox.close();
	});
});
