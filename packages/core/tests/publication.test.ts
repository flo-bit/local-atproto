import 'fake-indexeddb/auto';
import { describe, expect, it, vi } from 'vitest';
import { createOutbox, localDid, localUri, OutboxError, type StagedWrite } from '../src/index.js';
import { databaseName, DID, FakePublisher, OTHER_DID } from './helpers.js';

const notebookCollection = 'test.publish.notebook' as const;
const noteCollection = 'test.publish.note' as const;

function notebook(title: string, noteRkey: string): StagedWrite {
	return {
		action: 'put',
		collection: notebookCollection,
		rkey: 'main',
		record: {
			$type: notebookCollection,
			title,
			owner: localDid(),
			notes: [localUri({ collection: noteCollection, rkey: noteRkey })]
		}
	};
}

describe('publication', () => {
	it('uploads blobs, materializes refs, then performs puts and deletes', async () => {
		const outbox = await createOutbox({
			namespace: 'test.publish',
			databaseName: databaseName('complete'),
			broadcast: false
		});
		const workspace = await outbox.createWorkspace();
		const image = await outbox.addBlob(new Blob(['photo'], { type: 'image/png' }));
		await outbox.replaceWrites(workspace.id, [
			notebook('Field notes', 'note-1'),
			{
				action: 'put',
				collection: noteCollection,
				rkey: 'note-1',
				record: {
					$type: noteCollection,
					notebook: localUri({ collection: notebookCollection, rkey: 'main' }),
					image,
					text: 'hello'
				}
			}
		]);
		const attempt = await outbox.createPublication(workspace.id, {
			targetDid: DID,
			writes: [
				...(await outbox.listWrites(workspace.id)),
				{ action: 'delete', collection: noteCollection, rkey: 'old-note' }
			]
		});
		const publisher = new FakePublisher();
		const progress = vi.fn();

		const result = await outbox.publish(attempt.id, publisher, { onProgress: progress });

		expect(publisher.uploads).toHaveLength(1);
		expect(publisher.puts).toHaveLength(2);
		expect(publisher.deletes).toEqual([
			expect.objectContaining({ collection: noteCollection, rkey: 'old-note' })
		]);
		expect(publisher.puts[0]?.record).toMatchObject({
			owner: DID,
			notes: [`at://${DID}/${noteCollection}/note-1`]
		});
		expect(publisher.puts[1]?.record).toMatchObject({
			notebook: `at://${DID}/${notebookCollection}/main`,
			image: {
				$type: 'blob',
				ref: { $link: `bafkrei${'a'.repeat(52)}` }
			}
		});
		expect(result.attempt.status).toBe('succeeded');
		expect(result.puts).toHaveLength(2);
		expect(result.deletes).toEqual([{ collection: noteCollection, rkey: 'old-note' }]);
		expect(progress).toHaveBeenLastCalledWith(
			expect.objectContaining({ phase: 'complete', completed: 4, total: 4 })
		);
		expect((await outbox.getWorkspace(workspace.id))?.lastPublishedAt).toBeTypeOf('number');

		// Publishing a successful attempt again is a read, not another network operation.
		await outbox.publish(attempt.id, publisher);
		expect(publisher.calls).toBe(4);
		outbox.close();
	});

	it('does not abandon durable history after publication succeeds', async () => {
		const outbox = await createOutbox({
			namespace: 'test.publish',
			databaseName: databaseName('abandon-succeeded'),
			broadcast: false
		});
		const workspace = await outbox.createWorkspace();
		await outbox.stageWrites(workspace.id, [notebook('published', 'one')]);
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		await outbox.publish(attempt.id, new FakePublisher());
		await expect(outbox.abandonPublication(attempt.id)).rejects.toMatchObject({
			code: 'publisher-error'
		});
		expect(await outbox.getPublication(attempt.id)).toMatchObject({ status: 'succeeded' });
		outbox.close();
	});

	it('publishes the frozen snapshot instead of newer workspace edits', async () => {
		const outbox = await createOutbox({
			namespace: 'test.publish',
			databaseName: databaseName('frozen'),
			broadcast: false
		});
		const workspace = await outbox.createWorkspace();
		await outbox.replaceWrites(workspace.id, [notebook('snapshot', 'one')]);
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		await outbox.replaceWrites(workspace.id, [notebook('newer', 'two')]);
		const publisher = new FakePublisher();
		await outbox.publish(attempt.id, publisher);
		expect(publisher.puts[0]?.record).toMatchObject({ title: 'snapshot' });
		expect(await outbox.listWrites(workspace.id)).toEqual([notebook('newer', 'two')]);
		outbox.close();
	});

	it('will not publish to a different account than the confirmed target', async () => {
		const outbox = await createOutbox({
			namespace: 'test.publish',
			databaseName: databaseName('account'),
			broadcast: false
		});
		const workspace = await outbox.createWorkspace();
		await outbox.stageWrites(workspace.id, [notebook('private', 'one')]);
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const wrongPublisher = new FakePublisher(OTHER_DID);
		await expect(outbox.publish(attempt.id, wrongPublisher)).rejects.toMatchObject({
			code: 'wrong-account'
		});
		expect(wrongPublisher.calls).toBe(0);
		expect(await outbox.getPublication(attempt.id)).toMatchObject({
			status: 'prepared'
		});
		outbox.close();
	});

	it('resumes from durable checkpoints after a network failure', async () => {
		const name = databaseName('retry');
		const first = await createOutbox({
			namespace: 'test.publish',
			databaseName: name,
			broadcast: false
		});
		const workspace = await first.createWorkspace();
		const image = await first.addBlob(new Blob(['photo'], { type: 'image/png' }));
		await first.stageWrites(workspace.id, [
			{
				action: 'put',
				collection: noteCollection,
				rkey: 'one',
				record: { $type: noteCollection, image }
			}
		]);
		const attempt = await first.createPublication(workspace.id, { targetDid: DID });
		const publisher = new FakePublisher();
		publisher.failAt = 2; // Blob succeeds and the first put fails.
		await expect(first.publish(attempt.id, publisher)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		expect(publisher.uploads).toHaveLength(1);
		expect(publisher.puts).toHaveLength(0);
		first.close();

		const restored = await createOutbox({
			namespace: 'test.publish',
			databaseName: name,
			broadcast: false
		});
		publisher.clearFailure();
		const result = await restored.retryPublication(attempt.id, publisher);
		expect(result.attempt.status).toBe('succeeded');
		expect(publisher.uploads).toHaveLength(1); // Checkpoint prevented a second upload.
		expect(publisher.puts).toHaveLength(1);
		restored.close();
	});

	it('classifies publisher conflicts and retains completed work', async () => {
		const outbox = await createOutbox({
			namespace: 'test.publish',
			databaseName: databaseName('conflict'),
			broadcast: false
		});
		const workspace = await outbox.createWorkspace();
		await outbox.stageWrites(workspace.id, [notebook('conflict', 'one')]);
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const publisher = new FakePublisher();
		publisher.failAt = 1;
		publisher.failure = new OutboxError('conflict', 'CID changed');
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({ code: 'conflict' });
		expect(await outbox.getPublication(attempt.id)).toMatchObject({
			status: 'conflict',
			error: { code: 'conflict', retryable: false }
		});
		outbox.close();
	});

	it('rejects malformed URI/CID results from custom publishers', async () => {
		const outbox = await createOutbox({
			namespace: 'test.publish',
			databaseName: databaseName('publisher-result'),
			broadcast: false
		});
		const workspace = await outbox.createWorkspace();
		await outbox.stageWrites(workspace.id, [notebook('invalid publisher', 'one')]);
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const publisher = new FakePublisher();
		publisher.putRecord = async () => ({ uri: 'not-an-at-uri', cid: 'not-a-cid' });
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({
			code: 'indeterminate'
		});
		expect((await outbox.getPublicationResult(attempt.id)).puts).toEqual([]);
		outbox.close();
	});

	it('runs final record validation before the publisher', async () => {
		const validate = vi.fn((record: Record<string, unknown>) => {
			if (record.title === 'invalid') {
				throw new Error('Invalid title');
			}
		});
		const outbox = await createOutbox({
			namespace: 'test.publish',
			databaseName: databaseName('validate'),
			broadcast: false,
			validateRecord: validate
		});
		const workspace = await outbox.createWorkspace();
		await outbox.stageWrites(workspace.id, [notebook('invalid', 'one')]);
		const attempt = await outbox.createPublication(workspace.id, { targetDid: DID });
		const publisher = new FakePublisher();
		await expect(outbox.publish(attempt.id, publisher)).rejects.toMatchObject({
			code: 'invalid-record'
		});
		expect(validate).toHaveBeenCalledOnce();
		expect(publisher.calls).toBe(0);
		outbox.close();
	});
});
