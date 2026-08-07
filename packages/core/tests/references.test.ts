import 'fake-indexeddb/auto';
import { describe, expect, expectTypeOf, it } from 'vitest';
import type { Blob as AtprotoBlob } from '@atcute/lexicons';
import {
	createOutbox,
	localDid,
	localUri,
	materializeRecord,
	type LocalRecord,
	type StagedPut
} from '../src/index.js';
import { databaseName, DID } from './helpers.js';

describe('local values', () => {
	it('materializes DID, URI, and blob placeholders without mutating the source', async () => {
		const outbox = await createOutbox({
			namespace: 'test.references',
			databaseName: databaseName('references'),
			broadcast: false
		});
		const localBlob = await outbox.addBlob(new Blob(['image'], { type: 'image/png' }));
		const source = {
			$type: 'test.references.note',
			owner: localDid(),
			notebook: localUri({ collection: 'test.references.notebook', rkey: 'main' }),
			image: localBlob,
			nested: [localUri({ collection: 'test.references.note', rkey: 'second' })]
		};
		const uploaded: AtprotoBlob = {
			$type: 'blob',
			ref: { $link: 'bafk-image' },
			mimeType: 'image/png',
			size: 5
		};

		const result = materializeRecord(source, {
			targetDid: DID,
			blobs: new Map([[localBlob.key, uploaded]])
		});

		expect(result).toEqual({
			$type: 'test.references.note',
			owner: DID,
			notebook: `at://${DID}/test.references.notebook/main`,
			image: uploaded,
			nested: [`at://${DID}/test.references.note/second`]
		});
		expect(source.image).toBe(localBlob);
		expect(source.owner).toEqual({ $atprotoLocal: 'did' });
		outbox.close();
	});

	it('provides a useful LocalRecord type for generated lexicon shapes', () => {
		interface NoteRecord {
			$type: 'test.references.note';
			owner: string;
			image?: AtprotoBlob;
		}
		const value = {
			$type: 'test.references.note' as const,
			owner: localDid(),
			image: {
				$atprotoLocal: 'blob' as const,
				key: `sha256:${'a'.repeat(64)}` as const,
				mimeType: 'image/png',
				size: 10
			}
		} satisfies LocalRecord<NoteRecord>;
		expectTypeOf(value).toMatchTypeOf<LocalRecord<NoteRecord>>();
		const staged: StagedPut = {
			action: 'put',
			collection: 'test.references.note',
			rkey: 'typed',
			record: value
		};
		expectTypeOf(staged.record).toEqualTypeOf<Record<string, unknown>>();
	});

	it('reports a missing uploaded blob during materialization', () => {
		const key = `sha256:${'a'.repeat(64)}` as const;
		expect(() =>
			materializeRecord(
				{
					image: { $atprotoLocal: 'blob', key, mimeType: 'image/png', size: 1 }
				},
				{ targetDid: DID }
			)
		).toThrow(/No uploaded blob/);
	});
});
