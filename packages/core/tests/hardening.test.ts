import 'fake-indexeddb/auto';
import { openDB } from 'idb';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	createOutbox,
	OutboxError,
	type AtprotoOutbox,
	type RepoPublisher,
	type StagedPut
} from '../src/index.js';
import { OutboxStorage } from '../src/storage.js';
import { databaseName, DID, FakePublisher, OTHER_DID } from './helpers.js';

const collection = 'test.harden.note' as const;
const cid = `bafkrei${'a'.repeat(52)}`;
const otherCid = `bafkrei${'z'.repeat(52)}`;
const put = (rkey = 'one', text = 'hello'): StagedPut => ({
	action: 'put',
	collection,
	rkey,
	record: { $type: collection, text }
});
const opened: AtprotoOutbox[] = [];
async function setup(options: Parameters<typeof createOutbox>[0] = { namespace: 'test.harden' }) {
	const outbox = await createOutbox({
		databaseName: databaseName('harden'),
		broadcast: false,
		...options
	});
	opened.push(outbox);
	const workspace = await outbox.createWorkspace();
	await outbox.stageWrites(workspace.id, [put()]);
	return { outbox, workspace: (await outbox.getWorkspace(workspace.id))! };
}
afterEach(() => {
	vi.restoreAllMocks();
	for (const outbox of opened.splice(0)) outbox.close();
});

function gate() {
	let release!: () => void;
	return {
		promise: new Promise<void>((resolve) => {
			release = resolve;
		}),
		release: () => release()
	};
}

