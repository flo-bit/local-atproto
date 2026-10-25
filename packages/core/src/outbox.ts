import { isDid } from '@atcute/lexicons/syntax';
import { OutboxError, throwIfAborted, toOutboxError } from './errors.js';
import { checkpointMap, executePublication, recordCheckpointKey } from './execution.js';
import { normalizeWrites } from './normalize.js';
import { assertRecordKey, collectLocalBlobRefs, createLocalBlobRef } from './references.js';
import { OutboxStorage, type PublicationLease } from './storage.js';
import type * as T from './types.js';

const DEFAULT_DATABASE = 'local-atproto';

export class AtprotoOutbox {
	readonly namespace: string;
	readonly databaseName: string;
	readonly #storage: OutboxStorage;
	readonly #listeners = new Set<T.OutboxListener>();
	readonly #validateRecord: T.CreateOutboxOptions['validateRecord'];
	readonly #channel?: BroadcastChannel;

	private constructor(storage: OutboxStorage, options: T.CreateOutboxOptions) {
		this.#storage = storage;
		this.namespace = storage.namespace;
		this.databaseName = storage.databaseName;
		this.#validateRecord = options.validateRecord;
		if (options.broadcast !== false && typeof BroadcastChannel !== 'undefined') {
			this.#channel = new BroadcastChannel(`local-atproto:${this.databaseName}:${this.namespace}`);
			this.#channel.addEventListener('message', (event: MessageEvent<T.OutboxEvent>) => {
				if (isOutboxEvent(event.data)) this.#notify(event.data, false);
			});
		}
	}

	static async create(options: T.CreateOutboxOptions): Promise<AtprotoOutbox> {
		if (!options.namespace.trim()) throw new TypeError('Outbox namespace must not be empty');
		let outbox: AtprotoOutbox | undefined;
		const storage = await OutboxStorage.open({
			namespace: options.namespace,
			databaseName: options.databaseName ?? DEFAULT_DATABASE,
			now: options.now ?? Date.now,
			generateId: options.generateId ?? (() => crypto.randomUUID()),
			onLifecycle: (type) => {
				if (outbox) outbox.#emit({ type });
				try {
					options.onStorageEvent?.(type);
				} catch (error) {
					reportListenerError(error);
				}
			}
		});
		outbox = new AtprotoOutbox(storage, options);
		return outbox;
	}

	close(): void {
		this.#channel?.close();
		this.#listeners.clear();
		this.#storage.close();
	}
	subscribe(listener: T.OutboxListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}

	async createWorkspace(options: T.CreateWorkspaceOptions = {}): Promise<T.Workspace> {
		const workspace = await this.#stored(this.#storage.createWorkspace(options));
		this.#emit({ type: 'workspace-changed', workspaceId: workspace.id });
		return workspace;
	}
	getWorkspace(id: string): Promise<T.Workspace | undefined> {
		return this.#stored(this.#storage.getWorkspace(id));
	}
	listWorkspaces(query: T.WorkspaceQuery = {}): Promise<T.Workspace[]> {
		return this.#stored(this.#storage.listWorkspaces(query));
	}
	async updateWorkspace(id: string, patch: T.WorkspacePatch): Promise<T.Workspace> {
		const workspace = await this.#stored(this.#storage.updateWorkspace(id, patch));
		this.#emit({ type: 'workspace-changed', workspaceId: id });
		return workspace;
	}
	markReady(id: string): Promise<T.Workspace> {
		return this.updateWorkspace(id, { phase: 'ready' });
	}
	markEditing(id: string): Promise<T.Workspace> {
		return this.updateWorkspace(id, { phase: 'editing' });
	}
	async removeWorkspace(id: string): Promise<void> {
		await this.#stored(this.#storage.removeWorkspace(id));
		this.#emit({ type: 'workspace-removed', workspaceId: id });
		this.#emit({ type: 'writes-changed', workspaceId: id });
	}
	async stageWrites(
		workspaceId: string,
		writes: readonly T.StagedWrite[],
		options: T.WriteOptions = {}
	): Promise<T.Workspace> {
		const workspace = await this.#stored(
			this.#storage.stageWrites(workspaceId, portableWrites(writes), options)
		);
		this.#writesChanged(workspaceId);
		return workspace;
	}
	async replaceWrites(
		workspaceId: string,
		writes: readonly T.StagedWrite[],
		options: T.WriteOptions = {}
	): Promise<T.Workspace> {
		const workspace = await this.#stored(
			this.#storage.replaceWrites(workspaceId, portableWrites(writes), options)
		);
		this.#writesChanged(workspaceId);
		return workspace;
	}
	getWrite(workspaceId: string, key: T.RepoRecordKey): Promise<T.StagedWrite | undefined> {
		assertRecordKey(key);
		return this.#stored(this.#storage.getWrite(workspaceId, key));
	}
	listWrites(workspaceId: string): Promise<T.StagedWrite[]> {
		return this.#stored(this.#storage.listWrites(workspaceId));
	}
	async removeWrite(workspaceId: string, key: T.RepoRecordKey): Promise<void> {
		assertRecordKey(key);
		await this.#stored(this.#storage.removeWrite(workspaceId, key));
		this.#writesChanged(workspaceId);
	}

	async addBlob(
		blob: Blob,
		metadata: { mimeType?: string; name?: string } = {}
	): Promise<T.LocalBlobRef> {
		if (!(blob instanceof Blob)) throw new TypeError('addBlob expects a Blob or File');
		const bytes = await blob.arrayBuffer();
		const key = `sha256:${await sha256(bytes)}` as const;
		const mimeType = metadata.mimeType ?? (blob.type || 'application/octet-stream');
		if (!mimeType.trim()) throw new TypeError('Blob MIME type must not be empty');
		const stored = await this.#stored(
			this.#storage.putAsset({
				key,
				bytes,
				mimeType,
				size: bytes.byteLength,
				...(metadata.name === undefined ? {} : { name: metadata.name })
			})
		);
		this.#emit({ type: 'asset-changed', assetKey: key });
		return createLocalBlobRef(stored);
	}
	async getBlob(key: string): Promise<Blob | undefined> {
		return (await this.#stored(this.#storage.getAsset(key)))?.blob;
	}
	async hasBlob(key: string): Promise<boolean> {
		return (await this.#stored(this.#storage.getAsset(key))) !== undefined;
	}
	collectGarbage(): Promise<T.GarbageCollectionResult> {
		return this.#stored(this.#storage.collectGarbage());
	}
	async requestPersistentStorage(): Promise<boolean> {
		return typeof navigator === 'undefined'
			? false
			: ((await navigator.storage?.persist?.()) ?? false);
	}

	async previewPublication(
		workspaceId: string,
		options: T.CreatePublicationOptions
	): Promise<T.PublicationPreview> {
		if (!isDid(options.targetDid)) throw new TypeError('Invalid target DID');
		const workspace = await this.getWorkspace(workspaceId);
		if (!workspace) throw new OutboxError('storage-error', 'Workspace does not exist');
		if (options.expectedRevision !== undefined && workspace.revision !== options.expectedRevision)
			throw new OutboxError('stale-workspace', 'Workspace changed');
		const writes = options.writes
			? normalizeWrites(options.writes)
			: portableWrites(await this.listWrites(workspaceId)).map((write) => ({
					...write,
					swapRecord: null
				}));
		const refs = new Map(
			writes.flatMap((write) =>
				write.action === 'put'
					? collectLocalBlobRefs(write.record).map((ref) => [ref.key, ref] as const)
					: []
			)
		);
		for (const ref of refs.values()) {
			const asset = await this.#stored(this.#storage.getAsset(ref.key));
			if (!asset || asset.size !== ref.size || asset.mimeType !== ref.mimeType)
				throw new OutboxError('missing-asset', `Missing or mismatched asset ${ref.key}`, {
					assetKey: ref.key
				});
		}
		return {
			workspaceRevision: workspace.revision,
			puts: writes.filter((write) => write.action === 'put').length,
			deletes: writes.filter((write) => write.action === 'delete').length,
			blobs: refs.size,
			unconditionalPuts: writes.filter(
				(write) => write.action === 'put' && write.swapRecord === undefined
			).length,
			creates: writes.filter((write) => write.action === 'put' && write.swapRecord === null).length,
			updates: writes.filter(
				(write) => write.action === 'put' && typeof write.swapRecord === 'string'
			).length
		};
	}
	async createPublication(
		workspaceId: string,
		options: T.CreatePublicationOptions
	): Promise<T.PublicationAttempt> {
		if (!isDid(options.targetDid)) throw new TypeError(`Invalid target DID: ${options.targetDid}`);
		const attempt = await this.#stored(
			this.#storage.createPublication(workspaceId, {
				...options,
				...(options.writes ? { writes: normalizeWrites(options.writes) } : {})
			})
		);
		this.#publicationChanged(attempt);
		return attempt;
	}
	getPublication(id: string): Promise<T.PublicationAttempt | undefined> {
		return this.#stored(this.#storage.getPublication(id));
	}
	listPublications(query: T.PublicationQuery = {}): Promise<T.PublicationAttempt[]> {
		return this.#stored(this.#storage.listPublications(query));
	}
	async listPublicationWrites(id: string): Promise<T.StagedWrite[]> {
		return (await this.#storage.listAttemptWrites(id)).map(
			({ namespace: _namespace, attemptId: _attemptId, sequence: _sequence, ...write }) => write
		);
	}
	async abandonPublication(
		id: string,
		options: { acceptUncertainOutcome?: boolean } = {}
	): Promise<T.PublicationAttempt> {
		const attempt = await this.#requireAttempt(id);
		return this.#withLease(attempt.targetDid, async (lease) => {
			const abandoned = await this.#storage.abandonPublication(
				id,
				lease,
				options.acceptUncertainOutcome === true
			);
			this.#publicationChanged(abandoned);
			return abandoned;
		});
	}
	async removePublication(id: string): Promise<void> {
		const attempt = await this.getPublication(id);
		if (!attempt) return;
		await this.#withLease(attempt.targetDid, (lease) => this.#storage.removePublication(id, lease));
		this.#publicationChanged(attempt);
	}
	publish(
		id: string,
		publisher: T.RepoPublisher,
		options: T.PublishOptions = {}
	): Promise<T.PublicationResult> {
		return this.#run(id, publisher, options, false);
	}
	retryPublication(
		id: string,
		publisher: T.RepoPublisher,
		options: T.PublishOptions = {}
	): Promise<T.PublicationResult> {
		return this.publish(id, publisher, options);
	}
	/** Reconcile uncertain operations without sending any new repository mutations. */
	reconcilePublication(
		id: string,
		publisher: T.RepoPublisher,
		options: T.PublishOptions = {}
	): Promise<T.PublicationResult> {
		return this.#run(id, publisher, options, true);
	}

	async #run(
		id: string,
		publisher: T.RepoPublisher,
		options: T.PublishOptions,
		reconcileOnly: boolean
	): Promise<T.PublicationResult> {
		const initial = await this.#requireAttempt(id);
		// Refused calls are not execution failures and must not rewrite lifecycle state.
		if (initial.targetDid !== publisher.did)
			throw new OutboxError('wrong-account', 'Publisher does not match the confirmed account', {
				retryable: true
			});
		if (initial.status === 'abandoned')
			throw new OutboxError('publisher-error', 'This publication was abandoned');
		if (initial.status === 'succeeded') return this.getPublicationResult(id);
		throwIfAborted(options.signal);
		return this.#withLease(initial.targetDid, async (lease) => {
			const current = await this.#requireAttempt(id);
			if (current.status === 'succeeded') return this.getPublicationResult(id);
			if (current.status === 'abandoned')
				throw new OutboxError('publisher-error', 'This publication was abandoned');

			let attempt = await this.#storage.updatePublication(id, 'publishing', undefined, lease);
			this.#publicationChanged(attempt);
			try {
				await executePublication({
					storage: this.#storage,
					attempt,
					publisher,
					lease,
					options,
					validateRecord: this.#validateRecord,
					progress: (value) => this.#progress(options, value),
					reconcileOnly
				});
				const progress = await this.getPublicationProgress(id);
				attempt =
					reconcileOnly && progress.completed !== progress.total
						? await this.#storage.updatePublication(
								id,
								'failed',
								{
									code: 'publisher-error',
									message: 'Reconciled; resume or explicitly supersede this snapshot',
									retryable: true
								},
								lease
							)
						: await this.#storage.finishPublication(id, lease);
				this.#publicationChanged(attempt);
				this.#emit({ type: 'workspace-changed', workspaceId: attempt.workspaceId });
				if (!reconcileOnly) this.#progress(options, await this.getPublicationProgress(id));
				return this.getPublicationResult(id);
			} catch (error) {
				let converted = toOutboxError(error, 'publisher-error');
				try {
					const checkpoints = await this.#storage.listCheckpoints(id);
					const uncertain = checkpoints.some(
						(intent) =>
							intent.kind === 'intent' &&
							!checkpoints.some(
								(done) => (done.kind === 'put' || done.kind === 'delete') && done.key === intent.key
							)
					);
					if (uncertain)
						converted = new OutboxError('indeterminate', converted.message, {
							retryable: true,
							...(converted.record ? { record: converted.record } : {}),
							cause: converted
						});
					attempt = await this.#storage.updatePublication(
						id,
						converted.code === 'indeterminate'
							? 'indeterminate'
							: converted.code === 'conflict'
								? 'conflict'
								: 'failed',
						converted.toJSON(),
						lease
					);
					this.#publicationChanged(attempt);
				} catch {
					/* Preserve execution failure if storage/lease is also unavailable. */
				}
				throw converted;
			}
		});
	}
	async #stored<Value>(promise: Promise<Value>): Promise<Value> {
		try {
			return await promise;
		} catch (error) {
			throw toOutboxError(error, 'storage-error');
		}
	}
	async #requireAttempt(id: string): Promise<T.PublicationAttempt> {
		const attempt = await this.getPublication(id);
		if (!attempt) throw new OutboxError('storage-error', `Publication ${id} does not exist`);
		return attempt;
	}
	async #withLease<Value>(
		did: T.Did,
		run: (lease: PublicationLease) => Promise<Value>
	): Promise<Value> {
		const lease = await this.#stored(this.#storage.acquireLease(did));
		const heartbeat = setInterval(() => {
			void this.#storage.renewLease(lease).catch(() => {});
		}, 5_000);
		try {
			return await run(lease);
		} finally {
			clearInterval(heartbeat);
			await this.#storage.releaseLease(lease).catch(() => {});
		}
	}
	async getPublicationProgress(id: string): Promise<T.PublicationProgress> {
		const attempt = await this.#requireAttempt(id);
		const writes = await this.listPublicationWrites(id);
		const refs = new Set(
			writes.flatMap((write) =>
				write.action === 'put' ? collectLocalBlobRefs(write.record).map((ref) => ref.key) : []
			)
		);
		const checkpoints = await this.#storage.listCheckpoints(id);
		return {
			attemptId: id,
			phase: attempt.status === 'succeeded' ? 'complete' : 'preparing',
			completed: checkpoints.filter((value) => ['blob', 'put', 'delete'].includes(value.kind))
				.length,
			total: writes.length + refs.size
		};
	}
	async getPublicationResult(id: string): Promise<T.PublicationResult> {
		const attempt = await this.#requireAttempt(id);
		const writes = await this.listPublicationWrites(id);
		const checkpoints = await this.#storage.listCheckpoints(id);
		const blobs = checkpointMap<T.AtprotoBlob>(checkpoints, 'blob');
		const puts = checkpointMap<T.AtprotoPutResult>(checkpoints, 'put');
		const deletes = checkpointMap<true>(checkpoints, 'delete');
		return {
			attempt,
			puts: writes.flatMap((write) => {
				const result = puts.get(recordCheckpointKey(write));
				return write.action === 'put' && result ? [result] : [];
			}),
			deletes: writes
				.filter((write) => write.action === 'delete' && deletes.has(recordCheckpointKey(write)))
				.map(({ collection, rkey }) => ({ collection, rkey })),
			blobs: [...blobs].map(([key, blob]) => ({ key, blob }))
		};
	}
	#progress(options: T.PublishOptions, progress: T.PublicationProgress): void {
		try {
			options.onProgress?.(progress);
		} catch (error) {
			reportListenerError(error);
		}
		this.#emit({ type: 'publication-progress', progress });
	}
	#publicationChanged(attempt: T.PublicationAttempt): void {
		this.#emit({
			type: 'publication-changed',
			attemptId: attempt.id,
			workspaceId: attempt.workspaceId
		});
	}
	#writesChanged(workspaceId: string): void {
		this.#emit({ type: 'writes-changed', workspaceId });
		this.#emit({ type: 'workspace-changed', workspaceId });
	}
	#emit(event: T.OutboxEvent): void {
		this.#notify(event, true);
	}
	#notify(event: T.OutboxEvent, broadcast: boolean): void {
		for (const listener of this.#listeners) {
			try {
				listener(event);
			} catch (error) {
				reportListenerError(error);
			}
		}
		if (broadcast) {
			try {
				this.#channel?.postMessage(event);
			} catch (error) {
				reportListenerError(error);
			}
		}
	}
}

