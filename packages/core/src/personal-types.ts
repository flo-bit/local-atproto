import type { Client } from '@atcute/client';
import type { Blob as AtprotoBlob, LegacyBlob, Did, Nsid } from '@atcute/lexicons';
import type * as v from '@atcute/lexicons/validations';

export interface LocalBlobRef {
	readonly $atprotoLocal: 'blob';
	/** Raw content CID, computed before upload. */
	readonly key: string;
	readonly mimeType: string;
	readonly size: number;
}
export type PersonalRecordSchema = v.RecordSchema<v.RecordObjectSchema, v.RecordKeySchema>;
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
	replaceInvalid?: boolean;
}
export interface OpenPersonalDataOptions {
	did: Did;
	spaceType: Nsid;
}
export interface PersonalAuth {
	did: Did;
	client: Pick<Client, 'get' | 'post'>;
}
/** Internal transport contract, not a public extension point. */
export interface SpaceSnapshot {
	revision: string;
	records: Array<{ collection: Nsid; rkey: string; record: Record<string, unknown> }>;
}
export interface PersonalConnection {
	readonly did: Did;
	readonly space: string;
	ensureSpace(options: { create: boolean; signal: AbortSignal }): Promise<void>;
	getRevision(signal: AbortSignal): Promise<string | null>;
	getRepo(signal: AbortSignal): Promise<SpaceSnapshot>;
	putRecord(input: {
		collection: Nsid;
		rkey: string;
		record: Record<string, unknown>;
		signal: AbortSignal;
	}): Promise<void>;
	deleteRecord(input: { collection: Nsid; rkey: string; signal: AbortSignal }): Promise<void>;
	uploadBlob(blob: Blob, signal: AbortSignal): Promise<AtprotoBlob>;
	getBlob(blob: AtprotoBlob, signal: AbortSignal): Promise<Blob>;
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
	pendingCount: number;
	lastSyncedAt?: number;
	error?: { code: PersonalErrorCode; message: string };
}
export type PersonalDataEvent =
	| { type: 'records-changed'; collection?: Nsid }
	| { type: 'sync-changed' }
	| { type: 'storage-blocked' | 'storage-closed' };
export type PersonalDataListener = (event: PersonalDataEvent) => void;
export function personalError(error: unknown): PersonalDataError {
	if (error instanceof PersonalDataError) return error;
	return error instanceof Error && error.name === 'QuotaExceededError'
		? new PersonalDataError('quota', 'Local storage quota exceeded; the write was not saved.')
		: new PersonalDataError('storage-error', 'Local storage operation failed.');
}
