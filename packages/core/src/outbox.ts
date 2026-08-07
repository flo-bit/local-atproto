import { isBlob } from '@atcute/lexicons/interfaces';
import { isCanonicalResourceUri, isCid, isDid } from '@atcute/lexicons/syntax';
import { OutboxError, throwIfAborted, toOutboxError } from './errors.js';
import { materializeRecord } from './materialize.js';
import { normalizeWrites } from './normalize.js';
import { assertRecordKey, collectLocalBlobRefs, createLocalBlobRef } from './references.js';
import { OutboxStorage, type StoredCheckpoint } from './storage.js';
import type {
	AtprotoBlob,
	AtprotoPutResult,
	CreateOutboxOptions,
	CreateWorkspaceOptions,
	DeleteRecordInput,
	Did,
	GarbageCollectionResult,
	LocalBlobRef,
	OutboxEvent,
	OutboxListener,
	PublicationAttempt,
	PublicationProgress,
	PublicationQuery,
	PublicationResult,
	PublishOptions,
	PutRecordInput,
	RepoPublisher,
	RepoRecordKey,
	StagedWrite,
	Workspace,
	WorkspacePatch,
	WorkspaceQuery
} from './types.js';

const DEFAULT_DATABASE = 'atproto-record-outbox';

export class AtprotoOutbox {
	readonly namespace: string;
	readonly databaseName: string;
	readonly #storage: OutboxStorage;
	readonly #listeners = new Set<OutboxListener>();
	readonly #publishing = new Set<string>();
	readonly #validateRecord: CreateOutboxOptions['validateRecord'];
	readonly #channel?: BroadcastChannel;

