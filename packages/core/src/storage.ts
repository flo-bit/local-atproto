import type { Blob as AtprotoBlob, Did } from '@atcute/lexicons';
import { openDB, type DBSchema, type IDBPDatabase } from 'idb';
import { OutboxError, toOutboxError } from './errors.js';
import { collectLocalBlobRefs } from './references.js';
import type {
	AtprotoPutResult,
	CreateWorkspaceOptions,
	GarbageCollectionResult,
	PublicationAttempt,
	PublicationQuery,
	PublicationStatus,
	RepoRecordKey,
	StagedWrite,
	Workspace,
	WorkspacePatch,
	WorkspaceQuery
} from './types.js';

const DATABASE_VERSION = 1;

type StoredWorkspace = Workspace & { nextSequence: number };
type StoredWrite = StagedWrite & {
	namespace: string;
	workspaceId: string;
	sequence: number;
};
type StoredAsset = {
	namespace: string;
	key: `sha256:${string}`;
	blob: Blob;
	mimeType: string;
	size: number;
	name?: string;
	createdAt: number;
};
type StoredAttempt = PublicationAttempt & { namespace: string };
type StoredAttemptWrite = StagedWrite & {
	namespace: string;
	attemptId: string;
	sequence: number;
};
type CheckpointKind = 'blob' | 'put' | 'delete';
type StoredCheckpoint = {
	namespace: string;
	attemptId: string;
	kind: CheckpointKind;
	key: string;
	value: AtprotoBlob | AtprotoPutResult | true;
	createdAt: number;
};

interface OutboxDatabase extends DBSchema {
	workspaces: {
		key: [string, string];
		value: StoredWorkspace;
		indexes: {
			byNamespaceUpdated: [string, number];
			byNamespacePhaseUpdated: [string, string, number];
		};
	};
	writes: {
		key: [string, string, string, string];
		value: StoredWrite;
		indexes: { byWorkspace: [string, string] };
	};
	assets: {
		key: [string, string];
		value: StoredAsset;
	};
	attempts: {
		key: [string, string];
		value: StoredAttempt;
		indexes: {
			byWorkspace: [string, string];
			byTargetStatus: [string, string, string];
		};
	};
	attemptWrites: {
		key: [string, string, string, string];
		value: StoredAttemptWrite;
		indexes: { byAttempt: [string, string] };
	};
	checkpoints: {
		key: [string, string, string, string];
		value: StoredCheckpoint;
		indexes: { byAttempt: [string, string] };
	};
}

export class OutboxStorage {
	readonly namespace: string;
	readonly databaseName: string;
	readonly #db: IDBPDatabase<OutboxDatabase>;
	readonly #now: () => number;
	readonly #generateId: () => string;

	private constructor(
		db: IDBPDatabase<OutboxDatabase>,
		options: {
			namespace: string;
			databaseName: string;
			now: () => number;
			generateId: () => string;
		}
	) {
		this.#db = db;
		this.namespace = options.namespace;
		this.databaseName = options.databaseName;
		this.#now = options.now;
		this.#generateId = options.generateId;
	}

