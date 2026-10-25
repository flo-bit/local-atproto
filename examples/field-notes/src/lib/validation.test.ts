import { describe, expect, it } from 'vitest';
import { createNotebook, createNote, NOTE_COLLECTION } from './model.js';
import { validateDraft, validateFieldNotesRecord } from './validation.js';

describe('Field Notes lexicon validation', () => {
	it('validates actor-neutral drafts before authentication without changing them', () => {
		const draft = createNotebook();
		draft.notes.push(createNote());
		const before = structuredClone(draft);
		validateDraft(draft);
		expect(draft).toEqual(before);
	});
	it('uses grapheme limits rather than UTF-16 code-unit counts', () => {
		const draft = createNotebook();
		draft.title = '🌿'.repeat(120);
		expect(() => validateDraft(draft)).not.toThrow();
		draft.title += '🌿';
		expect(() => validateDraft(draft)).toThrow(/Notebook title/);
	});
	it('rejects too many notes and unsupported images', () => {
		const draft = createNotebook();
		draft.notes = Array.from({ length: 201 }, () => createNote());
		expect(() => validateDraft(draft)).toThrow(/200 notes/);
		draft.notes = [createNote()];
		draft.notes[0]!.image = {
			$atprotoLocal: 'blob',
			key: `sha256:${'0'.repeat(64)}`,
			mimeType: 'image/heic',
			size: 12
		};
		expect(() => validateDraft(draft)).toThrow(/image/);
	});
	it('rejects deterministic errors in final records', () => {
		const record = {
			$type: NOTE_COLLECTION,
			notebook: 'not-an-at-uri',
			text: 'note',
			createdAt: new Date().toISOString(),
			updatedAt: new Date().toISOString()
		};
		expect(() => validateFieldNotesRecord(record)).toThrow(/reference/);
		record.notebook = 'at://did:plc:alice/dev.flo-bit.fieldNotesNotebook/one';
		record.text = 'x'.repeat(2001);
		expect(() => validateFieldNotesRecord(record)).toThrow(/Note text/);
	});
});
