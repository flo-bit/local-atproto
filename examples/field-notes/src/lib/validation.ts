import { isBlob } from '@atcute/lexicons/interfaces';
import { isCanonicalResourceUri, isDatetime, isDid } from '@atcute/lexicons/syntax';
import { NOTEBOOK_COLLECTION, NOTE_COLLECTION, type NotebookDraft } from './model.js';

const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });

function text(value: unknown, name: string, graphemes: number, bytes: number): void {
	if (
		typeof value !== 'string' ||
		new TextEncoder().encode(value).length > bytes ||
		[...segmenter.segment(value)].length > graphemes
	)
		throw new Error(
			`${name} exceeds its lexicon limits (${graphemes} characters, ${bytes} UTF-8 bytes)`
		);
}
function timestamp(value: unknown): void {
	if (!isDatetime(value)) throw new Error('Invalid record timestamp');
}
export function validateDraft(draft: NotebookDraft): void {
	text(draft.title.trim() || 'Untitled field notes', 'Notebook title', 120, 1000);
	if (draft.notes.length > 200) throw new Error('A notebook can contain at most 200 notes');
	for (const note of draft.notes) {
		text(note.text, 'Note text', 2000, 20000);
		if (note.image && (!IMAGE_TYPES.includes(note.image.mimeType) || note.image.size > 10_000_000))
			throw new Error('Unsupported image type or image larger than 10 MB');
	}
}
export function validateFieldNotesRecord(record: Record<string, unknown>): void {
	timestamp(record.createdAt);
	timestamp(record.updatedAt);
	if (record.$type === NOTEBOOK_COLLECTION) {
		text(record.title, 'Notebook title', 120, 1000);
		if (
			!isDid(record.owner) ||
			!Array.isArray(record.notes) ||
			record.notes.length > 200 ||
			!record.notes.every(isCanonicalResourceUri)
		)
			throw new Error('Invalid notebook owner or note references');
	} else if (record.$type === NOTE_COLLECTION) {
		text(record.text, 'Note text', 2000, 20000);
		if (!isCanonicalResourceUri(record.notebook)) throw new Error('Invalid notebook reference');
		if (
			record.image !== undefined &&
			(!isBlob(record.image) ||
				!IMAGE_TYPES.includes(record.image.mimeType) ||
				record.image.size > 10_000_000)
		)
			throw new Error('Invalid image');
	} else throw new Error('Unknown Field Notes record type');
}