	static async open(options: {
		namespace: string;
		databaseName: string;
		now: () => number;
		generateId: () => string;
	}): Promise<OutboxStorage> {
		if (typeof indexedDB === 'undefined') {
			throw new OutboxError('storage-error', 'IndexedDB is unavailable in this environment');
		}
		try {
			const db = await openDB<OutboxDatabase>(options.databaseName, DATABASE_VERSION, {
				upgrade(database) {
					const workspaces = database.createObjectStore('workspaces', {
						keyPath: ['namespace', 'id']
					});
					workspaces.createIndex('byNamespaceUpdated', ['namespace', 'updatedAt']);
					workspaces.createIndex('byNamespacePhaseUpdated', ['namespace', 'phase', 'updatedAt']);

					const writes = database.createObjectStore('writes', {
						keyPath: ['namespace', 'workspaceId', 'collection', 'rkey']
					});
					writes.createIndex('byWorkspace', ['namespace', 'workspaceId']);

					database.createObjectStore('assets', { keyPath: ['namespace', 'key'] });

					const attempts = database.createObjectStore('attempts', {
						keyPath: ['namespace', 'id']
					});
					attempts.createIndex('byWorkspace', ['namespace', 'workspaceId']);
					attempts.createIndex('byTargetStatus', ['namespace', 'targetDid', 'status']);

					const attemptWrites = database.createObjectStore('attemptWrites', {
						keyPath: ['namespace', 'attemptId', 'collection', 'rkey']
					});
					attemptWrites.createIndex('byAttempt', ['namespace', 'attemptId']);

					const checkpoints = database.createObjectStore('checkpoints', {
						keyPath: ['namespace', 'attemptId', 'kind', 'key']
					});
					checkpoints.createIndex('byAttempt', ['namespace', 'attemptId']);
				}
			});
			return new OutboxStorage(db, options);
		} catch (error) {
			throw toOutboxError(error, 'storage-error');
		}
	}

	close(): void {
		this.#db.close();
	}

	async createWorkspace(options: CreateWorkspaceOptions = {}): Promise<Workspace> {
		const id = options.id ?? this.#generateId();
		const now = this.#now();
		const stored: StoredWorkspace = {
			id,
			namespace: this.namespace,
			schemaVersion: options.schemaVersion ?? 1,
			phase: options.phase ?? 'editing',
			revision: 0,
			nextSequence: 0,
			createdAt: now,
			updatedAt: now
		};
		if (options.label !== undefined) stored.label = options.label;
		try {
			await this.#db.add('workspaces', stored);
			return publicWorkspace(stored);
		} catch (error) {
			throw toOutboxError(error, 'storage-error');
		}
	}

	async getWorkspace(id: string): Promise<Workspace | undefined> {
		const value = await this.#db.get('workspaces', [this.namespace, id]);
		return value ? publicWorkspace(value) : undefined;
	}

	async listWorkspaces(query: WorkspaceQuery = {}): Promise<Workspace[]> {
		const values = (await this.#db.getAll('workspaces'))
			.filter(
				(value) =>
					value.namespace === this.namespace &&
					(query.phase === undefined || value.phase === query.phase)
			)
			.sort((left, right) => right.updatedAt - left.updatedAt);
		return values.map(publicWorkspace);
	}

	async updateWorkspace(id: string, patch: WorkspacePatch): Promise<Workspace> {
		const tx = this.#db.transaction('workspaces', 'readwrite');
		const stored = await tx.store.get([this.namespace, id]);
		if (!stored) throw workspaceMissing(id);
		if (patch.label === null) delete stored.label;
		else if (patch.label !== undefined) stored.label = patch.label;
		if (patch.schemaVersion !== undefined) stored.schemaVersion = patch.schemaVersion;
		if (patch.phase !== undefined) stored.phase = patch.phase;
		stored.updatedAt = this.#now();
		stored.revision += 1;
		await tx.store.put(stored);
		await tx.done;
		return publicWorkspace(stored);
	}

	async removeWorkspace(id: string): Promise<void> {
		const tx = this.#db.transaction(['workspaces', 'writes'], 'readwrite');
		await tx.objectStore('workspaces').delete([this.namespace, id]);
		const writeStore = tx.objectStore('writes');
		const writes = await writeStore.index('byWorkspace').getAll([this.namespace, id]);
		for (const write of writes) await writeStore.delete(writeKey(write));
		await tx.done;
	}

	async stageWrites(workspaceId: string, writes: StagedWrite[]): Promise<Workspace> {
		return this.#writeWorkspace(workspaceId, writes, false);
	}

	async replaceWrites(workspaceId: string, writes: StagedWrite[]): Promise<Workspace> {
		return this.#writeWorkspace(workspaceId, writes, true);
	}

	async #writeWorkspace(
		workspaceId: string,
		writes: StagedWrite[],
		replace: boolean
	): Promise<Workspace> {
		const tx = this.#db.transaction(['workspaces', 'writes', 'assets'], 'readwrite');
		const workspaceStore = tx.objectStore('workspaces');
		const writeStore = tx.objectStore('writes');
		const assetStore = tx.objectStore('assets');
		const workspace = await workspaceStore.get([this.namespace, workspaceId]);
		if (!workspace) throw workspaceMissing(workspaceId);

		for (const write of writes) {
			if (write.action !== 'put') continue;
			for (const ref of collectLocalBlobRefs(write.record)) {
				const asset = await assetStore.get([this.namespace, ref.key]);
				if (!asset) {
					throw new OutboxError('missing-asset', `Local asset ${ref.key} is not stored`, {
						assetKey: ref.key
					});
				}
				if (asset.size !== ref.size || asset.mimeType !== ref.mimeType) {
					throw new OutboxError(
						'invalid-record',
						`Local asset metadata does not match ${ref.key}`,
						{ assetKey: ref.key }
					);
				}
			}
		}

		if (replace) {
			const existing = await writeStore.index('byWorkspace').getAll([this.namespace, workspaceId]);
			for (const write of existing) await writeStore.delete(writeKey(write));
			workspace.nextSequence = 0;
		}

		for (const write of writes) {
			const stored: StoredWrite = {
				...structuredClone(write),
				namespace: this.namespace,
				workspaceId,
				sequence: workspace.nextSequence++
			};
			await writeStore.put(stored);
		}
		workspace.revision += 1;
		workspace.updatedAt = this.#now();
		await workspaceStore.put(workspace);
		await tx.done;
		return publicWorkspace(workspace);
	}