	private constructor(storage: OutboxStorage, options: CreateOutboxOptions) {
		this.#storage = storage;
		this.namespace = storage.namespace;
		this.databaseName = storage.databaseName;
		this.#validateRecord = options.validateRecord;
		if (options.broadcast !== false && typeof BroadcastChannel !== 'undefined') {
			this.#channel = new BroadcastChannel(channelName(this.databaseName, this.namespace));
			this.#channel.addEventListener('message', (event: MessageEvent<OutboxEvent>) => {
				if (isOutboxEvent(event.data)) this.#notify(event.data, false);
			});
		}
	}

	static async create(options: CreateOutboxOptions): Promise<AtprotoOutbox> {
		if (!options.namespace.trim()) throw new TypeError('Outbox namespace must not be empty');
		const databaseName = options.databaseName ?? DEFAULT_DATABASE;
		const storage = await OutboxStorage.open({
			namespace: options.namespace,
			databaseName,
			now: options.now ?? Date.now,
			generateId: options.generateId ?? defaultId
		});
		return new AtprotoOutbox(storage, options);
	}

	close(): void {
		this.#channel?.close();
		this.#listeners.clear();
		this.#storage.close();
	}

	subscribe(listener: OutboxListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async createWorkspace(options: CreateWorkspaceOptions = {}): Promise<Workspace> {
		const workspace = await this.#storage.createWorkspace(options);
		this.#emit({ type: 'workspace-changed', workspaceId: workspace.id });
		return workspace;
	}

	getWorkspace(id: string): Promise<Workspace | undefined> {
		return this.#storage.getWorkspace(id);
	}

	listWorkspaces(query: WorkspaceQuery = {}): Promise<Workspace[]> {
		return this.#storage.listWorkspaces(query);
	}

	async updateWorkspace(id: string, patch: WorkspacePatch): Promise<Workspace> {
		const workspace = await this.#storage.updateWorkspace(id, patch);
		this.#emit({ type: 'workspace-changed', workspaceId: id });
		return workspace;
	}

	markReady(id: string): Promise<Workspace> {
		return this.updateWorkspace(id, { phase: 'ready' });
	}

	markEditing(id: string): Promise<Workspace> {
		return this.updateWorkspace(id, { phase: 'editing' });
	}

	async removeWorkspace(id: string): Promise<void> {
		await this.#storage.removeWorkspace(id);
		this.#emit({ type: 'workspace-removed', workspaceId: id });
	}

	async stageWrites(workspaceId: string, writes: readonly StagedWrite[]): Promise<Workspace> {
		const workspace = await this.#storage.stageWrites(workspaceId, normalizeWrites(writes));
		this.#emit({ type: 'writes-changed', workspaceId });
		this.#emit({ type: 'workspace-changed', workspaceId });
		return workspace;
	}

	async replaceWrites(workspaceId: string, writes: readonly StagedWrite[]): Promise<Workspace> {
		const workspace = await this.#storage.replaceWrites(workspaceId, normalizeWrites(writes));
		this.#emit({ type: 'writes-changed', workspaceId });
		this.#emit({ type: 'workspace-changed', workspaceId });
		return workspace;
	}

	getWrite(workspaceId: string, key: RepoRecordKey): Promise<StagedWrite | undefined> {
		assertRecordKey(key);
		return this.#storage.getWrite(workspaceId, key);
	}

	listWrites(workspaceId: string): Promise<StagedWrite[]> {
		return this.#storage.listWrites(workspaceId);
	}

	async removeWrite(workspaceId: string, key: RepoRecordKey): Promise<void> {
		assertRecordKey(key);
		await this.#storage.removeWrite(workspaceId, key);
		this.#emit({ type: 'writes-changed', workspaceId });
		this.#emit({ type: 'workspace-changed', workspaceId });
	}

	async addBlob(
		blob: Blob,
		metadata: { mimeType?: string; name?: string } = {}
	): Promise<LocalBlobRef> {
		if (!(blob instanceof Blob)) throw new TypeError('addBlob expects a Blob or File');
		const digest = await sha256(blob);
		const key = `sha256:${digest}` as const;
		const mimeType = metadata.mimeType ?? (blob.type || 'application/octet-stream');
		if (!mimeType.trim()) throw new TypeError('Blob MIME type must not be empty');
		const stored = await this.#storage.putAsset({
			key,
			blob,
			mimeType,
			size: blob.size,
			...(metadata.name === undefined ? {} : { name: metadata.name })
		});
		this.#emit({ type: 'asset-changed', assetKey: key });
		return createLocalBlobRef({
			key: stored.key,
			mimeType: stored.mimeType,
			size: stored.size
		});
	}

	async getBlob(key: string): Promise<Blob | undefined> {
		return (await this.#storage.getAsset(key))?.blob;
	}

	async hasBlob(key: string): Promise<boolean> {
		return (await this.#storage.getAsset(key)) !== undefined;
	}

	collectGarbage(): Promise<GarbageCollectionResult> {
		return this.#storage.collectGarbage();
	}

	async requestPersistentStorage(): Promise<boolean> {
		if (typeof navigator === 'undefined') return false;
		return (await navigator.storage?.persist?.()) ?? false;
	}

	async createPublication(
		workspaceId: string,
		options: { targetDid: Did }
	): Promise<PublicationAttempt> {
		if (!isDid(options.targetDid)) throw new TypeError(`Invalid target DID: ${options.targetDid}`);
		const attempt = await this.#storage.createPublication(workspaceId, options.targetDid);
		this.#emit({
			type: 'publication-changed',
			attemptId: attempt.id,
			workspaceId: attempt.workspaceId
		});
		return attempt;
	}

	getPublication(id: string): Promise<PublicationAttempt | undefined> {
		return this.#storage.getPublication(id);
	}

	listPublications(query: PublicationQuery = {}): Promise<PublicationAttempt[]> {
		return this.#storage.listPublications(query);
	}

	async abandonPublication(id: string): Promise<PublicationAttempt> {
		if (this.#publishing.has(id)) {
			throw new OutboxError('publisher-error', 'Cannot abandon an active publication');
		}
		const attempt = await this.#storage.abandonPublication(id);
		this.#publicationChanged(attempt);
		return attempt;
	}

	async removePublication(id: string): Promise<void> {
		if (this.#publishing.has(id)) {
			throw new OutboxError('publisher-error', 'Cannot remove an active publication');
		}
		const attempt = await this.#storage.getPublication(id);
		await this.#storage.removePublication(id);
		if (attempt) this.#publicationChanged(attempt);
	}

	async publish(
		attemptId: string,
		publisher: RepoPublisher,
		options: PublishOptions = {}
	): Promise<PublicationResult> {
		if (this.#publishing.has(attemptId)) {
			throw new OutboxError('publisher-error', 'This publication is already active');
		}
		this.#publishing.add(attemptId);
		let attempt = await this.#storage.getPublication(attemptId);
		if (!attempt) {
			this.#publishing.delete(attemptId);
			throw new OutboxError('storage-error', `Publication attempt ${attemptId} does not exist`);
		}

		try {
			if (attempt.status === 'abandoned') {
				throw new OutboxError('publisher-error', 'This publication was abandoned');
			}
			if (attempt.status === 'succeeded') return this.getPublicationResult(attemptId);
			if (publisher.did !== attempt.targetDid) {
				throw new OutboxError(
					'wrong-account',
					`Publication targets ${attempt.targetDid}, not ${publisher.did}`,
					{ retryable: true }
				);
			}

			throwIfAborted(options.signal);
			attempt = await this.#storage.updatePublication(attemptId, 'publishing');
			this.#publicationChanged(attempt);

			const writes = await this.#storage.listAttemptWrites(attemptId);
			const puts = writes.filter((write) => write.action === 'put');
			const deletes = writes.filter((write) => write.action === 'delete');
			const blobRefs = new Map<string, LocalBlobRef>();
			for (const write of puts) {
				for (const ref of collectLocalBlobRefs(write.record)) blobRefs.set(ref.key, ref);
			}
			const checkpoints = await this.#storage.listCheckpoints(attemptId);
			const blobResults = checkpointMap<AtprotoBlob>(checkpoints, 'blob');
			const putResults = checkpointMap<AtprotoPutResult>(checkpoints, 'put');
			const deleteResults = checkpointMap<true>(checkpoints, 'delete');
			const total = blobRefs.size + puts.length + deletes.length;
			let completed = blobResults.size + putResults.size + deleteResults.size;
			this.#progress(options, {
				attemptId,
				phase: 'preparing',
				completed,
				total
			});

			for (const ref of blobRefs.values()) {
				if (blobResults.has(ref.key)) continue;
				throwIfAborted(options.signal);
				this.#progress(options, {
					attemptId,
					phase: 'uploading-blob',
					completed,
					total,
					assetKey: ref.key
				});
				const asset = await this.#storage.getAsset(ref.key);
				if (!asset) {
					throw new OutboxError('missing-asset', `Local asset ${ref.key} is missing`, {
						assetKey: ref.key
					});
				}
				const uploaded = await publisher.uploadBlob({
					blob: asset.blob,
					mimeType: asset.mimeType,
					...(options.signal === undefined ? {} : { signal: options.signal })
				});
				if (!isBlob(uploaded)) {
					throw new OutboxError('publisher-error', 'Publisher returned an invalid ATProto blob');
				}
				await this.#storage.putCheckpoint(attemptId, 'blob', ref.key, uploaded);
				blobResults.set(ref.key, uploaded);
				completed += 1;
			}

			for (const write of puts) {
				const key = recordCheckpointKey(write);
				if (putResults.has(key)) continue;
				throwIfAborted(options.signal);
				const materialized = materializeRecord(write.record, {
					targetDid: attempt.targetDid,
					blobs: blobResults
				});
				if (this.#validateRecord) {
					try {
						await this.#validateRecord(materialized, {
							targetDid: attempt.targetDid,
							write
						});
					} catch (cause) {
						if (cause instanceof OutboxError) throw cause;
						throw new OutboxError(
							'invalid-record',
							cause instanceof Error ? cause.message : 'Final record validation failed',
							{
								record: { collection: write.collection, rkey: write.rkey },
								cause
							}
						);
					}
				}
				this.#progress(options, {
					attemptId,
					phase: 'putting-record',
					completed,
					total,
					record: { collection: write.collection, rkey: write.rkey }
				});
				const input: PutRecordInput = {
					collection: write.collection,
					rkey: write.rkey,
					record: materialized
				};
				if (write.swapRecord !== undefined) input.swapRecord = write.swapRecord;
				if (options.signal !== undefined) input.signal = options.signal;
				const result = await publisher.putRecord(input);
				if (!isCanonicalResourceUri(result.uri) || !isCid(result.cid)) {
					throw new OutboxError(
						'publisher-error',
						`Publisher returned an invalid URI or CID for ${write.collection}/${write.rkey}`
					);
				}
				const stored: AtprotoPutResult = {
					collection: write.collection,
					rkey: write.rkey,
					uri: result.uri,
					cid: result.cid
				};
				await this.#storage.putCheckpoint(attemptId, 'put', key, stored);
				putResults.set(key, stored);
				completed += 1;
			}

			for (const write of deletes) {
				const key = recordCheckpointKey(write);
				if (deleteResults.has(key)) continue;
				throwIfAborted(options.signal);
				this.#progress(options, {
					attemptId,
					phase: 'deleting-record',
					completed,
					total,
					record: { collection: write.collection, rkey: write.rkey }
				});
				const input: DeleteRecordInput = {
					collection: write.collection,
					rkey: write.rkey
				};
				if (write.swapRecord !== undefined) input.swapRecord = write.swapRecord;
				if (options.signal !== undefined) input.signal = options.signal;
				await publisher.deleteRecord(input);
				await this.#storage.putCheckpoint(attemptId, 'delete', key, true);
				deleteResults.set(key, true);
				completed += 1;
			}

			attempt = await this.#storage.updatePublication(attemptId, 'succeeded');
			await this.#storage.markWorkspacePublished(attempt.workspaceId);
			this.#publicationChanged(attempt);
			this.#emit({ type: 'workspace-changed', workspaceId: attempt.workspaceId });
			this.#progress(options, {
				attemptId,
				phase: 'complete',
				completed: total,
				total
			});
			return this.getPublicationResult(attemptId);
		} catch (error) {
			const outboxError = toOutboxError(error, 'publisher-error');
			const status = outboxError.code === 'conflict' ? 'conflict' : 'failed';
			try {
				attempt = await this.#storage.updatePublication(attemptId, status, outboxError.toJSON());
				this.#publicationChanged(attempt);
			} catch {
				// Preserve and throw the publication failure if recording it also fails.
			}
			throw outboxError;
		} finally {
			this.#publishing.delete(attemptId);
		}
	}

	retryPublication(
		attemptId: string,
		publisher: RepoPublisher,
		options: PublishOptions = {}
	): Promise<PublicationResult> {
		return this.publish(attemptId, publisher, options);
	}

	async getPublicationResult(attemptId: string): Promise<PublicationResult> {
		const attempt = await this.#storage.getPublication(attemptId);
		if (!attempt) throw new OutboxError('storage-error', `Publication ${attemptId} is missing`);
		const writes = await this.#storage.listAttemptWrites(attemptId);
		const checkpoints = await this.#storage.listCheckpoints(attemptId);
		const blobResults = checkpointMap<AtprotoBlob>(checkpoints, 'blob');
		const putResults = checkpointMap<AtprotoPutResult>(checkpoints, 'put');
		const deleteResults = checkpointMap<true>(checkpoints, 'delete');
		const puts: AtprotoPutResult[] = [];
		const deletes: RepoRecordKey[] = [];
		for (const write of writes) {
			const key = recordCheckpointKey(write);
			if (write.action === 'put') {
				const result = putResults.get(key);
				if (result) puts.push(result);
			} else if (deleteResults.has(key)) {
				deletes.push({ collection: write.collection, rkey: write.rkey });
			}
		}
		return {
			attempt,
			puts,
			deletes,
			blobs: [...blobResults].map(([key, blob]) => ({ key, blob }))
		};
	}

	#progress(options: PublishOptions, progress: PublicationProgress): void {
		try {
			options.onProgress?.(progress);
		} catch (error) {
			reportListenerError(error);
		}
		this.#emit({ type: 'publication-progress', progress });
	}

	#publicationChanged(attempt: PublicationAttempt): void {
		this.#emit({
			type: 'publication-changed',
			attemptId: attempt.id,
			workspaceId: attempt.workspaceId
		});
	}

	#emit(event: OutboxEvent): void {
		this.#notify(event, true);
	}

	#notify(event: OutboxEvent, broadcast: boolean): void {
		for (const listener of this.#listeners) {
			try {
				listener(event);
			} catch (error) {
				reportListenerError(error);
			}
		}
		if (broadcast) this.#channel?.postMessage(event);
	}
}

