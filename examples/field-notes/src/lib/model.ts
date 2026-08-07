import * as TID from '@atcute/tid';
import type { Blob as AtprotoBlob, Cid, Did } from '@atcute/lexicons';
import {
	isLocalBlobRef,
	isLocalUriRef,
	localDid,
	localUri,
	type AtprotoOutbox,
	type LocalBlobRef,
	type LocalRecord,
	type PublicationAttempt,
	type PublicationResult,
	type StagedWrite
} from 'atproto-record-outbox';

export const NOTEBOOK_COLLECTION = 'dev.flo-bit.fieldNotesNotebook' as const;
export const NOTE_COLLECTION = 'dev.flo-bit.fieldNotesNote' as const;

export interface NotebookRecord {
	$type: typeof NOTEBOOK_COLLECTION;
	title: string;
	owner: Did;
	notes: string[];
	createdAt: string;
	updatedAt: string;
}

export interface NoteRecord {
	$type: typeof NOTE_COLLECTION;
	notebook: string;
	text: string;
	image?: AtprotoBlob;
	createdAt: string;
	updatedAt: string;
}

export interface NoteDraft {
	id: string;
	text: string;
	image?: LocalBlobRef;
	createdAt: string;
	updatedAt: string;
}

export interface NotebookDraft {
	id: string;
	title: string;
	notes: NoteDraft[];
	createdAt: string;
	updatedAt: string;
}

export interface PublishedBaseline {
	targetDid: Did;
	records: Map<string, Cid>;
}

export function createNotebook(now = new Date()): NotebookDraft {
	const timestamp = now.toISOString();
	return {
		id: TID.now(),
		title: 'Untitled field notes',
		notes: [],
		createdAt: timestamp,
		updatedAt: timestamp
	};
}

export function createNote(now = new Date()): NoteDraft {
	const timestamp = now.toISOString();
	return {
		id: TID.now(),
		text: '',
		createdAt: timestamp,
		updatedAt: timestamp
	};
}

export function planWrites(
	draft: NotebookDraft,
	baseline?: PublishedBaseline,
	targetDid?: Did
): StagedWrite[] {
	const applicableBaseline = baseline?.targetDid === targetDid ? baseline : undefined;
	const root: LocalRecord<NotebookRecord> = {
		$type: NOTEBOOK_COLLECTION,
		title: draft.title.trim() || 'Untitled field notes',
		owner: localDid(),
		notes: draft.notes.map((note) => localUri({ collection: NOTE_COLLECTION, rkey: note.id })),
		createdAt: draft.createdAt,
		updatedAt: draft.updatedAt
	};
	const writes: StagedWrite[] = [];
	for (const note of draft.notes) {
		const record: LocalRecord<NoteRecord> = {
			$type: NOTE_COLLECTION,
			notebook: localUri({ collection: NOTEBOOK_COLLECTION, rkey: draft.id }),
			text: note.text,
			createdAt: note.createdAt,
			updatedAt: note.updatedAt
		};
		if (note.image) record.image = note.image;
		writes.push(
			put(
				NOTE_COLLECTION,
				note.id,
				record,
				baselineCid(applicableBaseline, NOTE_COLLECTION, note.id)
			)
		);
	}
	// Publish the root last so a partially completed first publication does not
	// advertise note URIs before their records exist.
	writes.push(
		put(
			NOTEBOOK_COLLECTION,
			draft.id,
			root,
			baselineCid(applicableBaseline, NOTEBOOK_COLLECTION, draft.id)
		)
	);

	if (applicableBaseline) {
		const current = new Set(writes.map((write) => keyOf(write.collection, write.rkey)));
		for (const [key, cid] of applicableBaseline.records) {
			if (current.has(key)) continue;
			const parsed = parseKey(key);
			if (!parsed) continue;
			writes.push({
				action: 'delete',
				collection: parsed.collection,
				rkey: parsed.rkey,
				swapRecord: cid
			});
		}
	}
	return writes;
}