function portableWrites(writes: readonly T.StagedWrite[]): T.StagedPut[] {
	const normalized = normalizeWrites(writes);
	if (normalized.some((write) => write.action === 'delete' || write.swapRecord !== undefined))
		throw new OutboxError(
			'invalid-record',
			'Workspaces contain portable puts only. Pass deletes and swapRecord preconditions in createPublication({ writes }).'
		);
	return normalized as T.StagedPut[];
}

export async function createOutbox(options: T.CreateOutboxOptions): Promise<AtprotoOutbox> {
	return AtprotoOutbox.create(options);
}
async function sha256(bytes: ArrayBuffer): Promise<string> {
	return [...new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))]
		.map((byte) => byte.toString(16).padStart(2, '0'))
		.join('');
}
function reportListenerError(error: unknown): void {
	try {
		(globalThis as typeof globalThis & { reportError?: (error: unknown) => void }).reportError?.(
			error
		);
	} catch {
		/* Reporting cannot fail a committed mutation. */
	}
}
function isOutboxEvent(value: unknown): value is T.OutboxEvent {
	if (!value || typeof value !== 'object' || !('type' in value)) return false;
	const event = value as Record<string, unknown>;
	if (event.type === 'storage-blocked' || event.type === 'storage-closed') return true;
	if (event.type === 'asset-changed') return typeof event.assetKey === 'string';
	if (event.type === 'publication-progress')
		return !!event.progress && typeof event.progress === 'object' && 'attemptId' in event.progress;
	return (
		['workspace-changed', 'workspace-removed', 'writes-changed', 'publication-changed'].includes(
			String(event.type)
		) &&
		typeof event.workspaceId === 'string' &&
		(event.type !== 'publication-changed' || typeof event.attemptId === 'string')
	);
}