export async function createOutbox(options: CreateOutboxOptions): Promise<AtprotoOutbox> {
	return AtprotoOutbox.create(options);
}

function checkpointMap<Value>(
	checkpoints: StoredCheckpoint[],
	kind: StoredCheckpoint['kind']
): Map<string, Value> {
	return new Map(
		checkpoints
			.filter((checkpoint) => checkpoint.kind === kind)
			.map((checkpoint) => [checkpoint.key, checkpoint.value as Value])
	);
}

function recordCheckpointKey(key: RepoRecordKey): string {
	return JSON.stringify([key.collection, key.rkey]);
}

async function sha256(blob: Blob): Promise<string> {
	const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', await blob.arrayBuffer()));
	return [...bytes].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function defaultId(): string {
	return crypto.randomUUID();
}

function channelName(databaseName: string, namespace: string): string {
	return `atproto-outbox:${databaseName}:${namespace}`;
}

function reportListenerError(error: unknown): void {
	const reporter = (globalThis as typeof globalThis & { reportError?: (error: unknown) => void })
		.reportError;
	try {
		reporter?.call(globalThis, error);
	} catch {
		// Reporting must not turn a subscriber failure back into a mutation failure.
	}
}

function isOutboxEvent(value: unknown): value is OutboxEvent {
	return (
		typeof value === 'object' && value !== null && 'type' in value && typeof value.type === 'string'
	);
}