	async getWrite(workspaceId: string, key: RepoRecordKey): Promise<StagedWrite | undefined> {
		const value = await this.#db.get('writes', [
			this.namespace,
			workspaceId,
			key.collection,
			key.rkey
		]);
		return value ? publicWrite(value) : undefined;
	}

	async listWrites(workspaceId: string): Promise<StagedWrite[]> {
		const values = (
			await this.#db.getAllFromIndex('writes', 'byWorkspace', [this.namespace, workspaceId])
		).sort((left, right) => left.sequence - right.sequence);
		return values.map(publicWrite);
	}

	async removeWrite(workspaceId: string, key: RepoRecordKey): Promise<void> {
		const tx = this.#db.transaction(['workspaces', 'writes'], 'readwrite');
		const workspace = await tx.objectStore('workspaces').get([this.namespace, workspaceId]);
		if (!workspace) throw workspaceMissing(workspaceId);
		await tx.objectStore('writes').delete([this.namespace, workspaceId, key.collection, key.rkey]);
		workspace.revision += 1;
		workspace.updatedAt = this.#now();
		await tx.objectStore('workspaces').put(workspace);
		await tx.done;
	}

	async putAsset(input: {
		key: `sha256:${string}`;
		blob: Blob;
		mimeType: string;
		size: number;
		name?: string;
	}): Promise<StoredAsset> {
		const key: [string, string] = [this.namespace, input.key];
		const existing = await this.#db.get('assets', key);
		if (existing) return existing;
		const stored: StoredAsset = {
			namespace: this.namespace,
			key: input.key,
			blob: input.blob,
			mimeType: input.mimeType,
			size: input.size,
			createdAt: this.#now()
		};
		if (input.name !== undefined) stored.name = input.name;
		await this.#db.put('assets', stored);
		return stored;
	}

	async getAsset(key: string): Promise<StoredAsset | undefined> {
		return this.#db.get('assets', [this.namespace, key]);
	}

	async createPublication(workspaceId: string, targetDid: Did): Promise<PublicationAttempt> {
		const id = this.#generateId();
		const tx = this.#db.transaction(
			['workspaces', 'writes', 'attempts', 'attemptWrites'],
			'readwrite'
		);
		const workspace = await tx.objectStore('workspaces').get([this.namespace, workspaceId]);
		if (!workspace) throw workspaceMissing(workspaceId);
		const now = this.#now();
		const attempt: StoredAttempt = {
			id,
			namespace: this.namespace,
			workspaceId,
			workspaceRevision: workspace.revision,
			targetDid,
			status: 'prepared',
			createdAt: now,
			updatedAt: now
		};
		const writes = await tx
			.objectStore('writes')
			.index('byWorkspace')
			.getAll([this.namespace, workspaceId]);
		for (const write of writes) {
			const snapshot: StoredAttemptWrite = {
				...structuredClone(publicWrite(write)),
				namespace: this.namespace,
				attemptId: id,
				sequence: write.sequence
			};
			await tx.objectStore('attemptWrites').add(snapshot);
		}
		await tx.objectStore('attempts').add(attempt);
		await tx.done;
		return publicAttempt(attempt);
	}

	async getPublication(id: string): Promise<PublicationAttempt | undefined> {
		const value = await this.#db.get('attempts', [this.namespace, id]);
		return value ? publicAttempt(value) : undefined;
	}

	async listPublications(query: PublicationQuery = {}): Promise<PublicationAttempt[]> {
		return (await this.#db.getAll('attempts'))
			.filter(
				(value) =>
					value.namespace === this.namespace &&
					(query.workspaceId === undefined || value.workspaceId === query.workspaceId) &&
					(query.targetDid === undefined || value.targetDid === query.targetDid) &&
					(query.status === undefined || value.status === query.status)
			)
			.sort((left, right) => right.updatedAt - left.updatedAt)
			.map(publicAttempt);
	}

	async abandonPublication(id: string): Promise<PublicationAttempt> {
		const tx = this.#db.transaction('attempts', 'readwrite');
		const attempt = await tx.store.get([this.namespace, id]);
		if (!attempt) throw publicationMissing(id);
		if (attempt.status === 'succeeded') {
			throw new OutboxError(
				'publisher-error',
				'Cannot abandon a publication that already succeeded'
			);
		}
		attempt.status = 'abandoned';
		attempt.updatedAt = this.#now();
		delete attempt.error;
		await tx.store.put(attempt);
		await tx.done;
		return publicAttempt(attempt);
	}

	async updatePublication(
		id: string,
		status: PublicationStatus,
		error?: PublicationAttempt['error']
	): Promise<PublicationAttempt> {
		const tx = this.#db.transaction('attempts', 'readwrite');
		const attempt = await tx.store.get([this.namespace, id]);
		if (!attempt) throw publicationMissing(id);
		attempt.status = status;
		attempt.updatedAt = this.#now();
		if (error === undefined) delete attempt.error;
		else attempt.error = error;
		await tx.store.put(attempt);
		await tx.done;
		return publicAttempt(attempt);
	}

	async listAttemptWrites(id: string): Promise<StoredAttemptWrite[]> {
		return (
			await this.#db.getAllFromIndex('attemptWrites', 'byAttempt', [this.namespace, id])
		).sort((left, right) => left.sequence - right.sequence);
	}

	async putCheckpoint(
		attemptId: string,
		kind: CheckpointKind,
		key: string,
		value: StoredCheckpoint['value']
	): Promise<void> {
		await this.#db.put('checkpoints', {
			namespace: this.namespace,
			attemptId,
			kind,
			key,
			value: structuredClone(value),
			createdAt: this.#now()
		});
	}

	async listCheckpoints(attemptId: string): Promise<StoredCheckpoint[]> {
		return this.#db.getAllFromIndex('checkpoints', 'byAttempt', [this.namespace, attemptId]);
	}

	async markWorkspacePublished(workspaceId: string): Promise<void> {
		const tx = this.#db.transaction('workspaces', 'readwrite');
		const workspace = await tx.store.get([this.namespace, workspaceId]);
		if (workspace) {
			workspace.lastPublishedAt = this.#now();
			workspace.updatedAt = this.#now();
			await tx.store.put(workspace);
		}
		await tx.done;
	}

	async removePublication(id: string): Promise<void> {
		const tx = this.#db.transaction(['attempts', 'attemptWrites', 'checkpoints'], 'readwrite');
		await tx.objectStore('attempts').delete([this.namespace, id]);
		const attemptWriteStore = tx.objectStore('attemptWrites');
		for (const value of await attemptWriteStore.index('byAttempt').getAll([this.namespace, id])) {
			await attemptWriteStore.delete(attemptWriteKey(value));
		}
		const checkpointStore = tx.objectStore('checkpoints');
		for (const value of await checkpointStore.index('byAttempt').getAll([this.namespace, id])) {
			await checkpointStore.delete(checkpointKey(value));
		}
		await tx.done;
	}

	async collectGarbage(): Promise<GarbageCollectionResult> {
		const tx = this.#db.transaction(['assets', 'writes', 'attemptWrites'], 'readwrite');
		const used = new Set<string>();
		for (const write of await tx.objectStore('writes').getAll()) {
			if (write.namespace !== this.namespace || write.action !== 'put') continue;
			for (const ref of collectLocalBlobRefs(write.record)) used.add(ref.key);
		}
		for (const write of await tx.objectStore('attemptWrites').getAll()) {
			if (write.namespace !== this.namespace || write.action !== 'put') continue;
			for (const ref of collectLocalBlobRefs(write.record)) used.add(ref.key);
		}
		let deletedAssets = 0;
		for (const asset of await tx.objectStore('assets').getAll()) {
			if (asset.namespace === this.namespace && !used.has(asset.key)) {
				await tx.objectStore('assets').delete([this.namespace, asset.key]);
				deletedAssets += 1;
			}
		}
		await tx.done;
		return { deletedAssets };
	}
}

