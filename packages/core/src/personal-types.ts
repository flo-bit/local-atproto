import type { Blob as AtprotoBlob, LegacyBlob, Did, Nsid } from '@atcute/lexicons';
import type * as v from '@atcute/lexicons/validations';
import type { LocalBlobRef } from './types.js';

export type PersonalRecordSchema = v.RecordSchema<v.RecordObjectSchema, v.RecordKeySchema>;
/** Only blobs need placeholders; relative application IDs remain ordinary strings. */
export type PersonalValue<T> = T extends LegacyBlob
	? never
	: T extends AtprotoBlob
		? T | LocalBlobRef
		: T extends readonly (infer I)[]
			? PersonalValue<I>[]
			: T extends object
				? { [K in keyof T]: PersonalValue<T[K]> }
				: T;
export type CollectionValue<S extends PersonalRecordSchema> = PersonalValue<v.InferInput<S>>;
export type CollectionInput<S extends PersonalRecordSchema> = Omit<CollectionValue<S>, '$type'>;
export interface EntryMetadata {
	id: string;
	/** Local CAS token, not a remote CID or revision. */
	revision: number;
	pending: boolean;
}
export type PersonalEntry<T> = EntryMetadata &
	({ valid: true; value: T } | { valid: false; value: unknown; error: string });
export interface PersonalWriteOptions {
	expectedRevision?: number;
	/** Unknown/invalid remote content is protected from implicit replacement. */
	replaceInvalid?: boolean;
}
export interface SpaceSnapshot {
	revision: string;
	records: Array<{ collection: Nsid; rkey: string; record: Record<string, unknown> }>;
}
/** Bound to exactly one owner and space. Never persist credentials in this object. */
export interface PersonalConnection {
	readonly did: Did;
	readonly space: string;
	/** Must refuse public/shared spaces. create=false must never recreate a missing space. */
	ensureSpace(options: { create: boolean; signal: AbortSignal }): Promise<void>;
	getRevision(signal: AbortSignal): Promise<string | null>;
	/** Return a complete, integrity-checked snapshot, not an appview or paginated partial result. */
	getRepo(signal: AbortSignal): Promise<SpaceSnapshot>;
	putRecord(input: {
		collection: Nsid;
		rkey: string;
		record: Record<string, unknown>;
		signal: AbortSignal;
	}): Promise<void>;
	/** Missing records must count as success. */
	deleteRecord(input: { collection: Nsid; rkey: string; signal: AbortSignal }): Promise<void>;
	uploadBlob(blob: Blob, signal: AbortSignal): Promise<AtprotoBlob>;
	getBlob(blob: AtprotoBlob, signal: AbortSignal): Promise<Blob>;
}
export interface OpenPersonalDataOptions {
	namespace: string;
	spaceType: Nsid;
	skey?: string;
	/** Separate from the existing outbox database; no destructive prototype migration. */
	databaseName?: string;
	/** Automatic foreground retry/poll interval. Default 30 seconds. 0 disables the timer. */
	syncIntervalMs?: number;
	broadcast?: boolean;
	onStorageEvent?: (type: 'storage-blocked' | 'storage-closed') => void;
}
export type PersonalErrorCode =
	| 'invalid-record'
	| 'stale-record'
	| 'missing-blob'
	| 'auth-required'
	| 'unsupported'
	| 'unsafe-space'
	| 'space-missing'
	| 'network'
	| 'invalid-snapshot'
	| 'storage-error'
	| 'quota'
	| 'busy'
	| 'disconnected'
	| 'closed';
export class PersonalDataError extends Error {
	constructor(
		readonly code: PersonalErrorCode,
		message: string
	) {
		super(message);
		this.name = 'PersonalDataError';
	}
}
export interface PersonalSyncState {
	status: 'local-only' | 'idle' | 'syncing' | 'error' | 'closed';
	target?: { did: Did; space: string };
	lastSyncedAt?: number;
	error?: { code: PersonalErrorCode; message: string };
}
export type PersonalDataEvent =
	| { type: 'records-changed'; collection?: Nsid }
	| { type: 'scope-changed' }
	| { type: 'sync-changed' }
	| { type: 'storage-blocked' | 'storage-closed' };
export type PersonalDataListener = (event: PersonalDataEvent) => void;

export function personalError(error: unknown): PersonalDataError {
	if (error instanceof PersonalDataError) return error;
	if (error instanceof Error && error.name === 'QuotaExceededError')
		return new PersonalDataError('quota', 'Local storage quota exceeded; the write was not saved.');
	return new PersonalDataError('storage-error', 'Local storage operation failed.');
}
