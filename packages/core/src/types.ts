import type { Client } from '@atcute/client';
import type { Blob as AtprotoBlob, Did, Nsid } from '@atcute/lexicons';
import type * as v from '@atcute/lexicons/validations';

export type { AtprotoBlob };
export type RecordSchema = v.RecordSchema<v.RecordObjectSchema, v.RecordKeySchema>;
export type CollectionValue<S extends RecordSchema> = v.InferInput<S>;
export type CollectionInput<S extends RecordSchema> = Omit<CollectionValue<S>, '$type'>;

export interface OpenSpacesOptions {
	/** The account. One dataset belongs to one account for good. */
	did: Did;
	/** The application's space type. Every space in the dataset has this type. */
	spaceType: Nsid;
	/** Collections to replicate in explicitly joined private Spaces. No additional OAuth grants are requested. */
	sharedCollections?: readonly Nsid[];
	/** Quiet time after a local write before it is sent. Default 2000 ms; a steady stream of edits is sent every five delays. */
	syncDelay?: number;
	/** Time between full passes while connected and visible. Default 30000 ms. */
	syncInterval?: number;
}
export interface SpacesAuth {
	did: Did;
	/** The account's authenticated atcute client, e.g. from `@svelte-atproto/oauth/browser`. */
	client: Pick<Client, 'get' | 'post'> & Partial<Pick<Client, 'handler'>>;
	/** Anonymous transport for DID resolution and signed shared reads. Never pass an OAuth handler. */
	fetch?: (url: string | URL, init?: RequestInit) => Promise<Response>;
}
export interface SyncOptions {
	/**
	 * Go ahead when the server lists none of the spaces this browser has synced before.
	 * Without it such a pass stops with `remote-missing` and removes nothing.
	 */
	acceptRemoteDeletions?: boolean;
	/** Explicit consent to resume quarantined writes for this full URI only. */
	resumePending?: string;
}

export type SpacesErrorCode =
	| 'invalid-record'
	| 'stale-record'
	| 'exists'
	| 'conflict'
	| 'missing-blob'
	| 'access-lost'
	| 'access-unconfirmed'
	| 'auth-required'
	| 'permission-required'
	| 'unsupported'
	| 'unsafe-space'
	| 'space-missing'
	| 'remote-missing'
	| 'rate-limited'
	| 'network'
	| 'invalid-snapshot'
	| 'resource-limit'
	| 'storage-error'
	| 'quota'
	| 'busy'
	| 'disconnected'
	| 'closed'
	| 'not-implemented';
export class SpacesError extends Error {
	constructor(
		readonly code: SpacesErrorCode,
		message: string,
		/** Earliest time a retry makes sense, when the server said so. */
		readonly retryAt?: number
	) {
		super(message);
		this.name = 'SpacesError';
	}
}
export interface SpacesErrorInfo {
	code: SpacesErrorCode;
	message: string;
}
export function storageError(error: unknown): SpacesError {
	if (error instanceof SpacesError) return error;
	return error instanceof Error && error.name === 'QuotaExceededError'
		? new SpacesError('quota', 'Local storage quota exceeded; the write was not saved.')
		: new SpacesError('storage-error', 'Local storage operation failed.');
}

export interface SpaceInfo {
	/** `at:space/{authority}/{spaceType}/{key}` */
	uri: string;
	authority: Did;
	key: string;
	/** The account is the space's authority. */
	owned: boolean;
	/** Only explicitly joined spaces. A blocked copy is hidden; paused drafts require consent. */
	shared?: 'new' | 'active' | 'blocked' | 'paused' | 'lost';
	/** Writer heads not currently confirmed by the authority. Never a membership list. */
	unconfirmedWriters?: Did[];
	/** Last verified member write grant. Absent for an unpublished member list. */
	writable?: boolean;
	/**
	 * `local`: created here, not on the server yet. `loading`: listed by the server, its
	 * records not downloaded yet. `pending`: on the server, with local writes waiting.
	 * `error`: the last attempt for this space failed (see `error`).
	 */
	state: 'local' | 'loading' | 'synced' | 'pending' | 'error';
	/** Record writes waiting in this space. */
	pendingCount: number;
	error?: SpacesErrorInfo;
	lastSyncedAt?: number;
	/** When the space first appeared in this browser. */
	createdAt: number;
}

export interface EntryMetadata {
	/** Space URI. */
	space: string;
	/** Space key. */
	key: string;
	authority: Did;
	/** Whose repo in the space the record is in. Not necessarily the signed-in account. */
	author: Did;
	rkey: string;
	/** Local compare-and-set token, not a server revision. */
	revision: number;
	/** Written locally and not acknowledged by the server yet. */
	pending: boolean;
	/** CID of the server version this row is based on. Absent for a record never synced. */
	cid?: string;
}
export type Entry<T> = EntryMetadata &
	({ valid: true; value: T } | { valid: false; value: unknown; error: string });