function publicWorkspace(stored: StoredWorkspace): Workspace {
	const value: Workspace = {
		id: stored.id,
		namespace: stored.namespace,
		schemaVersion: stored.schemaVersion,
		phase: stored.phase,
		revision: stored.revision,
		createdAt: stored.createdAt,
		updatedAt: stored.updatedAt
	};
	if (stored.label !== undefined) value.label = stored.label;
	if (stored.lastPublishedAt !== undefined) value.lastPublishedAt = stored.lastPublishedAt;
	return value;
}

function publicWrite(stored: StoredWrite | StoredAttemptWrite): StagedWrite {
	const value = structuredClone(stored) as unknown as Record<string, unknown>;
	delete value.namespace;
	delete value.workspaceId;
	delete value.attemptId;
	delete value.sequence;
	return value as unknown as StagedWrite;
}

function publicAttempt(stored: StoredAttempt): PublicationAttempt {
	const value: PublicationAttempt = {
		id: stored.id,
		workspaceId: stored.workspaceId,
		workspaceRevision: stored.workspaceRevision,
		targetDid: stored.targetDid,
		status: stored.status,
		createdAt: stored.createdAt,
		updatedAt: stored.updatedAt
	};
	if (stored.error !== undefined) value.error = structuredClone(stored.error);
	return value;
}

function writeKey(value: StoredWrite): [string, string, string, string] {
	return [value.namespace, value.workspaceId, value.collection, value.rkey];
}

function attemptWriteKey(value: StoredAttemptWrite): [string, string, string, string] {
	return [value.namespace, value.attemptId, value.collection, value.rkey];
}

function checkpointKey(value: StoredCheckpoint): [string, string, string, string] {
	return [value.namespace, value.attemptId, value.kind, value.key];
}

function workspaceMissing(id: string): OutboxError {
	return new OutboxError('storage-error', `Workspace ${id} does not exist`);
}

function publicationMissing(id: string): OutboxError {
	return new OutboxError('storage-error', `Publication attempt ${id} does not exist`);
}

export type { StoredAttemptWrite, StoredCheckpoint, StoredAsset };