export function restoreDraft(writes: readonly StagedWrite[]): NotebookDraft | undefined {
	const rootWrite = writes.find(
		(write) => write.action === 'put' && write.collection === NOTEBOOK_COLLECTION
	);
	if (!rootWrite || rootWrite.action !== 'put') return undefined;
	const record = rootWrite.record;
	const noteWrites = new Map(
		writes
			.filter((write) => write.action === 'put' && write.collection === NOTE_COLLECTION)
			.map((write) => [write.rkey, write] as const)
	);
	const orderedIds = Array.isArray(record.notes)
		? record.notes
				.map((value) => (isLocalUriRef(value) ? value.rkey : undefined))
				.filter((value): value is string => value !== undefined)
		: [...noteWrites.keys()];
	const notes: NoteDraft[] = [];
	for (const id of orderedIds) {
		const write = noteWrites.get(id);
		if (!write || write.action !== 'put') continue;
		const note = write.record;
		const restored: NoteDraft = {
			id,
			text: typeof note.text === 'string' ? note.text : '',
			createdAt: stringOrNow(note.createdAt),
			updatedAt: stringOrNow(note.updatedAt)
		};
		if (isLocalBlobRef(note.image)) restored.image = note.image;
		notes.push(restored);
	}
	return {
		id: rootWrite.rkey,
		title: typeof record.title === 'string' ? record.title : 'Untitled field notes',
		notes,
		createdAt: stringOrNow(record.createdAt),
		updatedAt: stringOrNow(record.updatedAt)
	};
}

export function baselineFromResult(result: PublicationResult): PublishedBaseline {
	return {
		targetDid: result.attempt.targetDid,
		records: new Map(
			result.puts.map((record) => [keyOf(record.collection, record.rkey), record.cid])
		)
	};
}

export async function latestBaseline(
	outbox: AtprotoOutbox,
	workspaceId: string,
	targetDid: Did
): Promise<PublishedBaseline | undefined> {
	const [latest] = await outbox.listPublications({
		workspaceId,
		targetDid,
		status: 'succeeded'
	});
	return latest ? baselineFromResult(await outbox.getPublicationResult(latest.id)) : undefined;
}

export function resumablePublication(
	attempts: readonly PublicationAttempt[]
): PublicationAttempt | undefined {
	return attempts.find(
		(attempt) =>
			attempt.status === 'prepared' ||
			attempt.status === 'publishing' ||
			attempt.status === 'failed' ||
			attempt.status === 'conflict'
	);
}

export function touchDraft(draft: NotebookDraft, now = new Date()): void {
	draft.updatedAt = now.toISOString();
}

export function touchNote(note: NoteDraft, now = new Date()): void {
	note.updatedAt = now.toISOString();
}

function put(
	collection: typeof NOTEBOOK_COLLECTION | typeof NOTE_COLLECTION,
	rkey: string,
	record: LocalRecord<NotebookRecord> | LocalRecord<NoteRecord>,
	swapRecord?: Cid
): StagedWrite {
	const write: StagedWrite = {
		action: 'put',
		collection,
		rkey,
		record: { ...record }
	};
	if (swapRecord !== undefined) write.swapRecord = swapRecord;
	return write;
}

function baselineCid(
	baseline: PublishedBaseline | undefined,
	collection: string,
	rkey: string
): Cid | undefined {
	return baseline?.records.get(keyOf(collection, rkey));
}

function keyOf(collection: string, rkey: string): string {
	return JSON.stringify([collection, rkey]);
}

function parseKey(
	key: string
): { collection: typeof NOTEBOOK_COLLECTION | typeof NOTE_COLLECTION; rkey: string } | undefined {
	try {
		const value = JSON.parse(key) as unknown;
		if (!Array.isArray(value) || value.length !== 2 || typeof value[1] !== 'string') return;
		if (value[0] !== NOTEBOOK_COLLECTION && value[0] !== NOTE_COLLECTION) return;
		return { collection: value[0], rkey: value[1] };
	} catch {
		return;
	}
}

function stringOrNow(value: unknown): string {
	return typeof value === 'string' ? value : new Date().toISOString();
}