export interface WriteOptions {
	/** Fail with `stale-record` unless the stored revision is this one (0 = must not exist). */
	expectedRevision?: number;
	/** Allow replacing or deleting a record that does not match the schema. */
	replaceInvalid?: boolean;
}

/**
 * One step of `data.batch()`. Record operations (`put`, `delete`) must be built with
 * `collection.putOp()` / `collection.deleteOp()`, which validate them; hand-written ones
 * are refused.
 */
export type BatchOperation =
	| { type: 'create-space'; key: string }
	| { type: 'delete-space'; key: string }
	| {
			type: 'put';
			space: string;
			collection: Nsid;
			rkey: string;
			value: Record<string, unknown>;
			options?: WriteOptions;
	  }
	| { type: 'delete'; space: string; collection: Nsid; rkey: string; options?: WriteOptions };

/** Local-only user content recovered on confirmed loss, never read by sync. */
export interface RecoveredDraft {
	/** Delivery was not confirmed before access was lost. Never automatically replayed. */
	possiblySent?: boolean;
	id: string;
	space: string;
	author: Did;
	collection: Nsid;
	rkey: string;
	value: Record<string, unknown>;
}

export interface ConflictCopy {
	/** The local change may already have reached its writer. */
	attempted?: boolean;
	id: string;
	space: string;
	key: string;
	authority: Did;
	author: Did;
	collection: Nsid;
	rkey: string;
	/**
	 * `update`: a local edit lost to a server change. `delete`: a local delete lost to a server
	 * edit. `space-deleted`: the space was deleted on the server while this edit waited.
	 * `space-delete-cancelled`: a local space delete was dropped because the space changed on
	 * the server (no values; `collection` and `rkey` are empty).
	 */
	kind: 'update' | 'delete' | 'space-deleted' | 'space-delete-cancelled';
	/** The losing local version. `null` when the local change was a delete. */
	local: Record<string, unknown> | null;
	/** What the server had instead. `null` when it was deleted there. */
	remote: Record<string, unknown> | null;
	at: number;
}

export interface SyncState {
	/** Same counters excluding all joined Spaces, including failed personal deletions. */
	personal?: Required<
		Pick<
			SyncState,
			| 'spaceCount'
			| 'pendingSpaces'
			| 'pendingCount'
			| 'errorSpaces'
			| 'loadingSpaces'
			| 'failedDeletions'
		>
	>;
	status: 'local-only' | 'idle' | 'syncing' | 'error' | 'closed';
	/** Record writes plus space creates and deletes waiting. */
	pendingCount: number;
	pendingSpaces: number;
	/** Spaces with one or more writer heads not confirmed by the authority. */
	unconfirmedSpaces?: number;
	/** Spaces in the dataset. */
	spaceCount: number;
	/** Of those, listed by the server but not downloaded yet. */
	loadingSpaces: number;
	/** Spaces whose last attempt failed, including hidden pending deletions. */
	errorSpaces: number;
	/** Failed deletions are hidden from spaces(). Retry with sync(). */
	failedDeletions?: Array<SpaceRef & { error: SpacesErrorInfo }>;
	conflictCount: number;
	/** The last pass that completed. */
	lastSyncedAt?: number;
	/** Why the whole dataset could not sync (offline, signed out, ...). */
	error?: SpacesErrorInfo;
}
/** Names a space in events. Two authorities may use the same key. */
export interface SpaceRef {
	uri: string;
	authority: Did;
	key: string;
}
export type SpacesEvent =
	| {
			type: 'changed';
			/** The spaces whose records or state changed. Empty means "re-read everything". */
			spaces: SpaceRef[];
			/** `local`: a write in this tab. `remote`: a sync here. `tab`: another tab. */
			origin: 'local' | 'remote' | 'tab';
	  }
	| { type: 'sync-changed' }
	| { type: 'conflict'; id: string; space: SpaceRef }
	| { type: 'storage-blocked' | 'storage-closed' };
export type SpacesListener = (event: SpacesEvent) => void;

export interface Member {
	did: Did;
	read: boolean;
	write: boolean;
}

/** @internal One author's verified repo in a space. */
export interface RepoSnapshot {
	/** Hex SHA-256 digest of the repo's set hash (the commit's `data`). */
	digest: string;
	revision?: string;
	/** Shared: complete repository set hash, including collections not projected. */
	state?: Uint8Array;
	/** For a delta, path -> previous CID (null for a create). No other paths change. */
	changes?: Map<string, string | null>;
	unconfirmed?: boolean;
	/** Keep the last confirmed projection rather than projecting a newer unlisted head. */
	retain?: boolean;
	/** Authority explicitly withdrew this other writer from its directory. */
	withdrawn?: boolean;
	records: Array<{ collection: Nsid; rkey: string; cid: string; record: Record<string, unknown> }>;
}
