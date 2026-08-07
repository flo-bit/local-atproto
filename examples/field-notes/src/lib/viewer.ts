import { isBlob } from '@atcute/lexicons/interfaces';
import type { Did } from '@atcute/lexicons';
import { NOTEBOOK_COLLECTION, NOTE_COLLECTION } from './model.js';

export interface ListedRecord {
	uri: string;
	cid: string;
	value: Record<string, unknown>;
}

export interface ViewedNote {
	uri: string;
	rkey: string;
	text: string;
	createdAt?: string;
	updatedAt?: string;
	imageUrl?: string;
	missing: boolean;
}

export interface ViewedNotebook {
	uri: string;
	rkey: string;
	cid: string;
	title: string;
	createdAt?: string;
	updatedAt?: string;
	notes: ViewedNote[];
}

export function assembleNotebooks(input: {
	did: Did;
	pds: string;
	notebooks: readonly ListedRecord[];
	notes: readonly ListedRecord[];
}): ViewedNotebook[] {
	const notes = new Map(
		input.notes
			.filter((record) => record.value.$type === NOTE_COLLECTION)
			.map((record) => [record.uri, record] as const)
	);
	return input.notebooks
		.filter((record) => record.value.$type === NOTEBOOK_COLLECTION)
		.map((record) => {
			const noteUris = Array.isArray(record.value.notes)
				? record.value.notes.filter((uri): uri is string => typeof uri === 'string')
				: [];
			return {
				uri: record.uri,
				rkey: rkeyFromUri(record.uri),
				cid: record.cid,
				title:
					typeof record.value.title === 'string' && record.value.title.trim()
						? record.value.title
						: 'Untitled field notes',
				...(stringField(record.value.createdAt) === undefined
					? {}
					: { createdAt: stringField(record.value.createdAt) }),
				...(stringField(record.value.updatedAt) === undefined
					? {}
					: { updatedAt: stringField(record.value.updatedAt) }),
				notes: noteUris.map((uri) => toViewedNote(uri, notes.get(uri), input.did, input.pds))
			};
		})
		.sort((left, right) => (right.updatedAt ?? '').localeCompare(left.updatedAt ?? ''));
}

function toViewedNote(
	uri: string,
	record: ListedRecord | undefined,
	did: Did,
	pds: string
): ViewedNote {
	if (!record) {
		return { uri, rkey: rkeyFromUri(uri), text: '', missing: true };
	}
	const image = record.value.image;
	return {
		uri,
		rkey: rkeyFromUri(uri),
		text: typeof record.value.text === 'string' ? record.value.text : '',
		...(stringField(record.value.createdAt) === undefined
			? {}
			: { createdAt: stringField(record.value.createdAt) }),
		...(stringField(record.value.updatedAt) === undefined
			? {}
			: { updatedAt: stringField(record.value.updatedAt) }),
		...(isBlob(image) ? { imageUrl: blobUrl(pds, did, image.ref.$link) } : {}),
		missing: false
	};
}

export function blobUrl(pds: string, did: Did, cid: string): string {
	const url = new URL('/xrpc/com.atproto.sync.getBlob', pds);
	url.searchParams.set('did', did);
	url.searchParams.set('cid', cid);
	return url.toString();
}

function rkeyFromUri(uri: string): string {
	const value = uri.slice(uri.lastIndexOf('/') + 1);
	try {
		return decodeURIComponent(value);
	} catch {
		return value;
	}
}

function stringField(value: unknown): string | undefined {
	return typeof value === 'string' ? value : undefined;
}
