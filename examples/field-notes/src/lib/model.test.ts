import { describe, expect, it, vi } from 'vitest';
import type { AtprotoOutbox, PublicationAttempt, PublicationResult } from 'local-atproto';
import {
	NOTEBOOK_COLLECTION,
	NOTE_COLLECTION,
	baselineFromResult,
	createNote,
	latestBaseline,
	planWrites,
	restoreDraft,
	resumablePublication,
	touchDraft,
	touchNote,
	type NotebookDraft,
	type PublishedBaseline
} from './model.js';

const createdAt = new Date('2026-01-01T00:00:00.000Z');
const notebookCid = `bafkrei${'a'.repeat(52)}`;
const noteCid = `bafkrei${'b'.repeat(52)}`;
const removedCid = `bafkrei${'c'.repeat(52)}`;

function draft(): NotebookDraft {
	const note = createNote(createdAt);
	return {
		id: 'notebook',
		title: 'Coast walk',
		createdAt: createdAt.toISOString(),
		updatedAt: createdAt.toISOString(),
		notes: [{ ...note, id: 'note-one', text: 'Windy.' }]
	};
}

describe('Field Notes record planner', () => {
	it('plans linked, actor-neutral notebook and note records', () => {
		const writes = planWrites(draft());
		expect(writes).toHaveLength(2);
		expect(writes[1]).toMatchObject({
			action: 'put',
			collection: NOTEBOOK_COLLECTION,
			rkey: 'notebook',
			record: {
				owner: { $atprotoLocal: 'did' },
				notes: [{ $atprotoLocal: 'uri', collection: NOTE_COLLECTION, rkey: 'note-one' }]
			}
		});
		expect(writes[0]).toMatchObject({
			action: 'put',
			collection: NOTE_COLLECTION,
			rkey: 'note-one',
			record: {
				notebook: {
					$atprotoLocal: 'uri',
					collection: NOTEBOOK_COLLECTION,
					rkey: 'notebook'
				}
			}
		});
	});

	it('restores editor state from staged records', () => {
		const original = draft();
		const restored = restoreDraft(planWrites(original));
		expect(restored).toEqual(original);
	});

	it('uses baseline CIDs for updates and deleted published notes', () => {
		const baseline: PublishedBaseline = {
			targetDid: 'did:plc:alice',
			records: new Map([
				[JSON.stringify([NOTEBOOK_COLLECTION, 'notebook']), notebookCid],
				[JSON.stringify([NOTE_COLLECTION, 'note-one']), noteCid],
				[JSON.stringify([NOTE_COLLECTION, 'removed']), removedCid]
			])
		};
		const writes = planWrites(draft(), baseline, 'did:plc:alice');
		expect(writes[0]).toMatchObject({ swapRecord: noteCid });
		expect(writes[1]).toMatchObject({ swapRecord: notebookCid });
		expect(writes[2]).toEqual({
			action: 'delete',
			collection: NOTE_COLLECTION,
			rkey: 'removed',
			swapRecord: removedCid
		});
	});

	it('does not carry another repo’s CIDs or deletes into a publication plan', () => {
		const baseline: PublishedBaseline = {
			targetDid: 'did:plc:alice',
			records: new Map([
				[JSON.stringify([NOTEBOOK_COLLECTION, 'notebook']), notebookCid],
				[JSON.stringify([NOTE_COLLECTION, 'removed']), removedCid]
			])
		};
		const writes = planWrites(draft(), baseline, 'did:plc:bob');
		expect(writes).toHaveLength(2);
		expect(writes.every((write) => write.swapRecord === null)).toBe(true);
	});

	it('derives a complete next baseline from publication results', () => {
		const result = {
			attempt: {
				id: 'attempt',
				workspaceId: 'workspace',
				workspaceRevision: 1,
				targetDid: 'did:plc:alice',
				status: 'succeeded',
				createdAt: 1,
				updatedAt: 2
			},
			puts: [
				{
					collection: NOTEBOOK_COLLECTION,
					rkey: 'notebook',
					uri: `at://did:plc:alice/${NOTEBOOK_COLLECTION}/notebook`,
					cid: notebookCid
				}
			],
			deletes: [],
			blobs: []
		} satisfies PublicationResult;
		const baseline = baselineFromResult(result);
		expect(baseline.targetDid).toBe('did:plc:alice');
		expect(baseline.records.get(JSON.stringify([NOTEBOOK_COLLECTION, 'notebook']))).toBe(
			notebookCid
		);
	});

	it('recognizes durable attempts that can be resumed after reload', () => {
		const attempt = (status: PublicationAttempt['status']): PublicationAttempt => ({
			id: status,
			workspaceId: 'workspace',
			workspaceRevision: 1,
			targetDid: 'did:plc:alice',
			status,
			createdAt: 1,
			updatedAt: 1
		});
		expect(
			resumablePublication([attempt('succeeded'), attempt('abandoned'), attempt('publishing')])
				?.status
		).toBe('publishing');
		expect(resumablePublication([attempt('succeeded'), attempt('abandoned')])).toBeUndefined();
	});

	it('loads baselines only for the confirmed target repo', async () => {
		const listPublications = vi.fn().mockResolvedValue([]);
		const outbox = { listPublications } as unknown as AtprotoOutbox;
		await latestBaseline(outbox, 'workspace', 'did:plc:bob');
		expect(listPublications).toHaveBeenCalledWith({
			workspaceId: 'workspace',
			targetDid: 'did:plc:bob'
		});
	});

	it('keeps partial and abandoned remote effects in the next baseline', async () => {
		const attempts = [
			{ id: 'first', createdAt: 1, updatedAt: 2 },
			{ id: 'partial', createdAt: 3, updatedAt: 4 }
		];
		const outbox = {
			listPublications: vi.fn().mockResolvedValue(attempts),
			listPublicationWrites: vi.fn().mockResolvedValue([]),
			getPublicationResult: vi.fn(async (id: string) =>
				id === 'first'
					? { puts: [{ collection: NOTE_COLLECTION, rkey: 'old', cid: noteCid }], deletes: [] }
					: {
							puts: [{ collection: NOTE_COLLECTION, rkey: 'new', cid: notebookCid }],
							deletes: [{ collection: NOTE_COLLECTION, rkey: 'old' }]
						}
			)
		} as unknown as AtprotoOutbox;
		const baseline = await latestBaseline(outbox, 'workspace', 'did:plc:alice');
		expect(baseline?.records.has(JSON.stringify([NOTE_COLLECTION, 'old']))).toBe(false);
		expect(baseline?.records.get(JSON.stringify([NOTE_COLLECTION, 'new']))).toBe(notebookCid);
	});

	it('requires an explicit decision before adopting unexpected existing records', async () => {
		const outbox = {
			listPublications: vi.fn().mockResolvedValue([]),
			listWrites: vi.fn().mockResolvedValue(planWrites(draft()))
		} as unknown as AtprotoOutbox;
		const publisher = {
			did: 'did:plc:alice',
			getRecord: vi.fn(async () => ({ cid: notebookCid }))
		} as unknown as import('local-atproto').RepoPublisher;
		await expect(latestBaseline(outbox, 'workspace', 'did:plc:alice', publisher)).rejects.toThrow(
			/already exists/
		);
		const baseline = await latestBaseline(outbox, 'workspace', 'did:plc:alice', publisher, true);
		expect(baseline?.records.size).toBe(2);
	});

	it('updates timestamps explicitly rather than during publication', () => {
		const value = draft();
		touchDraft(value, new Date('2026-02-01T00:00:00.000Z'));
		touchNote(value.notes[0]!, new Date('2026-02-02T00:00:00.000Z'));
		expect(value.updatedAt).toBe('2026-02-01T00:00:00.000Z');
		expect(value.notes[0]?.updatedAt).toBe('2026-02-02T00:00:00.000Z');
	});
});
