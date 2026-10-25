import type {
	Blob as AtprotoBlob,
	CanonicalResourceUri,
	Cid,
	Did,
	Nsid,
	RecordKey as AtprotoRecordKey
} from '@atcute/lexicons';

export type { AtprotoBlob, CanonicalResourceUri, Cid, Did, Nsid, AtprotoRecordKey };

export interface RepoRecordKey {
	collection: Nsid;
	rkey: AtprotoRecordKey;
}

export interface LocalDidRef {
	readonly $atprotoLocal: 'did';
}

export interface LocalUriRef extends RepoRecordKey {
	readonly $atprotoLocal: 'uri';
}

export interface LocalBlobRef {
	readonly $atprotoLocal: 'blob';
	readonly key: `sha256:${string}`;
	readonly mimeType: string;
	readonly size: number;
}

export type LocalPlaceholder = LocalDidRef | LocalUriRef | LocalBlobRef;

/**
 * Widens a generated lexicon record type with the placeholders accepted while
 * the eventual repository and blob references are not known yet.
 */
export type Localize<T> = T extends AtprotoBlob
	? T | LocalBlobRef
	: T extends string
		? T | LocalDidRef | LocalUriRef
		: T extends readonly (infer Item)[]
			? Localize<Item>[]
			: T extends object
				? { [Key in keyof T]: Localize<T[Key]> }
				: T;

export type LocalRecord<T extends object = Record<string, unknown>> = Localize<T>;

export interface StagedPut {
	action: 'put';
	collection: Nsid;
	rkey: AtprotoRecordKey;
	record: Record<string, unknown>;
	/** Compare-and-swap precondition for an existing record. */
	swapRecord?: Cid | null;
}

export interface StagedDelete {
	action: 'delete';
	collection: Nsid;
	rkey: AtprotoRecordKey;
	/** Compare-and-swap precondition for an existing record. */
	swapRecord?: Cid;
}

export type StagedWrite = StagedPut | StagedDelete;

export type WorkspacePhase = 'editing' | 'ready';

export interface Workspace {
	id: string;
	namespace: string;
	schemaVersion: number;
	label?: string;
	phase: WorkspacePhase;
	revision: number;
	createdAt: number;
	updatedAt: number;
	lastPublishedAt?: number;
}

export interface CreateWorkspaceOptions {
	id?: string;
	label?: string;
	schemaVersion?: number;
	phase?: WorkspacePhase;
}

export interface WorkspacePatch {
	label?: string | null;
	schemaVersion?: number;
	phase?: WorkspacePhase;
}

export interface WorkspaceQuery {
	phase?: WorkspacePhase;
}

export type PublicationStatus =
	'prepared' | 'publishing' | 'failed' | 'conflict' | 'indeterminate' | 'succeeded' | 'abandoned';

export type PublicationErrorCode =
	| 'wrong-account'
	| 'auth-required'
	| 'network'
	| 'conflict'
	| 'invalid-record'
	| 'missing-asset'
	| 'quota'
	| 'aborted'
	| 'publisher-error'
	| 'storage-error'
	| 'busy'
	| 'stale-workspace'
	| 'unresolved-publication'
	| 'indeterminate';

export interface SerializedPublicationError {
	code: PublicationErrorCode;
	message: string;
	retryable: boolean;
	record?: RepoRecordKey;
	assetKey?: string;
	details?: unknown;
}

export interface PublicationAttempt {
	id: string;
	workspaceId: string;
	workspaceRevision: number;
	targetDid: Did;
	status: PublicationStatus;
	createdAt: number;
	updatedAt: number;
	error?: SerializedPublicationError;
}

export interface PublicationQuery {
	workspaceId?: string;
	targetDid?: Did;
	status?: PublicationStatus;
}

export interface AtprotoPutResult extends RepoRecordKey {
	uri: CanonicalResourceUri;
	cid: Cid;
}

export interface PublicationResult {
	attempt: PublicationAttempt;
	puts: AtprotoPutResult[];
	deletes: RepoRecordKey[];
	blobs: Array<{ key: string; blob: AtprotoBlob }>;
}

export type PublicationProgressPhase =
	'preparing' | 'uploading-blob' | 'putting-record' | 'deleting-record' | 'complete';

export interface PublicationProgress {
	attemptId: string;
	phase: PublicationProgressPhase;
	completed: number;
	total: number;
	record?: RepoRecordKey;
	assetKey?: string;
}

export interface CreatePublicationOptions {
	targetDid: Did;
	/** Target-specific operations; never replaces the portable workspace. */
	writes?: readonly StagedWrite[];
	expectedRevision?: number;
}

export interface WriteOptions {
	expectedRevision?: number;
}

export interface PublicationPreview {
	workspaceRevision: number;
	puts: number;
	deletes: number;
	blobs: number;
	unconditionalPuts: number;
	creates: number;
	updates: number;
}

export interface PublishOptions {
	/** Use an atomic publisher capability when available (default true). */
	atomic?: boolean;
	signal?: AbortSignal;
	onProgress?: (progress: PublicationProgress) => void;
}

export interface UploadBlobInput {
	blob: globalThis.Blob;
	mimeType: string;
	signal?: AbortSignal;
}

export interface PutRecordInput extends RepoRecordKey {
	record: Record<string, unknown>;
	swapRecord?: Cid | null;
	signal?: AbortSignal;
}

export interface DeleteRecordInput extends RepoRecordKey {
	swapRecord?: Cid;
	signal?: AbortSignal;
}

export interface RemoteRecord {
	uri: string;
	cid: Cid;
	record: Record<string, unknown>;
}

export interface ApplyWritesInput {
	writes: readonly StagedWrite[];
	signal?: AbortSignal;
}

export interface RepoPublisher {
	readonly did: Did;
	/** Reads must go directly to the repository, not an eventually consistent appview. */
	getRecord?(input: RepoRecordKey & { signal?: AbortSignal }): Promise<RemoteRecord | undefined>;
	/** Must enforce every swapRecord precondition atomically. */
	applyWrites?(input: ApplyWritesInput): Promise<AtprotoPutResult[]>;
	maxAtomicWrites?: number;
	uploadBlob(input: UploadBlobInput): Promise<AtprotoBlob>;
	putRecord(input: PutRecordInput): Promise<{ uri: string; cid: Cid }>;
	/** Deleting a missing record must resolve successfully. */
	deleteRecord(input: DeleteRecordInput): Promise<void>;
}

export type ValidateRecord = (
	record: Record<string, unknown>,
	context: { targetDid: Did; write: StagedPut }
) => void | Promise<void>;

export interface CreateOutboxOptions {
	namespace: string;
	databaseName?: string;
	validateRecord?: ValidateRecord;
	/** Primarily useful for deterministic tests. */
	now?: () => number;
	/** Primarily useful for deterministic tests. */
	generateId?: () => string;
	broadcast?: boolean;
	/** Also fires while opening the database, before an instance can be subscribed. */
	onStorageEvent?: (type: 'storage-blocked' | 'storage-closed') => void;
}

export type OutboxEvent =
	| { type: 'workspace-changed'; workspaceId: string }
	| { type: 'workspace-removed'; workspaceId: string }
	| { type: 'writes-changed'; workspaceId: string }
	| { type: 'publication-changed'; attemptId: string; workspaceId: string }
	| { type: 'publication-progress'; progress: PublicationProgress }
	| { type: 'asset-changed'; assetKey: string }
	| { type: 'storage-blocked' }
	| { type: 'storage-closed' };

export type OutboxListener = (event: OutboxEvent) => void;

export interface GarbageCollectionResult {
	deletedAssets: number;
}