describe('publication consistency', () => {
	it('keeps abandoned attempts terminal across repeated publish calls', async () => {
		const { outbox, workspace } = await setup();
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		await outbox.abandonPublication(attempt.id);
		const publisher = new FakePublisher();
		for (let count = 0; count < 2; count++)
			await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({
				code: 'publisher-error'
			});
		expect((await outbox.getPublication(attempt.id))?.status).toBe('abandoned');
		expect(publisher.calls).toBe(0);
	});

	it('keeps target operations out of portable content', async () => {
		const { outbox, workspace } = await setup();
		const portable = await outbox.listWrites(workspace.id);
		const attempt = await outbox.createPublication(workspace.id, {
			targetDid: DID,
			writes: [
				{ ...put(), swapRecord: null },
				{ action: 'delete', collection, rkey: 'old', swapRecord: cid }
			]
		});
		expect(await outbox.listWrites(workspace.id)).toEqual(portable);
		expect(await outbox.listPublicationWrites(attempt.id)).toHaveLength(2);
		await expect(
			outbox.stageWrites(workspace.id, [{ action: 'delete', collection, rkey: 'old' }])
		).rejects.toMatchObject({ code: 'invalid-record' });
		await expect(
			outbox.stageWrites(workspace.id, [{ ...put(), swapRecord: cid }])
		).rejects.toMatchObject({ code: 'invalid-record' });
	});

	it('defaults to create-only publication and never silently overwrites a collision', async () => {
		const { outbox, workspace } = await setup();
		const publisher = new FakePublisher();
		publisher.records.set(JSON.stringify([collection, 'one']), {
			uri: `at://${DID}/${collection}/one`,
			cid,
			record: { text: 'someone else' }
		});
		expect(await outbox.previewPublication(workspace.id, { targetDid: DID })).toMatchObject({
			creates: 1,
			unconditionalPuts: 0
		});
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({ code: 'conflict' });
		expect((await publisher.getRecord({ collection, rkey: 'one' }))?.record.text).toBe(
			'someone else'
		);
	});

	it('does not let a validation hook transform the immutable materialized record', async () => {
		const { outbox, workspace } = await setup({
			namespace: 'test.harden',
			validateRecord: (record) => {
				record.text = 'modified by validator';
			}
		});
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const publisher = new FakePublisher();
		await outbox.publish(attempt.id, publisher);
		expect(publisher.puts[0]?.record.text).toBe('hello');
	});

	it('detects stale workspace saves and publication plans without changing data', async () => {
		const { outbox, workspace } = await setup();
		await outbox.replaceWrites(workspace.id, [put('one', 'new')], {
			expectedRevision: workspace.revision
		});
		await expect(
			outbox.replaceWrites(workspace.id, [put()], { expectedRevision: workspace.revision })
		).rejects.toMatchObject({ code: 'stale-workspace' });
		await expect(
			outbox.createPublication(workspace.id, {
				targetDid: DID,
				expectedRevision: workspace.revision
			})
		).rejects.toMatchObject({ code: 'stale-workspace' });
		expect(await outbox.listWrites(workspace.id)).toEqual([put('one', 'new')]);
		expect(await outbox.listPublications()).toEqual([]);
	});

	it('blocks a newer snapshot until explicit supersession, then refuses the old retry', async () => {
		const { outbox, workspace } = await setup();
		const old = await outbox.createPublication(workspace.id, { targetDid: DID });
		await outbox.replaceWrites(workspace.id, [put('one', 'new')]);
		await expect(outbox.createPublication(workspace.id, { targetDid: DID })).rejects.toMatchObject({
			code: 'unresolved-publication'
		});
		// A different DID is independent and gets no inherited preconditions.
		await outbox.createPublication(workspace.id, { targetDid: OTHER_DID });
		await outbox.abandonPublication(old.id);
		const newer = await outbox.createPublication(workspace.id, { targetDid: DID });
		const publisher = new FakePublisher();
		await outbox.publish(newer.id, publisher);
		await expect(outbox.retryPublication(old.id, publisher)).rejects.toMatchObject({
			code: 'publisher-error'
		});
		expect((await publisher.getRecord({ collection, rkey: 'one' }))?.record.text).toBe('new');
	});

	it('coordinates execution, abandonment and removal across instances', async () => {
		const { outbox, workspace } = await setup();
		const second = await createOutbox({
			namespace: outbox.namespace,
			databaseName: outbox.databaseName,
			broadcast: false
		});
		opened.push(second);
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const started = gate();
		const resume = gate();
		const publisher = new FakePublisher();
		const original = publisher.putRecord.bind(publisher);
		publisher.putRecord = async (input) => {
			started.release();
			await resume.promise;
			return original(input);
		};
		const running = outbox.publish(attempt.id, publisher);
		await started.promise;
		await expect(second.publish(attempt.id, publisher)).rejects.toMatchObject({ code: 'busy' });
		await expect(second.abandonPublication(attempt.id)).rejects.toMatchObject({ code: 'busy' });
		await expect(second.removePublication(attempt.id)).rejects.toMatchObject({ code: 'busy' });
		resume.release();
		await running;
		expect(publisher.puts).toHaveLength(1);
		expect((await outbox.getPublication(attempt.id))?.status).toBe('succeeded');
	});

	it('validates all records before any puts', async () => {
		const { outbox, workspace } = await setup({
			namespace: 'test.harden',
			validateRecord: (record) => {
				if (record.text === 'bad') throw Error('Invalid text');
			}
		});
		await outbox.replaceWrites(workspace.id, [put(), put('two', 'bad')]);
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const publisher = new FakePublisher();
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({
			code: 'invalid-record'
		});
		expect(publisher.calls).toBe(0);
	});

	it('reconciles a successful CAS whose response was lost without repeating it', async () => {
		const { outbox, workspace } = await setup();
		const publisher = new FakePublisher();
		publisher.records.set(JSON.stringify([collection, 'one']), {
			uri: `at://${DID}/${collection}/one`,
			cid,
			record: { text: 'before' }
		});
		const attempt = await outbox.createPublication(workspace.id, {
			targetDid: DID,
			writes: [{ ...put(), swapRecord: cid }]
		});
		const original = publisher.putRecord.bind(publisher);
		publisher.putRecord = async (input) => {
			await original(input);
			throw new OutboxError('network', 'response lost', { retryable: true });
		};
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		publisher.putRecord = original;
		const result = await outbox.retryPublication(attempt.id, publisher);
		expect(result.attempt.status).toBe('succeeded');
		expect(publisher.puts).toHaveLength(1);
		expect(result.puts).toHaveLength(1);
	});

	it('does not overwrite an intervening edit after an ambiguous unconditional put', async () => {
		const { outbox, workspace } = await setup();
		const publisher = new FakePublisher();
		const original = publisher.putRecord.bind(publisher);
		const attempt = await outbox.createPublication(workspace.id, {
			targetDid: DID,
			writes: [put()]
		});
		publisher.putRecord = async (input) => {
			await original(input);
			throw new OutboxError('network', 'response lost');
		};
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		publisher.putRecord = original;
		publisher.records.set(JSON.stringify([collection, 'one']), {
			uri: `at://${DID}/${collection}/one`,
			cid: otherCid,
			record: { text: 'someone else' }
		});
		await expect(outbox.retryPublication(attempt.id, publisher)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		await expect(outbox.abandonPublication(attempt.id)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		await expect(outbox.removePublication(attempt.id)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		expect(publisher.puts).toHaveLength(1);
		await outbox.abandonPublication(attempt.id, { acceptUncertainOutcome: true });
	});

	it('persists a stronger retry guard across reconcile-only and a later remote creation', async () => {
		const { outbox, workspace } = await setup();
		const attempt = await outbox.createPublication(workspace.id, {
			targetDid: DID,
			writes: [put()]
		});
		const publisher = new FakePublisher();
		publisher.failAt = 1;
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		publisher.clearFailure();
		await outbox.reconcilePublication(attempt.id, publisher);
		expect(await outbox.getPublicationProgress(attempt.id)).toMatchObject({
			completed: 0,
			total: 1
		});
		publisher.records.set(JSON.stringify([collection, 'one']), {
			uri: `at://${DID}/${collection}/one`,
			cid,
			record: { text: 'created elsewhere after reconciliation' }
		});
		await expect(outbox.retryPublication(attempt.id, publisher)).rejects.toMatchObject({
			code: 'conflict'
		});
		expect(publisher.puts).toHaveLength(0);
		expect((await publisher.getRecord({ collection, rkey: 'one' }))?.record.text).toBe(
			'created elsewhere after reconciliation'
		);
	});

	it('refuses blind retries without reconciliation capability', async () => {
		const { outbox, workspace } = await setup();
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const publisher: RepoPublisher = {
			did: DID,
			putRecord: vi.fn(async () => {
				throw new OutboxError('network', 'lost');
			}),
			uploadBlob: async () => {
				throw Error('unused');
			},
			deleteRecord: async () => {}
		};
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		await expect(outbox.retryPublication(attempt.id, publisher)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		expect(publisher.putRecord).toHaveBeenCalledOnce();
	});

	it('reconciles lost delete responses as completed deletions', async () => {
		const { outbox, workspace } = await setup();
		const publisher = new FakePublisher();
		const attempt = await outbox.createPublication(workspace.id, {
			targetDid: DID,
			writes: [{ action: 'delete', collection, rkey: 'one', swapRecord: cid }]
		});
		publisher.deleteRecord = async (input) => {
			publisher.deletes.push(input);
			throw new OutboxError('network', 'lost');
		};
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		const result = await outbox.retryPublication(attempt.id, publisher);
		expect(result.deletes).toEqual([{ collection, rkey: 'one' }]);
		expect(publisher.deletes).toHaveLength(1);
	});

	it('can reconcile without sending new mutations, then explicitly supersede', async () => {
		const { outbox, workspace } = await setup();
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const publisher = new FakePublisher();
		publisher.failAt = 1;
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		publisher.clearFailure();
		await outbox.reconcilePublication(attempt.id, publisher);
		expect(publisher.puts).toHaveLength(0);
		await outbox.abandonPublication(attempt.id);
		await outbox.createPublication(workspace.id, { targetDid: DID });
	});

	it('rejects syntactically valid publisher URIs for a different record or actor', async () => {
		const { outbox, workspace } = await setup();
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const publisher = new FakePublisher();
		publisher.putRecord = async () => ({ uri: `at://${OTHER_DID}/${collection}/one`, cid });
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		expect((await outbox.getPublicationResult(attempt.id)).puts).toEqual([]);
	});

	it('checkpoints an atomic publisher result in one transaction', async () => {
		const { outbox, workspace } = await setup();
		const attempt = await outbox.createPublication(workspace.id, {
			targetDid: DID,
			writes: [
				{ ...put(), swapRecord: null },
				{ action: 'delete', collection, rkey: 'old' }
			]
		});
		const publisher = new FakePublisher();
		const applyWrites = vi.fn(async () => [
			{ collection, rkey: 'one', uri: `at://${DID}/${collection}/one` as const, cid }
		]);
		const result = await outbox.publish(attempt.id, {
			...publisher,
			did: DID,
			putRecord: publisher.putRecord.bind(publisher),
			deleteRecord: publisher.deleteRecord.bind(publisher),
			uploadBlob: publisher.uploadBlob.bind(publisher),
			applyWrites
		});
		expect(applyWrites).toHaveBeenCalledOnce();
		expect(publisher.calls).toBe(0);
		expect(result.puts).toHaveLength(1);
		expect(result.deletes).toHaveLength(1);
	});

	it.each(['put', 'delete'] as const)(
		'recovers from a %s checkpoint write failure',
		async (kind) => {
			const { outbox, workspace } = await setup();
			const attempt = await outbox.createPublication(workspace.id, {
				targetDid: DID,
				writes: kind === 'put' ? [put()] : [{ action: 'delete', collection, rkey: 'one' }]
			});
			const publisher = new FakePublisher();
			const original = OutboxStorage.prototype.putCheckpoint;
			const spy = vi
				.spyOn(OutboxStorage.prototype, 'putCheckpoint')
				.mockImplementation(async function (this: OutboxStorage, ...args) {
					if (args[1] === kind) throw new DOMException('disk full', 'QuotaExceededError');
					return original.apply(this, args);
				});
			await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({
				code: 'indeterminate'
			});
			spy.mockRestore();
			await outbox.retryPublication(attempt.id, publisher);
			expect(publisher.calls).toBe(1);
		}
	);

	it('retains local assets after upload checkpoint failure and safely reuploads', async () => {
		const { outbox, workspace } = await setup();
		const image = await outbox.addBlob(new Blob(['png'], { type: 'image/png' }));
		const attempt = await outbox.createPublication(workspace.id, {
			targetDid: DID,
			writes: [{ ...put(), record: { image } }]
		});
		const publisher = new FakePublisher();
		const original = OutboxStorage.prototype.putCheckpoint;
		const spy = vi
			.spyOn(OutboxStorage.prototype, 'putCheckpoint')
			.mockImplementation(async function (this: OutboxStorage, ...args) {
				if (args[1] === 'blob') throw new DOMException('full', 'QuotaExceededError');
				return original.apply(this, args);
			});
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({ code: 'quota' });
		expect(await outbox.hasBlob(image.key)).toBe(true);
		expect(publisher.puts).toHaveLength(0);
		spy.mockRestore();
		await outbox.retryPublication(attempt.id, publisher);
		expect(publisher.uploads).toHaveLength(2);
		expect(publisher.puts).toHaveLength(1);
	});

	it('does not dispatch when intent persistence fails', async () => {
		const { outbox, workspace } = await setup();
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const publisher = new FakePublisher();
		vi.spyOn(OutboxStorage.prototype, 'putCheckpoints').mockRejectedValue(
			new DOMException('full', 'QuotaExceededError')
		);
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({ code: 'quota' });
		expect(publisher.calls).toBe(0);
	});

	it('does not repeat completed operations after final transaction failure', async () => {
		const { outbox, workspace } = await setup();
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const publisher = new FakePublisher();
		const spy = vi
			.spyOn(OutboxStorage.prototype, 'finishPublication')
			.mockRejectedValue(Error('storage temporarily unavailable'));
		await expect(outbox.publish(attempt.id, publisher)).rejects.toBeInstanceOf(OutboxError);
		spy.mockRestore();
		await outbox.retryPublication(attempt.id, publisher);
		expect(publisher.puts).toHaveLength(1);
	});

	it('reconciles cancellation after a remote write landed', async () => {
		const { outbox, workspace } = await setup();
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const publisher = new FakePublisher();
		const original = publisher.putRecord.bind(publisher);
		publisher.putRecord = async (input) => {
			await original(input);
			throw new DOMException('request aborted', 'AbortError');
		};
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		publisher.putRecord = original;
		await outbox.retryPublication(attempt.id, publisher);
		expect(publisher.puts).toHaveLength(1);
	});

	it('recovers a lost atomic response without issuing another batch', async () => {
		const { outbox, workspace } = await setup();
		const attempt = await outbox.createPublication(workspace.id, {
			targetDid: DID,
			writes: [put(), put('two')]
		});
		const publisher = new FakePublisher();
		const atomic: RepoPublisher = {
			did: DID,
			getRecord: publisher.getRecord.bind(publisher),
			putRecord: publisher.putRecord.bind(publisher),
			deleteRecord: publisher.deleteRecord.bind(publisher),
			uploadBlob: publisher.uploadBlob.bind(publisher),
			applyWrites: vi.fn(async () => {
				for (const write of [put(), put('two')])
					publisher.records.set(JSON.stringify([write.collection, write.rkey]), {
						uri: `at://${DID}/${write.collection}/${write.rkey}`,
						cid,
						record: write.record
					});
				throw new OutboxError('network', 'lost atomic response');
			})
		};
		await expect(outbox.publish(attempt.id, atomic)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		const result = await outbox.retryPublication(attempt.id, atomic);
		expect(atomic.applyWrites).toHaveBeenCalledOnce();
		expect(publisher.calls).toBe(0);
		expect(result.puts).toHaveLength(2);
	});

	it('falls back to sequential execution beyond the atomic operation limit', async () => {
		const { outbox, workspace } = await setup();
		const attempt = await outbox.createPublication(workspace.id, {
			targetDid: DID,
			writes: [put(), put('two')]
		});
		const publisher = new FakePublisher();
		const applyWrites = vi.fn();
		await outbox.publish(attempt.id, {
			did: DID,
			putRecord: publisher.putRecord.bind(publisher),
			deleteRecord: publisher.deleteRecord.bind(publisher),
			uploadBlob: publisher.uploadBlob.bind(publisher),
			applyWrites,
			maxAtomicWrites: 1
		});
		expect(applyWrites).not.toHaveBeenCalled();
		expect(publisher.puts).toHaveLength(2);
	});

	it('reports local quota errors without discarding saved content', async () => {
		const { outbox, workspace } = await setup();
		vi.spyOn(OutboxStorage.prototype, 'replaceWrites').mockRejectedValue(
			new DOMException('full', 'QuotaExceededError')
		);
		await expect(outbox.replaceWrites(workspace.id, [put('one', 'new')])).rejects.toMatchObject({
			code: 'quota'
		});
		expect(await outbox.listWrites(workspace.id)).toEqual([put()]);
	});

	it('keeps error recording durable when an adapter supplies uncloneable details', async () => {
		const { outbox, workspace } = await setup();
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const publisher = new FakePublisher();
		publisher.failure = new OutboxError('invalid-record', 'rejected', {
			details: { callback: () => {} }
		});
		publisher.failAt = 1;
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({
			code: 'invalid-record'
		});
		expect((await outbox.getPublication(attempt.id))?.error).toMatchObject({
			code: 'invalid-record'
		});
	});

	it('cannot downgrade success when final bookkeeping is read again', async () => {
		const { outbox, workspace } = await setup();
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const original = OutboxStorage.prototype.finishPublication;
		const spy = vi
			.spyOn(OutboxStorage.prototype, 'finishPublication')
			.mockImplementation(async function (this: OutboxStorage, ...args) {
				await original.apply(this, args);
				throw Error('lost local completion acknowledgement');
			});
		await expect(outbox.publish(attempt.id, new FakePublisher())).rejects.toBeInstanceOf(
			OutboxError
		);
		spy.mockRestore();
		expect((await outbox.getPublication(attempt.id))?.status).toBe('succeeded');
	});

	it('fences a suspended executor after its lease expires', async () => {
		let now = 1000;
		const { outbox, workspace } = await setup({ namespace: 'test.harden', now: () => now });
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const publisher = new FakePublisher();
		const original = publisher.putRecord.bind(publisher);
		publisher.putRecord = async (input) => {
			const result = await original(input);
			now += 31_000;
			return result;
		};
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		publisher.putRecord = original;
		await outbox.retryPublication(attempt.id, publisher);
		expect(publisher.puts).toHaveLength(1);
	});

	it('restores durable progress after reload', async () => {
		const { outbox, workspace } = await setup();
		await outbox.replaceWrites(workspace.id, [put(), put('two')]);
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const publisher = new FakePublisher();
		publisher.failAt = 2;
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		expect(await outbox.getPublicationProgress(attempt.id)).toMatchObject({
			completed: 1,
			total: 2
		});
		const restored = await createOutbox({
			namespace: outbox.namespace,
			databaseName: outbox.databaseName,
			broadcast: false
		});
		opened.push(restored);
		expect(await restored.getPublicationProgress(attempt.id)).toMatchObject({
			completed: 1,
			total: 2
		});
	});

	it('aborts before dispatch without changing prepared status', async () => {
		const { outbox, workspace } = await setup();
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const publisher = new FakePublisher();
		await expect(
			outbox.publish(attempt.id, publisher, { signal: AbortSignal.abort() })
		).rejects.toMatchObject({ code: 'aborted' });
		expect((await outbox.getPublication(attempt.id))?.status).toBe('prepared');
		expect(publisher.calls).toBe(0);
	});
});

describe('IndexedDB lifecycle', () => {
	it('creates the complete initial schema and reopens byte-backed content', async () => {
		const { outbox, workspace } = await setup();
		await outbox.stageWrites(workspace.id, [put()]);
		const image = await outbox.addBlob(new Blob(['photo'], { type: 'image/png' }));
		outbox.close();
		const reopened = await createOutbox({
			namespace: outbox.namespace,
			databaseName: outbox.databaseName,
			broadcast: false
		});
		opened.push(reopened);
		expect(await reopened.getWorkspace(workspace.id)).toMatchObject({ id: workspace.id });
		expect(await reopened.listWrites(workspace.id)).toEqual([put()]);
		expect(await (await reopened.getBlob(image.key))?.text()).toBe('photo');
		const inspection = await openDB(outbox.databaseName);
		expect(inspection.version).toBe(1);
		expect([...inspection.objectStoreNames]).toEqual([
			'assets',
			'attemptWrites',
			'attempts',
			'checkpoints',
			'leases',
			'workspaces',
			'writes'
		]);
		expect((await inspection.get('assets', [outbox.namespace, image.key])).blob).toBeInstanceOf(
			ArrayBuffer
		);
		inspection.close();
	});

	it('closes on a newer database version and refuses future versions without erasing them', async () => {
		const { outbox, workspace } = await setup();
		const events = vi.fn();
		outbox.subscribe(events);
		const future = await openDB(outbox.databaseName, 2);
		expect(events).toHaveBeenCalledWith({ type: 'storage-closed' });
		future.close();
		await expect(
			createOutbox({
				namespace: outbox.namespace,
				databaseName: outbox.databaseName,
				broadcast: false
			})
		).rejects.toMatchObject({ code: 'storage-error' });
		const inspection = await openDB(outbox.databaseName);
		expect(await inspection.get('workspaces', [outbox.namespace, workspace.id])).toBeDefined();
		inspection.close();
	});
});
