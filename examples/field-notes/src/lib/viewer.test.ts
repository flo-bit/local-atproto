import { describe, expect, it } from 'vitest';
import { NOTEBOOK_COLLECTION, NOTE_COLLECTION } from './model.js';
import { assembleNotebooks, blobUrl, type ListedRecord } from './viewer.js';

const did = 'did:plc:alice';
const pds = 'https://pds.example';
const imageCid = `bafkrei${'a'.repeat(52)}`;

function listed(uri: string, value: Record<string, unknown>): ListedRecord {
	return { uri, cid: `bafkrei${'b'.repeat(52)}`, value };
}

describe('remote notebook viewer', () => {
	it('assembles notebooks in declared note order with direct PDS image URLs', () => {
		const firstUri = `at://${did}/${NOTE_COLLECTION}/first`;
		const secondUri = `at://${did}/${NOTE_COLLECTION}/second`;
		const notebooks = assembleNotebooks({
			did,
			pds,
			notebooks: [
				listed(`at://${did}/${NOTEBOOK_COLLECTION}/main`, {
					$type: NOTEBOOK_COLLECTION,
					title: 'Coast walk',
					notes: [secondUri, firstUri],
					updatedAt: '2026-08-07T10:00:00.000Z'
				})
			],
			notes: [
				listed(firstUri, { $type: NOTE_COLLECTION, text: 'First' }),
				listed(secondUri, {
					$type: NOTE_COLLECTION,
					text: 'Second',
					image: {
						$type: 'blob',
						ref: { $link: imageCid },
						mimeType: 'image/jpeg',
						size: 12
					}
				})
			]
		});
		expect(notebooks).toHaveLength(1);
		expect(notebooks[0]?.notes.map((note) => note.text)).toEqual(['Second', 'First']);
		expect(notebooks[0]?.notes[0]?.imageUrl).toBe(
			`${pds}/xrpc/com.atproto.sync.getBlob?did=did%3Aplc%3Aalice&cid=${imageCid}`
		);
	});

	it('keeps missing references visible and ignores unrelated record types', () => {
		const missing = `at://${did}/${NOTE_COLLECTION}/missing`;
		const notebooks = assembleNotebooks({
			did,
			pds,
			notebooks: [
				listed(`at://${did}/${NOTEBOOK_COLLECTION}/main`, {
					$type: NOTEBOOK_COLLECTION,
					title: '',
					notes: [missing]
				}),
				listed(`at://${did}/other.collection/ignored`, { $type: 'other.collection' })
			],
			notes: []
		});
		expect(notebooks).toHaveLength(1);
		expect(notebooks[0]).toMatchObject({ title: 'Untitled field notes' });
		expect(notebooks[0]?.notes[0]).toMatchObject({ rkey: 'missing', missing: true });
	});

	it('creates an encoded public blob URL', () => {
		expect(blobUrl('https://pds.example/base', did, imageCid)).toBe(
			`${pds}/xrpc/com.atproto.sync.getBlob?did=did%3Aplc%3Aalice&cid=${imageCid}`
		);
	});
});
