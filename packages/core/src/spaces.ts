import { create as createCid, fromString, toString as cidString } from '@atcute/cid';
import type { Did, Nsid } from '@atcute/lexicons';
import { isDid, isNsid, isRecordKey } from '@atcute/lexicons/syntax';
import * as v from '@atcute/lexicons/validations';
import * as TID from '@atcute/tid';
import { collectBlobRefs, isBlobRef, normalizeRecord, replaceBlobRefs } from './normalize.js';
import {
	BlobMissing,
	BlobRateLimited,
	EMPTY_DIGEST,
	MAX_BATCH_WRITES,
	WriteConflict,
	MAX_BLOB_BYTES,
	MAX_RECORD_BYTES,
	MAX_WRITE_REQUEST_BYTES,
	createRemote,
	digestOf,
	encodedSize,
	parseSpaceUri,
	recordCid,
	spaceUri,
	type Remote,
	type RemoteWrite
} from './remote.js';
import {
	Storage,
	databaseName,
	visible,
	restrictSharedCopies,
	type Acknowledgement,
	type LocalOperation,
	type RecordRow,
	type SpaceRow
} from './storage.js';
import {
	SpacesError,
	type AtprotoBlob,
	type BatchOperation,
	type CollectionInput,
	type CollectionValue,
	type ConflictCopy,
	type Entry,
	type Member,
	type OpenSpacesOptions,
	type RecordSchema,
	type RepoSnapshot,
	type SpaceInfo,
	type SpaceRef,
	type SpacesAuth,
	type SpacesErrorCode,
	type SpacesEvent,
	type SpacesListener,
	type SyncOptions,
	type SyncState,
	type WriteOptions
} from './types.js';

/** Spaces worked on at once during a pass. */
const CONCURRENCY = 4;
/** Codes that say nothing about one space: the whole pass stops and backs off. */
const DATASET_ERRORS: ReadonlySet<SpacesErrorCode> = new Set([
	'network',
	'auth-required',
	'permission-required',
	'rate-limited',
	'unsupported',
	'remote-missing',
	'disconnected',
	'busy',
	'storage-error',
	'quota',
	'closed'
]);
const DAY = 24 * 60 * 60 * 1000;
/** `setTimeout` misbehaves beyond 2^31 ms, and no retry should wait longer than this anyway. */
const MAX_DELAY = DAY;
/** How long `eraseSpaces` waits for other tabs to let go of the database. */
const ERASE_TIMEOUT = 5000;
type PassKind = 'push' | 'full';
interface Prepared {
	/** The record as it is sent: blob references carry the MIME type the server stored. */
	value: Record<string, unknown>;
	/** Blobs uploaded for it in this pass: CID → the server's MIME type. */
	uploaded: Map<string, string>;
}
const refOf = (row: { uri: string; authority: Did; key: string }): SpaceRef => ({
	uri: row.uri,
	authority: row.authority,
	key: row.key
});
const byKey = (a: { key: string; authority: string }, b: { key: string; authority: string }) =>
	a.key !== b.key
		? a.key < b.key
			? -1
			: 1
		: a.authority < b.authority
			? -1
			: a.authority > b.authority
				? 1
				: 0;

/**
 * Delete an account's dataset for one space type from this browser, including changes that
 * were never synced. Nothing on the server is touched. Open instances of the dataset, in
 * this tab and others, are closed (they emit `storage-closed`).
 */
export async function eraseSpaces(options: {
	did: Did;
	spaceType: Nsid;
	/** How long to wait for other tabs to close the data, in milliseconds. Default 5000. */
	timeout?: number;
}): Promise<void> {
	if (!isDid(options.did) || !isNsid(options.spaceType))
		throw new TypeError('An account DID and a spaceType NSID are required.');
	if (typeof indexedDB === 'undefined')
		throw new SpacesError('storage-error', 'IndexedDB is unavailable.');
	const name = databaseName({ did: options.did, spaceType: options.spaceType });
	await new Promise<void>((resolve, reject) => {
		const request = indexedDB.deleteDatabase(name);
		let timer: ReturnType<typeof setTimeout> | undefined;
		request.onsuccess = () => {
			clearTimeout(timer);
			resolve();
		};
		request.onerror = () => {
			clearTimeout(timer);
			reject(new SpacesError('storage-error', 'The local data could not be deleted.'));
		};
		// Fires while another connection is still open. Instances of this library close at once
		// and success follows; a tab that never lets go (an old build) must not hang the caller.
		// The deletion stays queued and completes when that tab closes.
		request.onblocked = () => {
			timer ??= setTimeout(
				() =>
					reject(
						new SpacesError(
							'busy',
							'Another tab still has this data open. It is removed once the app’s other tabs are closed.'
						)
					),
				options.timeout ?? ERASE_TIMEOUT
			);
		};
	});
}

/** Open an account's dataset for one space type. Browser-only; no network access. */
export async function openSpaces(options: OpenSpacesOptions): Promise<Spaces> {
	if (!isDid(options.did) || !isNsid(options.spaceType))
		throw new TypeError('An account DID and a spaceType NSID are required.');
	let instance: Spaces | undefined;
	const storage = await Storage.open({ did: options.did, spaceType: options.spaceType }, (type) =>
		instance?.storageEvent(type)
	);
	try {
		instance = new Spaces(storage, options);
		await instance.refresh();
		return instance;
	} catch (error) {
		storage.close();
		throw error;
	}
}

export class Spaces {
	readonly did: Did;
	readonly spaceType: Nsid;
	#storage: Storage;
	#joined = new Map<string, string>();
	#erasable = new Map<string, string>();
	#collections: Nsid[];
	#syncDelay: number;
	#syncInterval: number;
	#connection: { remote: Remote; controller: AbortController } | undefined;
	#selected(row: SpaceRow) {
		return !row.joined || this.#joined.get(row.uri) === row.joined.generation;
	}
	#priorities: string[] = [];
	#wakeWorkers: (() => void) | undefined;
	#running: Promise<void> | undefined;
	#want: PassKind | undefined;
	#closed = false;
	#closing?: Promise<void>;
	#generation = 0;
	#refreshRequest = 0;
	#pushTimer: ReturnType<typeof setTimeout> | undefined;
	#pushDeadline: number | undefined;
	#retryTimer: ReturnType<typeof setTimeout> | undefined;
	#interval: ReturnType<typeof setInterval>;
	#failures = 0;
	#retryAt = 0;
	/** Until then, records that need a new blob upload wait. */
	#blobRetryAt = 0;
	#channel: BroadcastChannel | undefined;
	#listeners = new Set<SpacesListener>();
	#noted = { spaces: new Set<string>(), conflicts: [] as ConflictCopy[] };
	#noteTimer: ReturnType<typeof setTimeout> | undefined;
	#downloads = new Set<Promise<unknown>>();
	#state: SyncState & { personal: NonNullable<SyncState['personal']> } = {
		status: 'local-only',
		...emptyCounts(),
		personal: emptyCounts(),
		conflictCount: 0
	};
	#wake = () => {
		void this.#auto('full', 5000);
	};
	#tick = () => {
		// Several tabs share one schedule: skip when any of them listed recently.
		void this.#auto('full', this.#syncInterval * 0.9);
	};
	#online = () => {
		// Being back online is a reason to try at once.
		if (this.#state.error?.code === 'network') this.#retryAt = 0;
		void this.#auto('full', 5000);
	};

	/** @internal Open through openSpaces. */
	constructor(storage: Storage, options: OpenSpacesOptions) {
		this.#storage = storage;
		this.#collections = [...new Set(options.sharedCollections)].sort();
		if (this.#collections.some((c) => !isNsid(c) || c.startsWith('com.atproto.')))
			throw new SpacesError('invalid-record', 'Expected application collection NSIDs.');
		this.did = options.did;
		this.spaceType = options.spaceType;
		this.#syncDelay = options.syncDelay ?? 2000;
		this.#syncInterval = options.syncInterval ?? 30_000;
		if (typeof BroadcastChannel !== 'undefined') {
			this.#channel = new BroadcastChannel(storage.db.name);
			this.#channel.onmessage = (message: MessageEvent) => {
				if (this.#closed) return;
				const data = message.data as { spaces?: unknown; conflicts?: unknown } | null;
				const spaces = Array.isArray(data?.spaces) ? (data.spaces as SpaceRef[]) : [];
				void this.refresh()
					.then(() => {
						if (this.#closed) return;
						this.#emit({ type: 'changed', spaces, origin: 'tab' });
						if (Array.isArray(data?.conflicts))
							for (const copy of data.conflicts as Array<{ id: string; space: SpaceRef }>)
								this.#emit({ type: 'conflict', id: copy.id, space: copy.space });
						// The other tab may not be connected.
						if (this.#state.pendingCount) this.#schedulePush();
					})
					.catch(() => {});
			};
		}
		if (typeof window !== 'undefined') {
			window.addEventListener('online', this.#online);
			window.addEventListener('focus', this.#wake);
		}
		if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.#wake);
		this.#interval = setInterval(this.#tick, this.#syncInterval);
		(this.#interval as { unref?: () => void }).unref?.();
	}

	// ---- identity ----
	/** Prefer these owned keys, in order, at the next free sync slot. [] clears the hint. */
	prioritize(keys: readonly string[]): void {
		this.#assertOpen();
		this.#priorities = [...new Set(keys.map((key) => this.spaceUri(key)))];
		this.#wakeWorkers?.();
	}
	/** `at:space/{did}/{spaceType}/{key}` for a space this account owns. */
	spaceUri(key: string): string {
		if (!isRecordKey(key)) throw new SpacesError('invalid-record', 'Not a valid space key.');
		return spaceUri(this.did, this.spaceType, key);
	}
	/** Accepts a key of an owned space, or a full space URI of this dataset's type. */
	#resolve(space: string): { uri: string; authority: Did; key: string } {
		if (space.startsWith('at:')) {
			const parsed = parseSpaceUri(space);
			if (!parsed || parsed.spaceType !== this.spaceType)
				throw new SpacesError('invalid-record', 'Not a space of this dataset’s type.');
			return { uri: space, authority: parsed.authority, key: parsed.key };
		}
		return { uri: this.spaceUri(space), authority: this.did, key: space };
	}

	// ---- status and events ----
	getSyncState(): SyncState & { personal: NonNullable<SyncState['personal']> } {
		return structuredClone(this.#state);
	}
	subscribe(listener: SpacesListener): () => void {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}
	#emit(event: SpacesEvent) {
		for (const listener of this.#listeners) {
			try {
				listener(event);
			} catch {
				/* subscribers cannot break saves or sync */
			}
		}
	}
	#assertOpen() {
		if (this.#closed) throw new SpacesError('closed', 'The dataset is closed.');
	}
	/** @internal Recount pending work from storage. */
	async refresh() {
		const request = ++this.#refreshRequest;
		const [rows, counts, conflictCount, meta] = await Promise.all([
			this.#storage.spaces(),
			this.#storage.pendingCounts(),
			this.#storage.conflictCount(),
			this.#storage.meta()
		]);
		if (this.#closed || request !== this.#refreshRequest) return;
		if (request === 1)
			for (const row of rows) if (row.joined) this.#erasable.set(row.uri, row.joined.generation);
		const total = emptyCounts(),
			personal = emptyCounts();
		let unconfirmedSpaces = 0;
		for (const row of rows) {
			if (!this.#selected(row)) continue;
			if (row.joined?.unconfirmed?.length) unconfirmedSpaces++;
			const writes = row.remove ? 0 : (counts.get(row.uri) ?? 0);
			const own = writes + (row.create || row.remove ? 1 : 0);
			for (const count of row.joined ? [total] : [total, personal]) {
				count.pendingCount += own;
				if (own) count.pendingSpaces++;
				if (row.error) count.errorSpaces++;
				if (row.remove) {
					if (row.error)
						count.failedDeletions.push({
							uri: row.uri,
							key: row.key,
							authority: row.authority,
							error: row.error
						});
					continue;
				}
				count.spaceCount++;
				if (isLoading(row)) count.loadingSpaces++;
			}
		}
		const next = {
			...this.#state,
			unconfirmedSpaces,
			...total,
			personal,
			conflictCount,
			...(meta.lastSyncedAt ? { lastSyncedAt: meta.lastSyncedAt } : {})
		};
		const changed = JSON.stringify(next) !== JSON.stringify(this.#state);
		this.#state = next;
		if (changed) this.#emit({ type: 'sync-changed' });
	}
	#setStatus(status: SyncState['status'], error?: SyncState['error']) {
		const { error: _previous, ...rest } = this.#state;
		this.#state = { ...rest, status, ...(error ? { error } : {}) };
		this.#emit({ type: 'sync-changed' });
	}
	async #changed(
		uris: readonly string[],
		origin: 'local' | 'remote',
		conflicts: readonly ConflictCopy[] = []
	) {
		if (this.#closed) return;
		await this.refresh().catch(() => {});
		if (this.#closed) return;
		const spaces: SpaceRef[] = [];
		for (const uri of new Set(uris)) {
			const parsed = parseSpaceUri(uri);
			if (parsed) spaces.push({ uri, authority: parsed.authority, key: parsed.key });
		}
		const copies = conflicts.map((copy) => ({
			id: copy.id,
			space: { uri: copy.space, authority: copy.authority, key: copy.key }
		}));
		if (spaces.length) this.#emit({ type: 'changed', spaces, origin });
		for (const copy of copies) this.#emit({ type: 'conflict', ...copy });
		try {
			this.#channel?.postMessage({ spaces, conflicts: copies });
		} catch {
			/* notifications cannot invalidate writes */
		}
	}
	/** During a pass many spaces settle in quick succession: report them together. */
	#note(uri: string, conflicts: readonly ConflictCopy[] = []) {
		this.#noted.spaces.add(uri);
		this.#noted.conflicts.push(...conflicts);
		this.#noteTimer ??= setTimeout(() => void this.#flush(), 40);
	}
	async #flush() {
		clearTimeout(this.#noteTimer);
		this.#noteTimer = undefined;
		const { spaces, conflicts } = this.#noted;
		if (!spaces.size && !conflicts.length) return;
		this.#noted = { spaces: new Set(), conflicts: [] };
		await this.#changed([...spaces], 'remote', conflicts);
	}
	/** @internal Storage lifecycle notification. */
	storageEvent(type: 'storage-blocked' | 'storage-closed') {
		// Tell subscribers first: close() forgets them.
		this.#emit({ type });
		if (type === 'storage-closed') void this.close();
	}

	// ---- spaces ----
	#info(row: SpaceRow, pendingCount: number): SpaceInfo {
		return {
			uri: row.uri,
			authority: row.authority,
			key: row.key,
			owned: row.authority === this.did,
			...(row.joined ? { shared: row.joined.status } : {}),
			...(visible(row) && row.joined?.unconfirmed?.length
				? { unconfirmedWriters: row.joined.unconfirmed }
				: {}),
			...(visible(row) && row.joined?.writable !== undefined
				? { writable: row.joined.writable }
				: {}),
			state: row.error
				? 'error'
				: row.create
					? 'local'
					: isLoading(row)
						? 'loading'
						: pendingCount || row.joined?.unconfirmed?.length
							? 'pending'
							: 'synced',
			pendingCount,
			...(row.error ? { error: row.error } : {}),
			...(row.lastSyncedAt ? { lastSyncedAt: row.lastSyncedAt } : {}),
			createdAt: row.createdAt
		};
	}
	/** Every space in the dataset, from local storage. Sorted by key, then authority. */
	async spaces(): Promise<SpaceInfo[]> {
		this.#assertOpen();
		const [rows, counts] = await Promise.all([
			this.#storage.spaces(),
			this.#storage.pendingCounts()
		]);
		this.#assertOpen();
		return rows
			.filter((row) => !row.remove && this.#selected(row))
			.sort(byKey)
			.map((row) => this.#info(row, counts.get(row.uri) ?? 0));
	}
	async getSpace(space: string): Promise<SpaceInfo | undefined> {
		this.#assertOpen();
		const { uri } = this.#resolve(space);
		const row = await this.#storage.space(uri);
		if (!row || row.remove || !this.#selected(row)) return undefined;
		return this.#info(row, (await this.#storage.pending(uri)).length);
	}
	/**
	 * Create a space with a member-list policy and no members, owned by the account. Saved
	 * locally at once; created on the server at the next sync. `key` defaults to a new TID.
	 */
	async createSpace(
		options: { key?: string; members?: readonly Member[] } = {}
	): Promise<SpaceInfo> {
		const key = options.key ?? TID.now();
		if (options.members?.length)
			throw new SpacesError(
				'not-implemented',
				'Creating a space with members is not implemented. Add them with members(key).put() once the space is synced.'
			);
		const { created } = await this.#apply([{ type: 'create-space', key }]);
		return this.#info(created[0]!, 0);
	}
	/** Permanently delete a space and everything in it. Queued; deleted on the server at the next sync. */
	deleteSpace(space: string): Promise<void> {
		return this.deleteSpaces([space]);
	}
	/** Delete several spaces in one local transaction. */
	deleteSpaces(spaces: readonly string[]): Promise<void> {
		return this.batch(spaces.map((key) => ({ type: 'delete-space' as const, key })));
	}
	/**
	 * Apply several changes in one local transaction: all of them are saved, or none.
	 * Build record operations with this instance's collection.putOp() / collection.deleteOp().
	 * Remote commits can split even within one space due to size or upload limits.
	 */
	async batch(operations: readonly BatchOperation[]): Promise<void> {
		await this.#apply(operations);
	}
	async #apply(operations: readonly BatchOperation[]) {
		this.#assertOpen();
		const local: LocalOperation[] = operations.map((op) => {
			if (op.type === 'create-space') {
				const { uri, authority, key } = this.#resolve(op.key);
				if (authority !== this.did)
					throw new SpacesError('invalid-record', 'A space can only be created for this account.');
				return { type: 'create-space', uri, authority, key };
			}
			if (op.type === 'delete-space') {
				const { uri, authority } = this.#resolve(op.key);
				if (authority !== this.did)
					throw new SpacesError('not-implemented', 'Only the owner can delete a space.');
				return { type: 'delete-space', uri };
			}
			if (built.get(op) !== this)
				throw new SpacesError(
					'invalid-record',
					'Build record operations with putOp() or deleteOp() on this open dataset.'
				);
			const { uri } = this.#resolve(op.space);
			if (op.options && 'author' in op.options && op.options.author !== this.did)
				throw new SpacesError('unsafe-space', 'Only your own records can be changed.');
			return {
				type: 'write',
				space: uri,
				...(generations.has(op) ? { generation: generations.get(op)! } : {}),
				author: this.did,
				collection: op.collection,
				rkey: op.rkey,
				// The operation is frozen: this is the value that was validated. A copy, so that
				// what callers get back can be changed without touching the operation.
				value: op.type === 'put' ? checkSize(uri, this.did, op, structuredClone(op.value)) : null,
				options: op.options ?? {},
				...(guards.has(op) ? { guard: guards.get(op)! } : {})
			};
		});
		if (!local.length) return { rows: [], created: [], touched: [] };
		const result = await this.#storage.apply(local);
		if (result.touched.length) {
			await this.#changed(result.touched, 'local');
			this.#schedulePush();
		}
		return result;
	}

	// ---- records ----
	/** Typed access to one record collection across the dataset's spaces. */
	collection<S extends RecordSchema>(schema: S): SpaceCollection<S> {
		this.#assertOpen();
		const collection = schema.object.shape.$type.expected;
		if (!isNsid(collection))
			throw new TypeError('Expected an atcute record schema with a literal $type NSID.');
		return new SpaceCollection(this, schema, collection);
	}
	/** @internal Bind batch operations before an erase or rejoin can make them stale. */
	bindGeneration(operation: BatchOperation, space: string) {
		const generation = this.#joined.get(this.#resolve(space).uri);
		if (generation) generations.set(operation, generation);
	}
	/** @internal */
	async read(collection: Nsid, space?: string, rkey?: string, author?: Did): Promise<RecordRow[]> {
		this.#assertOpen();
		let rows: Array<RecordRow | undefined>;
		if (space === undefined) rows = await this.#storage.recordsByCollection(collection);
		else {
			const { uri } = this.#resolve(space);
			rows =
				rkey === undefined
					? (await this.#storage.recordsBySpace(uri)).filter((row) => row.collection === collection)
					: [await this.#storage.record(uri, author ?? this.did, collection, rkey)];
		}
		return this.#visible(
			rows.filter((row): row is RecordRow => !!row && !row.deleted),
			false
		);
	}
	async #visible<T extends { space: string; collection: Nsid }>(rows: T[], conflicts = true) {
		const keys = new Set(rows.map((row) => row.space));
		const spaces = new Map<string, SpaceRow>();
		if (keys.size === 1) {
			const row = await this.#storage.space(rows[0]!.space);
			if (row) spaces.set(row.uri, row);
		} else if (keys.size) for (const row of await this.#storage.spaces()) spaces.set(row.uri, row);
		this.#assertOpen();
		return rows.filter(({ space, collection }) => {
			const row = spaces.get(space);
			return !row
				? conflicts && !this.#joined.has(space) && this.#resolve(space).authority === this.did
				: visible(row) &&
						row.joined?.generation === this.#joined.get(space) &&
						(!row.joined || conflicts || row.joined.collections.includes(collection));
		});
	}
	/** @internal */
	async write(operation: BatchOperation): Promise<RecordRow | undefined> {
		// The row as committed, not a second read that another write could get in front of.
		return (await this.#apply([operation])).rows[0];
	}

	// ---- blobs ----
	readonly blobs = {
		/**
		 * Store bytes locally and return the blob reference to put in a record. The CID is the
		 * raw SHA-256 CID of the bytes, so it is final before anything is uploaded.
		 */
		add: async (blob: Blob): Promise<AtprotoBlob> => {
			this.#assertOpen();
			if (!blob.type || blob.size > MAX_BLOB_BYTES)
				throw new SpacesError(
					'invalid-record',
					'Blobs need a MIME type and must not exceed 32 MiB.'
				);
			const cid = cidString(await createCid(0x55, new Uint8Array(await blob.arrayBuffer())));
			this.#assertOpen();
			await this.#storage.putBlob(cid, blob, false);
			this.#assertOpen();
			return { $type: 'blob', ref: { $link: cid }, mimeType: blob.type, size: blob.size };
		},
		/**
		 * Bytes from the local cache, else downloaded from `space` and cached.
		 * `cachedOnly` never touches the network and returns `undefined` on a miss.
		 */
		get: (
			ref: AtprotoBlob,
			options: { space?: string; author?: Did; cachedOnly?: boolean } = {}
		): Promise<Blob | undefined> => {
			const operation = this.#getBlob(ref, options);
			this.#downloads.add(operation);
			const done = () => this.#downloads.delete(operation);
			void operation.then(done, done);
			return operation;
		},
		/** Download blobs ahead of time so they are available offline. */
		prefetch: async (refs: readonly AtprotoBlob[], options: { space: string; author?: Did }) => {
			for (const ref of refs) await this.blobs.get(ref, options);
		},
		/** Drop cached bytes that no record or conflict copy refers to and that are older than a day. */
		prune: async (options: { olderThan?: number } = {}): Promise<number> => {
			this.#assertOpen();
			return this.#storage.pruneBlobs(
				(value) => collectBlobRefs(value).map((ref) => ref.ref.$link),
				Date.now() - (options.olderThan ?? DAY)
			);
		}
	};
	async #authorityBlob(row: SpaceRow, ref: AtprotoBlob, cachedOnly: boolean) {
		const generation = this.#generation;
		const active = () => {
			this.#assertOpen();
			if (generation !== this.#generation || !this.#selected(row))
				throw new SpacesError('disconnected', 'The selection changed.');
		};
		if (
			!isBlobRef(ref) ||
			!Number.isSafeInteger(ref.size) ||
			ref.size < 0 ||
			ref.size > MAX_BLOB_BYTES
		)
			throw new SpacesError('invalid-record', 'Invalid shared blob reference.');
		ref = { $type: 'blob', ref: { $link: ref.ref.$link }, size: ref.size, mimeType: ref.mimeType };
		const cached = await this.#storage.authorityBlob(row, ref, active);
		active();
		if (cached) return new Blob([cached], { type: ref.mimeType });
		if (cachedOnly) return undefined;
		const connection = this.#connection;
		if (!connection) throw new SpacesError('disconnected', 'Connect to download this blob.');
		const { authorize, budget } = await import('./shared-remote.js');
		const guard = async () => {
			active();
			const current = await this.#storage.space(row.uri);
			if (
				!current?.joined ||
				!this.#selected(current) ||
				current.joined.status !== 'active' ||
				current.joined.accessEpoch !== row.joined?.accessEpoch
			)
				throw new SpacesError('closed', 'Stale shared Space.');
			active();
		};
		try {
			const access = await authorize(
				row,
				connection.remote.auth,
				connection.controller.signal,
				guard,
				budget()
			);
			const bytes = await access.authorityBlob(ref.ref.$link, ref.size);
			await verifyBlob(ref, bytes);
			active();
			const blob = new Blob([bytes], { type: ref.mimeType });
			await this.#storage.authorityBlob(row, ref, active, await blob.arrayBuffer());
			active();
			return blob;
		} catch (cause) {
			active();
			const error = toError(cause);
			if (error.code === 'access-lost' || error.code === 'access-unconfirmed') {
				await this.#storage.sharedResult(undefined, row, {
					code: error.code,
					message: error.message
				});
				await this.#changed([row.uri], 'remote');
			}
			throw error;
		}
	}
	async #getBlob(
		ref: AtprotoBlob,
		options: { space?: string; author?: Did; cachedOnly?: boolean }
	): Promise<Blob | undefined> {
		this.#assertOpen();
		if (options.space) {
			const generation = this.#generation;
			const { uri, authority } = this.#resolve(options.space);
			const selection = this.#joined.get(uri);
			const row = await this.#storage.space(uri);
			if (authority !== this.did) {
				if (generation !== this.#generation)
					throw new SpacesError('disconnected', 'Connection changed.');
				if (
					!row?.joined?.authorityOnly ||
					row.joined.generation !== selection ||
					options.author !== authority ||
					!this.#selected(row)
				)
					throw new SpacesError('access-unconfirmed', 'Select the authority and Space first.');
				return this.#authorityBlob(row, ref, !!options.cachedOnly);
			}
			if (row?.joined) throw new SpacesError('unsupported', 'Use personal mode for owner blobs.');
		}
		const cid = ref.ref.$link;
		const cached = await this.#storage.blob(cid);
		this.#assertOpen();
		if (cached) return new Blob([cached.bytes], { type: ref.mimeType || cached.mimeType });
		if (options.cachedOnly) return undefined;
		if (options.space === undefined)
			throw new SpacesError(
				'missing-blob',
				'This blob is not cached. Name its space to download it.'
			);
		const { uri, authority } = this.#resolve(options.space);
		const connection = this.#connection;
		if (!connection)
			throw new SpacesError('disconnected', 'This blob is not cached. Connect to download it.');
		const { signal } = connection.controller;
		let bytes: Uint8Array<ArrayBuffer>;
		try {
			bytes = await connection.remote.getBlob(uri, options.author ?? authority, ref, signal);
		} catch (error) {
			this.#assertOpen();
			if (signal.aborted) throw new SpacesError('disconnected', 'The connection changed.');
			throw error instanceof SpacesError
				? error
				: new SpacesError('network', 'The blob could not be downloaded.');
		}
		await verifyBlob(ref, bytes);
		this.#assertOpen();
		const blob = new Blob([bytes], { type: ref.mimeType });
		await this.#storage.putBlob(cid, blob, true);
		this.#assertOpen();
		return blob;
	}

	/** Explicit recovery only. No sync, rejoin or collection query reads this store. */
	readonly drafts = {
		list: async () => {
			this.#assertOpen();
			const rows = await this.#storage.drafts();
			this.#assertOpen();
			return rows;
		},
		discard: async (id: string) => {
			this.#assertOpen();
			const uri = await this.#storage.discardDraft(id);
			if (uri) await this.#changed([uri], 'local');
		}
	};

	// ---- conflict copies ----
	readonly conflicts = {
		/** Losing local versions, oldest first. Kept until resolved. */
		list: async (options: { space?: string } = {}): Promise<ConflictCopy[]> => {
			this.#assertOpen();
			const rows = await this.#storage.conflicts(
				options.space === undefined ? undefined : this.#resolve(options.space).uri
			);
			return this.#visible(rows.sort((a, b) => a.at - b.at));
		},
		/** Discard a copy, after the app has merged or kept what it needs from it. */
		resolve: async (id: string): Promise<void> => {
			this.#assertOpen();
			const copy = await this.#storage.resolveConflict(id);
			if (copy) await this.#changed([copy.space], 'local');
		}
	};

	// ---- sharing seams ----
	/**
	 * A space's member list. Owner-only and online-only: these call the server directly and
	 * are not queued. Needs the `manage=update` grant for `put` and `remove`.
	 *
	 * shareReadOnly grants read access to the whole private Space, without changing policy.
	 */
	members(space: string) {
		const { uri, authority } = this.#resolve(space);
		// The authority retains access independently of any member-list entry.
		const restrict = (dids: readonly Did[], action: 'pause' | 'purge') =>
			restrictSharedCopies(
				this.spaceType,
				uri,
				dids.filter((did) => did !== authority),
				action
			);
		const online = () => {
			this.#assertOpen();
			if (authority !== this.did)
				throw new SpacesError('not-implemented', 'Only the owner can manage a space’s members.');
			if (!this.#connection) throw new SpacesError('auth-required', 'Connect to manage members.');
			return this.#connection;
		};
		return {
			list: async (): Promise<Member[]> => {
				const { remote, controller } = online();
				return remote.listMembers(uri, controller.signal);
			},
			shareReadOnly: async (did: Did): Promise<void> => {
				const { remote, controller } = online();
				if (!isDid(did) || did === authority)
					throw new SpacesError('invalid-record', 'Expected another account DID.');
				const info = await this.getSpace(uri);
				if (!info || info.shared || info.state !== 'synced')
					throw new SpacesError('busy', 'Sync the personal Space before sharing.');
				await remote.checkPolicy(uri, controller.signal, true);
				controller.signal.throwIfAborted();
				await remote.putMembers(uri, [{ did, read: true, write: false }], controller.signal);
				await restrict([did], 'pause');
			},
			put: async (members: readonly Member[]): Promise<void> => {
				const { remote, controller } = online();
				for (let i = 0; i < members.length; i += 100) {
					const chunk = members.slice(i, i + 100).map((member) => ({ ...member }));
					await remote.putMembers(uri, chunk, controller.signal);
					// Last grant per DID wins within this acknowledged commit.
					const final = new Map(chunk.map((member) => [member.did, member]));
					await restrict(
						[...final.values()].filter((m) => !m.read).map((m) => m.did),
						'purge'
					);
					await restrict(
						[...final.values()].filter((m) => m.read && !m.write).map((m) => m.did),
						'pause'
					);
				}
			},
			remove: async (dids: readonly Did[]): Promise<void> => {
				const { remote, controller } = online();
				for (let i = 0; i < dids.length; i += 100) {
					const chunk = dids.slice(i, i + 100);
					await remote.removeMembers(uri, chunk, controller.signal);
					await restrict(chunk, 'purge');
				}
			}
		};
	}
	/** Select a shared Space for this instance. Never changes policy or membership. */
	async joinSpace(uri: string, options: { authorityOnly?: boolean } = {}): Promise<SpaceInfo> {
		this.#assertOpen();
		if (!uri.startsWith('at:space/') || !this.#collections.length)
			throw new SpacesError(
				'invalid-record',
				'Expected a full Space URI and configured sharedCollections.'
			);
		if (!this.#channel)
			throw new SpacesError('unsupported', 'Shared Spaces require BroadcastChannel.');
		const ref = this.#resolve(uri);
		if (ref.authority === this.did && this.#running) await this.#running.catch(() => {});
		this.#assertOpen();
		if (options.authorityOnly && ref.authority === this.did)
			throw new SpacesError('unsafe-space', 'Use the personal Space for your own records.');
		const row = await this.#storage.join(ref, this.#collections, options.authorityOnly);
		this.#assertOpen();
		this.#joined.set(uri, row.joined!.generation);
		await this.#changed([uri], 'local');
		if (this.#connection) this.#timer('full', 25);
		return this.#info(row, (await this.#storage.pending(uri)).length);
	}
	/** Explicit local erasure, including unsent changes. No remote effects. */
	async forgetSpace(uri: string) {
		this.#assertOpen();
		const generation = this.#joined.get(uri) ?? this.#erasable.get(uri);
		if (!generation) throw new SpacesError('closed', 'No current shared copy for this URI.');
		await this.#storage.forget(uri, generation);
		if (this.#joined.get(uri) === generation) this.#joined.delete(uri);
		this.#erasable.delete(uri);
		await this.#changed([uri], 'local');
	}
	/** Verified writers, not members or a proof of access. */
	async writers(space: string): Promise<Did[]> {
		this.#assertOpen();
		const row = await this.#storage.space(this.#resolve(space).uri);
		this.#assertOpen();
		return row?.joined && visible(row) && row.joined.generation === this.#joined.get(row.uri)
			? (Object.keys(row.joined.writers).sort() as Did[])
			: [];
	}

	// ---- connection ----
	/** Attach the account's authenticated client and start syncing. */
	async connect(auth: SpacesAuth): Promise<void> {
		this.#assertOpen();
		if (auth.did !== this.did)
			throw new SpacesError('unsafe-space', 'This dataset belongs to another account.');
		const remote = createRemote(auth, this.spaceType);
		const generation = ++this.#generation;
		await this.#stop();
		this.#assertOpen();
		if (generation !== this.#generation)
			throw new SpacesError('disconnected', 'A newer connection replaced this one.');
		this.#connection = { remote, controller: new AbortController() };
		this.#failures = 0;
		this.#retryAt = 0;
		// A session is not proof of a successful synchronization.
		this.#setStatus('idle');
		this.#timer('full', 25);
	}
	/** Stop syncing. The dataset stays open and editable. */
	async disconnect(): Promise<void> {
		this.#assertOpen();
		const generation = ++this.#generation;
		await this.#stop();
		if (!this.#closed && generation === this.#generation) this.#setStatus('local-only');
	}
	async #stop() {
		clearTimeout(this.#pushTimer);
		clearTimeout(this.#retryTimer);
		clearTimeout(this.#noteTimer);
		this.#pushTimer = this.#retryTimer = this.#noteTimer = this.#pushDeadline = undefined;
		this.#want = undefined;
		const connection = this.#connection;
		this.#connection = undefined;
		connection?.controller.abort();
		await this.#running?.catch(() => {});
		await Promise.allSettled([...this.#downloads]);
	}
	/** Close the instance. Local data and pending work stay in IndexedDB. Idempotent. */
	close(): Promise<void> {
		if (this.#closed) return this.#closing ?? Promise.resolve();
		this.#closed = true;
		this.#joined.clear();
		++this.#generation;
		clearInterval(this.#interval);
		this.#channel?.close();
		this.#channel = undefined;
		if (typeof window !== 'undefined') {
			window.removeEventListener('online', this.#online);
			window.removeEventListener('focus', this.#wake);
		}
		if (typeof document !== 'undefined')
			document.removeEventListener('visibilitychange', this.#wake);
		this.#setStatus('closed');
		this.#listeners.clear();
		return (this.#closing = this.#stop().finally(() => this.#storage.close()));
	}

	// ---- scheduling ----
	#schedulePush() {
		if (this.#closed || !this.#connection) return;
		const now = Date.now();
		// Debounced, but a steady stream of edits is still sent every five delays.
		this.#pushDeadline ??= now + this.#syncDelay * 5;
		clearTimeout(this.#pushTimer);
		this.#pushTimer = setTimeout(
			() => {
				this.#pushTimer = this.#pushDeadline = undefined;
				void this.#auto('push');
			},
			Math.max(0, Math.min(now + this.#syncDelay, this.#pushDeadline) - now)
		);
		(this.#pushTimer as { unref?: () => void }).unref?.();
	}
	#timer(kind: PassKind, delay: number, fresh = 0) {
		clearTimeout(this.#retryTimer);
		this.#retryTimer = setTimeout(
			() => {
				this.#retryTimer = undefined;
				void this.#auto(kind, fresh);
			},
			Math.min(Math.max(delay, 0), MAX_DELAY)
		);
		(this.#retryTimer as { unref?: () => void }).unref?.();
	}
	/**
	 * A pass nobody awaits: respects backoff, never throws. `fresh`: skip a full pass when
	 * one completed (in any tab) less than this many milliseconds ago.
	 */
	async #auto(kind: PassKind, fresh = 0) {
		if (this.#closed || !this.#connection) return;
		if (this.#running) {
			if (kind === 'full' || !this.#want) this.#want = kind;
			return;
		}
		const now = Date.now();
		// A clock set back must not stretch a backoff.
		if (this.#retryAt - now > MAX_DELAY) this.#retryAt = now + MAX_DELAY;
		if (now < this.#retryAt) {
			if (!this.#retryTimer) this.#timer('full', this.#retryAt - now);
			return;
		}
		if (kind === 'full' && fresh) {
			if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
			const last = (await this.#storage.meta().catch(() => undefined))?.lastFullAt ?? 0;
			// A negative age means the clock was set back: do not wait for it to catch up.
			const age = Date.now() - last;
			if (!this.#joined.size && age >= 0 && age < fresh) return;
			if (this.#closed || !this.#connection || this.#running) return;
		}
		await this.#start(kind, false, {}).catch(() => {});
	}
	/**
	 * Run one full pass now and wait for it: list the server's spaces, fetch the ones that
	 * changed, and send everything pending. Rejects when the pass could not complete; failures
	 * of single spaces do not reject and are reported on `SpaceInfo.error`.
	 */
	async sync(options: SyncOptions = {}): Promise<void> {
		this.#assertOpen();
		options = { ...options };
		const consent = options.resumePending && this.#joined.get(options.resumePending);
		const connection = this.#connection;
		while (this.#running) await this.#running.catch(() => {});
		if (
			options.resumePending &&
			(!consent ||
				this.#joined.get(options.resumePending) !== consent ||
				connection !== this.#connection)
		)
			throw new SpacesError('closed', 'Stale shared consent.');
		this.#assertOpen();
		if (!this.#connection)
			throw new SpacesError(
				'auth-required',
				'Connect an authenticated session to sync. Local data remains available.'
			);
		this.#failures = 0;
		this.#retryAt = 0;
		await this.#start('full', true, options);
	}
	async #start(kind: PassKind, explicit: boolean, options: SyncOptions) {
		const connection = this.#connection!;
		clearTimeout(this.#retryTimer);
		this.#retryTimer = undefined;
		if (kind === 'full') {
			// A full pass also sends everything pending.
			this.#want = undefined;
			clearTimeout(this.#pushTimer);
			this.#pushTimer = this.#pushDeadline = undefined;
		}
		const running = this.#pass(kind, explicit, options, connection);
		this.#running = running;
		try {
			await running;
		} finally {
			if (this.#running === running) this.#running = undefined;
			const want = this.#want;
			this.#want = undefined;
			if (want && !this.#closed && this.#connection === connection) this.#timer(want, 25);
		}
	}

	// ---- synchronization ----
	async #pass(
		kind: PassKind,
		explicit: boolean,
		options: SyncOptions,
		connection: { remote: Remote; controller: AbortController }
	) {
		const { remote } = connection;
		const pass = new AbortController(),
			abort = () => pass.abort();
		connection.controller.signal.addEventListener('abort', abort, { once: true });
		if (connection.controller.signal.aborted) pass.abort();
		const signal = pass.signal,
			owner = crypto.randomUUID();
		let acquired = false,
			leaseLost = false,
			heartbeat: ReturnType<typeof setInterval> | undefined,
			unlock: (() => Promise<void>) | undefined;
		const active = () => {
			if (leaseLost) throw new SpacesError('busy', 'The synchronization lease was lost.');
			if (signal.aborted || this.#closed || this.#connection !== connection)
				throw new SpacesError('disconnected', 'The connection changed.');
		};
		try {
			// Where Web Locks exist, holding the dataset's lock proves no live tab is syncing, so a
			// lease left behind by a closed or reloaded tab does not have to run out first.
			const lock = await webLock(this.#storage.db.name);
			if (lock === false) throw new SpacesError('busy', 'Another tab is syncing this dataset.');
			unlock = lock;
			if (!(await this.#storage.lease(owner, false, false, !!lock)))
				throw new SpacesError('busy', 'Another tab is syncing this dataset.');
			acquired = true;
			heartbeat = setInterval(() => {
				void this.#storage
					.lease(owner, false, true)
					.then((held) => {
						if (!held) throw new Error();
					})
					.catch(() => {
						leaseLost = true;
						pass.abort();
					});
			}, 5000);
			(heartbeat as { unref?: () => void }).unref?.();
			active();
			this.#setStatus('syncing');

			const listed = kind === 'full' ? new Map<string, { digest: string }>() : undefined;
			const [rows, counts] = await Promise.all([
				this.#storage.spaces(),
				this.#storage.pendingCounts()
			]);
			const now = Date.now();
			const local = new Map(rows.map((row) => [row.uri, row]));
			const jobs = new Map<string, SpaceRow>();
			// Only one shared projection is staged at a time, even in a four-worker pass.
			let sharedQueue = Promise.resolve();
			const enqueue = (row: SpaceRow) => {
				if (
					row.joined &&
					(row.joined.status === 'lost' ||
						(!listed && row.joined.status === 'paused') ||
						this.#joined.get(row.uri) !== row.joined.generation)
				)
					return;
				const digest = listed?.get(row.uri)?.digest;
				const work =
					(row.joined && listed) ||
					row.create ||
					row.remove ||
					counts.has(row.uri) ||
					(row.remote &&
						listed !== undefined &&
						(digest === undefined ||
							digest !== row.digest ||
							row.policyCheckedAt === undefined ||
							// What failed may have resolved itself (the server went back, the
							// record that needed an upload was deleted): a space in sync clears it.
							!!row.error));
				// A space that keeps failing waits its turn, unless the user asked.
				if (work && (explicit || !row.retryAt || row.retryAt <= now)) jobs.set(row.uri, row);
			};

			// The producer and four workers share one notification. A worker claims a job
			// synchronously; changing the preference never restarts work already claimed.
			let wake!: () => void;
			const wait = () =>
				new Promise<void>((resolve) => {
					wake = resolve;
				});
			let changed = wait();
			const notify = () => {
				wake();
				changed = wait();
			};
			this.#wakeWorkers = notify;
			let listing = !!listed,
				done = false;
			const probing = new Set<string>(),
				tried = new Set<string>();
			const discover = async (uris: string[]) => {
				const unknown = uris.filter((uri) => !local.get(uri)?.remote);
				if (unknown.length) {
					for (const row of await this.#storage.discover(
						owner,
						unknown.map((uri) => this.#resolve(uri))
					)) {
						local.set(row.uri, row);
						this.#note(row.uri);
					}
				}
				for (const uri of uris) {
					const row = local.get(uri)!;
					// Defer pending writes and deletes (which can shift a cursor) until pagination ends.
					if (!row.remove && !counts.has(uri)) enqueue(row);
				}
				notify();
			};
			const produce = async () => {
				if (listed) {
					for await (const page of remote.listSpaces(signal)) {
						active();
						const ready: string[] = [];
						for (const [uri, view] of page) {
							if (listed.has(uri))
								throw new SpacesError('invalid-snapshot', 'Duplicate space in listing.');
							listed.set(uri, view);
							if (!probing.has(uri)) ready.push(uri);
						}
						await discover(ready);
					}
					listing = false;
					while (probing.size) {
						active();
						await changed;
					}
					active();
					if (
						!options.acceptRemoteDeletions &&
						!listed.size &&
						[...local.values()].filter((row) => row.remote && !row.remove && !row.joined).length >=
							2
					)
						throw new SpacesError(
							'remote-missing',
							'The server lists no spaces of this type, though several were synced before. Nothing was removed here.'
						);
				}
				for (const row of local.values()) {
					if (!listed?.has(row.uri) || row.remove || counts.has(row.uri)) enqueue(row);
				}
				done = true;
				notify();
			};
			// Only speculate for uncached keys. A probe reserves its URI across page arrival.
			// Missing/unsafe hints create no rows; listed spaces still get normal error handling.
			const probe = async (uri: string) => {
				tried.add(uri);
				probing.add(uri);
				try {
					await remote.checkPolicy(uri, signal);
					const digest = (await remote.latestDigest(uri, signal)) ?? EMPTY_DIGEST;
					const snapshot =
						digest === EMPTY_DIGEST ? { digest, records: [] } : await remote.getRepo(uri, signal);
					if (snapshot.digest === digest) {
						active();
						const row = await this.#storage.prefetch(owner, this.#resolve(uri), snapshot);
						if (row) {
							local.set(uri, row);
							this.#note(uri);
						}
					}
				} catch (cause) {
					if (DATASET_ERRORS.has(toError(cause).code) || signal.aborted) throw cause;
				}
				if (listed?.has(uri)) await discover([uri]);
				probing.delete(uri);
				notify();
			};
			const worker = async () => {
				while (true) {
					active();
					const preferred = this.#priorities.find(
						(uri) =>
							jobs.has(uri) ||
							(listing &&
								tried.size < CONCURRENCY &&
								!tried.has(uri) &&
								!local.has(uri) &&
								!listed?.has(uri))
					);
					if (preferred && !jobs.has(preferred)) {
						await probe(preferred);
						continue;
					}
					const row = preferred ? jobs.get(preferred) : jobs.values().next().value;
					if (!row) {
						if (done) return;
						await changed;
						continue;
					}
					jobs.delete(row.uri);
					try {
						active();
						if (row.joined) {
							const { syncJoined } = await import('./shared.js');
							const run = sharedQueue.then(() =>
								syncJoined(
									this.#storage,
									owner,
									row,
									remote.auth,
									signal,
									options.resumePending === row.uri,
									(copies) => this.#note(row.uri, copies)
								)
							);
							sharedQueue = run.catch(() => {});
							await run;
							active();
							await this.#storage.sharedResult(owner, row);
							this.#note(row.uri);
							continue;
						}
						await this.#syncSpace(row, listed, owner, remote, signal);
						active();
						await this.#storage.spaceResult(owner, row.uri, undefined);
					} catch (cause) {
						const error = toError(cause);
						if (
							row.joined &&
							!signal.aborted &&
							!['busy', 'closed', 'disconnected', 'storage-error', 'quota'].includes(error.code)
						) {
							// SDK transport wrappers can turn an interrupted generation guard into network.
							if (error.code === 'network') await this.#storage.guardJoined(owner, row);
							await this.#storage.sharedResult(
								owner,
								row,
								{ code: error.code, message: error.message },
								Date.now() + Math.min(30_000 * 2 ** row.attempts, 3600000)
							);
							this.#note(row.uri);
							continue;
						}
						// The upload limit concerns only records with new blobs: the pass goes on.
						const uploads = error instanceof BlobRateLimited;
						if ((DATASET_ERRORS.has(error.code) && !uploads) || signal.aborted) {
							throw error;
						}
						// Confirm a disappearance in a full pass.
						if (error.code === 'space-missing' && kind === 'push') this.#want = 'full';
						const delay = Math.min(30_000 * 2 ** row.attempts, 60 * 60 * 1000);
						// A refusal from any request, not only a policy reading, makes the space
						// unchecked again (the storage clears `policyCheckedAt` with it).
						await this.#storage
							.spaceResult(
								owner,
								row.uri,
								{ code: error.code, message: error.message },
								uploads ? this.#blobRetryAt : Date.now() + delay
							)
							.catch(() => {});
					}
					this.#note(row.uri);
				}
			};
			const tasks = [produce(), ...Array.from({ length: CONCURRENCY }, worker)];
			try {
				await Promise.all(tasks);
			} catch (error) {
				pass.abort();
				notify();
				await Promise.allSettled(tasks);
				throw error;
			} finally {
				this.#wakeWorkers = undefined;
			}
			active();
			await this.#storage.completed(owner, kind === 'full');
			this.#failures = 0;
			this.#retryAt = 0;
			await this.#flush();
			await this.refresh();
			active();
			this.#setStatus('idle');
		} catch (cause) {
			if (connection.controller.signal.aborted || this.#closed || this.#connection !== connection) {
				if (explicit)
					throw new SpacesError(
						this.#closed ? 'closed' : 'disconnected',
						'The sync was interrupted.'
					);
				return; // disconnect() and close() set the status themselves
			}
			const error = leaseLost
				? new SpacesError('busy', 'The synchronization lease was lost.')
				: toError(cause);
			if (error.code === 'busy') {
				// Another tab is doing the work; this is not a failure. Look again shortly, and
				// skip the listing if that tab completed one in the meantime.
				this.#setStatus('idle');
				this.#timer(kind, 5000, 15_000);
			} else {
				this.#failures++;
				const backoff = Math.min(5000 * 2 ** (this.#failures - 1), 10 * 60 * 1000);
				this.#retryAt = Math.min(
					Math.max(Date.now() + backoff, error.retryAt ?? 0),
					Date.now() + MAX_DELAY
				);
				this.#setStatus('error', { code: error.code, message: error.message });
				this.#timer('full', this.#retryAt - Date.now());
			}
			await this.#flush().catch(() => {});
			await this.refresh().catch(() => {});
			if (explicit) throw error;
		} finally {
			clearInterval(heartbeat);
			connection.controller.signal.removeEventListener('abort', abort);
			if (acquired) await this.#storage.lease(owner, true).catch(() => {});
			// Wait until the lock is really free, so the next pass of this tab cannot find it held.
			await unlock?.();
		}
	}
	/**
	 * Bring one space in line with the server: delete or create it, check its policy, pull if
	 * it moved, then push.
	 *
	 * The server has no compare-and-swap for space records, so "did it change?" is asked as
	 * late as possible: after blobs are uploaded and directly before the write, with a fresh
	 * `getLatestCommit` and not the listing from the start of the pass.
	 */
	async #syncSpace(
		row: SpaceRow,
		/** The server's listing, in a full pass. */
		listed: ReadonlyMap<string, { digest: string }> | undefined,
		owner: string,
		remote: Remote,
		signal: AbortSignal
	) {
		const { uri } = row;
		const listedDigest = listed?.get(uri)?.digest;
		const empty = (): RepoSnapshot => ({ digest: EMPTY_DIGEST, records: [] });
		/** Read the policy. A refusal is stored, so that no tab writes to the space after it. */
		const readPolicy = async () => {
			try {
				await remote.checkPolicy(uri, signal);
			} catch (error) {
				if (error instanceof SpacesError && error.code === 'unsafe-space')
					await this.#storage.policyRefused(owner, uri);
				throw error;
			}
		};

		// A successful listing can still be incomplete. Never discard local records on
		// that evidence alone, and always take pending deletes through the normal checks.
		if (row.remote && !row.remove && listed && !listed.has(uri)) {
			try {
				await readPolicy();
			} catch (error) {
				if (!(error instanceof SpacesError) || error.code !== 'space-missing') throw error;
				const copies = await this.#storage.spaceRemoved(owner, uri, 'remote');
				this.#note(uri, copies);
				return;
			}
			throw new SpacesError(
				'invalid-snapshot',
				'The server omitted an existing space from its listing.'
			);
		}

		if (row.remove) {
			// What this browser last saw of it. Never seen = it must still be empty.
			const seen = row.digest ?? EMPTY_DIGEST;
			// Its state and its policy, together: a space that is not private (any more) is left
			// untouched, also when it is empty and so shows no other sign of having changed.
			let refused: SpacesError | undefined,
				gone = false;
			const isCode = (error: unknown, code: SpacesErrorCode) =>
				error instanceof SpacesError && error.code === code;
			const [latest] = await together(
				remote.latestDigest(uri, signal).catch((error: unknown) => {
					if (isCode(error, 'space-missing')) return undefined;
					throw error;
				}),
				readPolicy().catch((error: unknown) => {
					if (isCode(error, 'unsafe-space')) refused = error as SpacesError;
					else if (isCode(error, 'space-missing')) gone = true;
					else throw error;
				})
			);
			// Deleted already, or never created there: what was asked for.
			if (gone) {
				await this.#storage.spaceRemoved(owner, uri, 'local');
				return;
			}
			// No repo of the account in it: never written to, or emptied. Nothing unseen is lost.
			const now = latest ?? seen;
			if (refused || now !== seen) {
				// Refused: it comes back like a space of another kind, shown with the reason.
				// Changed on the server since this browser last saw it: do not delete unseen work.
				// Fetch first, so a failure leaves the delete pending and not an empty space.
				const snapshot = refused
					? undefined
					: now === EMPTY_DIGEST
						? empty()
						: await remote.getRepo(uri, signal);
				const result = await this.#storage.cancelRemove(owner, uri, this.did, snapshot);
				if (result.changed) this.#note(uri, result.conflicts);
				if (refused) throw refused;
				return;
			}
			await remote.deleteSpace(uri, signal);
			await this.#storage.spaceRemoved(owner, uri, 'local');
			return;
		}

		let known = row.digest,
			fresh = false;
		const checked = row.create ? undefined : row.policyCheckedAt;
		if (row.create) {
			// `false`: another device created the same key first. Its space is used like any
			// other space this browser did not create: checked, then its content wins.
			fresh = await remote.createSpace(row.key, signal);
			await this.#storage.spaceCreated(owner, uri, fresh, EMPTY_DIGEST);
			known = fresh ? EMPTY_DIGEST : undefined;
		}
		// The policy was read after the last look at the space's state.
		let verified = fresh;
		const verify = async () => {
			await readPolicy();
			await this.#storage.policyChecked(owner, uri);
			verified = true;
		};
		const own = async () => (await this.#storage.pending(uri)).filter((r) => r.author === this.did);
		let pending = await own();
		// Nothing is read from a space that is not known to be private, and nothing is uploaded
		// for one that was refused.
		if (!fresh && checked === undefined) await verify();

		// Uploads first: they can take long and do not depend on the space's state.
		const prepared = new Map<number, Prepared>();
		let limited: BlobRateLimited | undefined,
			// Uploading takes time, in which the space can change on the server. Also an upload
			// that was then refused by the upload limit.
			uploaded = false;
		const uploading = () => {
			uploaded = true;
		};
		for (const record of pending) {
			if (record.deleted) continue;
			try {
				prepared.set(
					record.revision,
					await this.#prepare(record, remote, signal, false, uploading)
				);
			} catch (error) {
				if (!(error instanceof BlobRateLimited)) throw error;
				limited = error;
			}
		}
		// What can go out now; records whose images the upload limit holds back cannot.
		const ready = pending.some((r) => r.deleted || prepared.has(r.revision));
		/**
		 * Right before a write: the space's state and its policy, read together. Whatever changed
		 * (a write elsewhere, the space deleted and made again, its policy made public in place)
		 * is seen before anything is sent, at the cost of one request and no extra waiting.
		 */
		const recheck = async () => {
			verified = false;
			const [digest] = await together(remote.latestDigest(uri, signal), verify());
			return digest;
		};

		for (let attempt = 0; ; attempt++) {
			if (signal.aborted) throw new SpacesError('disconnected', 'The connection changed.');
			// A space this pass just created, with nothing uploaded since, is known as it is.
			if (!(fresh && attempt === 0 && !uploaded)) {
				const writing = ready || attempt > 0;
				let digest = listedDigest;
				// Pending, but nothing can go out (images held back) and no listing: nothing to do.
				if (!writing && digest === undefined && pending.length) break;
				if (digest === undefined || writing) {
					digest = writing ? await recheck() : await remote.latestDigest(uri, signal);
					if (digest === undefined) {
						// No repo of the account in it. If it had records, the space is gone, or was
						// deleted and made again empty: the policy reading tells which (a space that is
						// gone is `space-missing`, a public one is refused).
						if (known !== undefined && known !== EMPTY_DIGEST && !verified) await verify();
						digest = EMPTY_DIGEST;
					}
				}
				if (digest !== known) {
					// It changed on the server. It may even have been deleted and made again by
					// other software, with another policy: read the policy along with the content,
					// unless that was done together with the look that showed the change.
					const [snapshot] = await together(
						digest === EMPTY_DIGEST ? empty() : remote.getRepo(uri, signal),
						verified ? undefined : verify()
					);
					const result = await this.#storage.applySnapshot(owner, uri, this.did, snapshot);
					if (result.changed || result.conflicts.length) this.#note(uri, result.conflicts);
					known = snapshot.digest;
				}
			}
			// A pull may have turned pending versions into conflict copies; an edit made since
			// the uploads has another revision and goes out with the next pass.
			pending = (await own()).filter((r) => r.deleted || prepared.has(r.revision));
			if (!pending.length) break;
			// Nothing is written without a reading of the policy since the last look at the space
			// (a delete made during a pull is the one way to get here without one).
			if (!verified) await verify();
			try {
				await this.#push(uri, pending, prepared, owner, remote, signal, recheck);
				break;
			} catch (error) {
				// The server had a record this browser thought was new (or the reverse): it
				// changed in the moment between the check and the write. Look again, once.
				if (!(error instanceof WriteConflict) || attempt > 0) throw error;
			}
		}
		if (limited) throw limited;
	}
	/** Upload the blobs a record refers to that the server does not have yet. */
	async #prepare(
		record: RecordRow,
		remote: Remote,
		signal: AbortSignal,
		force: boolean,
		/** Called before each upload request. */
		uploading?: () => void
	): Promise<Prepared> {
		const types = new Map<string, string>(),
			uploaded = new Map<string, string>();
		for (const ref of collectBlobRefs(record.value)) {
			const cid = ref.ref.$link;
			if (types.has(cid)) continue;
			const row = await this.#storage.blob(cid);
			if (!row) continue; // not cached here: the server already has it, or will say so
			if (row.remote && !force) {
				types.set(cid, row.remoteMimeType ?? ref.mimeType);
				continue;
			}
			if (Date.now() < this.#blobRetryAt) throw new BlobRateLimited(this.#blobRetryAt);
			uploading?.();
			let result: AtprotoBlob;
			try {
				result = await remote.uploadBlob(
					new Blob([row.bytes], { type: ref.mimeType || row.mimeType }),
					signal
				);
			} catch (error) {
				if (error instanceof BlobRateLimited)
					this.#blobRetryAt = Math.min(
						error.retryAt ?? Date.now() + 60 * 60 * 1000,
						Date.now() + MAX_DELAY
					);
				throw error;
			}
			if (result.ref.$link !== cid || result.size !== row.bytes.byteLength)
				throw new SpacesError('invalid-snapshot', 'The server stored different blob bytes.');
			// The server may detect another MIME type and then requires it in the record.
			types.set(cid, result.mimeType);
			uploaded.set(cid, result.mimeType);
		}
		const value = replaceBlobRefs(record.value, (ref) => {
			const mimeType = types.get(ref.ref.$link);
			return mimeType && mimeType !== ref.mimeType ? { ...ref, mimeType } : ref;
		}) as Record<string, unknown>;
		return { value, uploaded };
	}
	/**
	 * Send a space's pending records. One record is one `putRecord` / `deleteRecord`; several
	 * are grouped into `applyWrites` requests, one commit per request.
	 */
	async #push(
		uri: string,
		pending: readonly RecordRow[],
		prepared: Map<number, Prepared>,
		owner: string,
		remote: Remote,
		signal: AbortSignal,
		/** The space's current digest and a fresh reading of its policy (throws if refused). */
		recheck: () => Promise<string | undefined>
	) {
		// What the server holds, as far as this browser knows: the base for the digest the
		// server will have after these writes (a hash over the record CIDs).
		const held = new Map<string, { collection: Nsid; rkey: string; cid: string }>();
		for (const row of await this.#storage.recordsBySpace(uri))
			if (row.author === this.did && row.cid !== undefined)
				held.set(`${row.collection}/${row.rkey}`, {
					collection: row.collection,
					rkey: row.rkey,
					cid: row.cid
				});
		const settle = async (acks: Acknowledgement[]) => {
			for (const { sent, cid } of acks) {
				const path = `${sent.collection}/${sent.rkey}`;
				if (cid === undefined) held.delete(path);
				else held.set(path, { collection: sent.collection, rkey: sent.rkey, cid });
			}
			// With the digest stored, the next listing shows this space as unchanged.
			await this.#storage.acknowledge(owner, uri, acks, digestOf(held.values()));
			const uploaded = new Map<string, string>();
			for (const { sent } of acks)
				for (const [cid, type] of prepared.get(sent.revision)?.uploaded ?? [])
					uploaded.set(cid, type);
			if (uploaded.size) await this.#storage.blobsUploaded(uploaded);
		};
		// A delete of something the server never had needs no request.
		const local = pending.filter((r) => r.deleted && r.cid === undefined);
		if (local.length) await settle(local.map((sent) => ({ sent })));

		const queue = pending.filter((r) => !(r.deleted && r.cid === undefined));
		const write = (record: RecordRow): RemoteWrite =>
			record.deleted
				? { action: 'delete', collection: record.collection, rkey: record.rkey }
				: {
						action: record.cid === undefined ? 'create' : 'update',
						collection: record.collection,
						rkey: record.rkey,
						value: prepared.get(record.revision)!.value
					};
		let first = true;
		while (queue.length) {
			if (signal.aborted) throw new SpacesError('disconnected', 'The connection changed.');
			// More than one request's worth: the space and its policy are looked at again before
			// each further one, as before the first.
			if (!first && ((await recheck()) ?? EMPTY_DIGEST) !== digestOf(held.values()))
				throw new WriteConflict();
			first = false;
			// As many as one request may carry: 200 writes, 1,000,000 bytes of JSON.
			let chunk: RecordRow[] = [];
			let bytes = 0;
			while (queue.length && chunk.length < MAX_BATCH_WRITES) {
				const size = JSON.stringify(write(queue[0]!)).length * 3 + 200;
				if (chunk.length && bytes + size > 900_000) break;
				bytes += size;
				chunk.push(queue.shift()!);
			}
			// Each record notes what goes out for it before the request does. If the answer is
			// lost, the next pull tells this browser's own write from another device's.
			const announced = new Map<number, string | null>();
			const announce = async () => {
				const sends = await Promise.all(
					chunk.map(async (record) => ({
						record,
						sent: record.deleted ? null : await recordCid(prepared.get(record.revision)!.value)
					}))
				);
				for (const { record, sent } of sends) announced.set(record.revision, sent);
				chunk = await this.#storage.sending(owner, sends);
			};
			await announce();
			// Deleted here meanwhile, never having reached the server: nothing to send.
			if (!chunk.length) continue;
			const send = async (): Promise<Array<string | undefined>> => {
				if (chunk.length > 1) return remote.applyWrites(uri, chunk.map(write), signal);
				const record = chunk[0]!;
				if (record.deleted) {
					await remote.deleteRecord(uri, record.collection, record.rkey, signal);
					return [undefined];
				}
				return [
					await remote.putRecord(
						uri,
						record.collection,
						record.rkey,
						prepared.get(record.revision)!.value,
						signal
					)
				];
			};
			let cids: Array<string | undefined>;
			try {
				try {
					cids = await send();
				} catch (error) {
					if (!(error instanceof BlobMissing)) throw error;
					// Refused: nothing of it is on the server, whatever happens next.
					await this.#storage.unsent(owner, chunk).catch(() => {});
					// The server no longer holds a blob it once had (unreferenced blobs expire), or
					// holds it under another MIME type. Upload what is cached here again, once.
					for (const record of chunk)
						if (!record.deleted)
							prepared.set(record.revision, await this.#prepare(record, remote, signal, true));
					// The uploads took time: look at the space and its policy again before sending.
					if (((await recheck()) ?? EMPTY_DIGEST) !== digestOf(held.values()))
						throw new WriteConflict();
					// A MIME type the server detected changes the record, and so its CID.
					await announce();
					if (!chunk.length) continue;
					cids = await send();
				}
			} catch (error) {
				// The server refused it, or it was never sent: what was noted as on its way is not
				// on the server. A lost answer (no answer, a 5xx, an unreadable one) may be.
				if (refusedByServer(error)) await this.#storage.unsent(owner, chunk).catch(() => {});
				throw error;
			}
			await settle(
				chunk.map((sent, index) => {
					const cid = cids[index];
					if ((cid ?? null) !== announced.get(sent.revision))
						throw new SpacesError(
							'invalid-snapshot',
							'The server returned a different record CID.'
						);
					if (cid === undefined) return { sent };
					return { sent, cid, value: prepared.get(sent.revision)!.value };
				})
			);
		}
	}
}

export class SpaceCollection<S extends RecordSchema> {
	/** @internal Create through data.collection. */
	constructor(
		readonly data: Spaces,
		private readonly schema: S,
		readonly nsid: Nsid
	) {}
	/**
	 * Records of this collection, from local storage in one read: across every space, or in
	 * one. Sorted by space key, authority, record key, author.
	 */
	async list(options: { space?: string } = {}): Promise<Array<Entry<CollectionValue<S>>>> {
		return (await this.data.read(this.nsid, options.space))
			.map((row) => this.#entry(row))
			.sort(
				(a, b) =>
					byKey(a, b) ||
					(a.rkey < b.rkey ? -1 : a.rkey > b.rkey ? 1 : 0) ||
					(a.author < b.author ? -1 : a.author > b.author ? 1 : 0)
			);
	}
	async get(
		space: string,
		rkey: string,
		options: { author?: Did } = {}
	): Promise<Entry<CollectionValue<S>> | undefined> {
		const row = (await this.data.read(this.nsid, space, rkey, options.author))[0];
		return row ? this.#entry(row) : undefined;
	}
	/** Validate and save locally. Resolves once the write is durable in IndexedDB. */
	async put(
		space: string,
		rkey: string,
		value: CollectionInput<S>,
		options: WriteOptions = {}
	): Promise<Entry<CollectionValue<S>>> {
		return this.#entry((await this.data.write(this.putOp(space, rkey, value, options)))!);
	}
	/** Save a new record; fails with `stale-record` if the key is taken. `rkey` defaults to a TID. */
	create(
		space: string,
		value: CollectionInput<S>,
		options: { rkey?: string } = {}
	): Promise<Entry<CollectionValue<S>>> {
		return this.put(space, options.rkey ?? TID.now(), value, { expectedRevision: 0 });
	}
	async delete(space: string, rkey: string, options: WriteOptions = {}): Promise<void> {
		await this.data.write(this.deleteOp(space, rkey, options));
	}
	/** A validated put for `data.batch()`. */
	putOp(
		space: string,
		rkey: string,
		value: CollectionInput<S>,
		options: WriteOptions = {}
	): BatchOperation {
		this.#checkKey(rkey);
		const record = normalizeRecord({ ...value, $type: this.nsid });
		validate(this.schema, record);
		return this.#guarded({
			type: 'put',
			space,
			collection: this.nsid,
			rkey,
			value: record,
			options
		});
	}
	/** A delete for `data.batch()`. */
	deleteOp(space: string, rkey: string, options: WriteOptions = {}): BatchOperation {
		this.#checkKey(rkey);
		return this.#guarded({ type: 'delete', space, collection: this.nsid, rkey, options });
	}
	#checkKey(rkey: string) {
		if (!isRecordKey(rkey) || !v.safeParse(this.schema.key, rkey).ok)
			throw new SpacesError('invalid-record', 'Record key does not match the lexicon.');
	}
	#guarded(operation: BatchOperation & { options?: WriteOptions }): BatchOperation {
		// What was validated is what is written: the operation and its value cannot be changed
		// between here and `batch()`.
		const frozen = deepFreeze({
			...operation,
			...(operation.options ? { options: { ...operation.options } } : {})
		});
		built.set(frozen, this.data);
		if ('space' in frozen) this.data.bindGeneration(frozen, frozen.space);
		if (!frozen.options?.replaceInvalid)
			guards.set(frozen, (previous) => {
				if (!isValid(this.schema, previous.value))
					throw new SpacesError(
						'invalid-record',
						'Content this app does not understand is protected. Pass replaceInvalid to overwrite it.'
					);
			});
		return frozen;
	}
	#entry(row: RecordRow): Entry<CollectionValue<S>> {
		const parsed = parseSpaceUri(row.space)!;
		const metadata = {
			space: row.space,
			key: parsed.key,
			authority: parsed.authority,
			author: row.author,
			rkey: row.rkey,
			revision: row.revision,
			pending: !!row.dirty,
			...(row.cid !== undefined ? { cid: row.cid } : {})
		};
		return isValid(this.schema, row.value)
			? { ...metadata, valid: true, value: row.value as CollectionValue<S> }
			: {
					...metadata,
					valid: false,
					value: row.value,
					error: 'Record does not match the supported lexicon.'
				};
	}
}

/** Record operations a collection built, and so validated. `batch()` takes no others. */
const built = new WeakMap<BatchOperation, Spaces>();
const generations = new WeakMap<BatchOperation, string>();
const emptyCounts = (): NonNullable<SyncState['personal']> => ({
	pendingCount: 0,
	pendingSpaces: 0,
	spaceCount: 0,
	loadingSpaces: 0,
	errorSpaces: 0,
	failedDeletions: []
});
/**
 * Known to the server, but not safe to show as complete: not downloaded or not checked yet.
 * A space whose last attempt failed (a refused policy, a bad archive) is an error, not loading.
 */
const isLoading = (row: SpaceRow) =>
	row.remote &&
	!row.create &&
	!row.error &&
	(row.joined
		? row.joined.status === 'new' || !!row.joined.refetch
		: row.digest === undefined || row.policyCheckedAt === undefined);
/** Freeze a value and everything in it. */
function deepFreeze<T>(value: T): T {
	if (value && typeof value === 'object' && !Object.isFrozen(value)) {
		Object.freeze(value);
		for (const child of Object.values(value)) deepFreeze(child);
	}
	return value;
}
/** Schema guards travel with the operation objects a collection builds, not in their JSON. */
const guards = new WeakMap<BatchOperation, (previous: RecordRow) => void>();

/** A release function, `false` when another context holds the lock, `undefined` without Web Locks. */
async function webLock(name: string): Promise<(() => Promise<void>) | false | undefined> {
	const locks = typeof navigator === 'undefined' ? undefined : navigator.locks;
	if (!locks?.request) return undefined;
	return new Promise((resolve) => {
		const released = locks
			.request(`${name}:sync`, { ifAvailable: true }, (lock) => {
				if (!lock) {
					resolve(false);
					return;
				}
				return new Promise<void>((release) =>
					resolve(() => {
						release();
						return released;
					})
				);
			})
			.then(
				() => {},
				() => resolve(undefined)
			);
	});
}
/**
 * Wait for all of them, so that none outlives the caller (and writes after it returned), then
 * fail with the first failure. A refused policy wins: it is the one that must be shown.
 */
async function together<T extends unknown[]>(
	...work: { [K in keyof T]: Promise<T[K]> | T[K] }
): Promise<T> {
	const results = await Promise.allSettled(work);
	const failures = results.flatMap((r) => (r.status === 'rejected' ? [r.reason as unknown] : []));
	if (failures.length)
		throw (
			failures.find((e) => e instanceof SpacesError && e.code === 'unsafe-space') ?? failures[0]
		);
	return results.map((r) => (r as PromiseFulfilledResult<unknown>).value) as T;
}
/**
 * The request got an answer that says nothing was written, or was never sent. Not: no answer
 * (`network`, `disconnected`, which also covers a 5xx) or one that could not be read.
 */
function refusedByServer(error: unknown): boolean {
	return (
		error instanceof SpacesError &&
		error.code !== 'network' &&
		error.code !== 'disconnected' &&
		error.code !== 'invalid-snapshot'
	);
}
function toError(cause: unknown): SpacesError {
	return cause instanceof SpacesError
		? cause
		: new SpacesError('network', 'Synchronization failed; local changes were kept.');
}
function validate(schema: RecordSchema, value: Record<string, unknown>) {
	let ok = false;
	try {
		ok = v.safeParse(schema, value, { strict: true }).ok;
	} catch {
		/* reported below */
	}
	if (!ok) throw new SpacesError('invalid-record', 'Record does not match its lexicon.');
}
function isValid(schema: RecordSchema, value: Record<string, unknown>) {
	try {
		return v.safeParse(schema, value, { strict: true }).ok;
	} catch {
		return false;
	}
}
function checkSize(
	space: string,
	repo: Did,
	op: { collection: Nsid; rkey: string },
	record: Record<string, unknown>
) {
	let encoded: number;
	try {
		encoded = encodedSize(record);
	} catch {
		throw new SpacesError('invalid-record', 'Record cannot be encoded.');
	}
	const request = new TextEncoder().encode(
		JSON.stringify({ space, repo, collection: op.collection, rkey: op.rkey, record })
	).length;
	if (encoded > MAX_RECORD_BYTES || request > MAX_WRITE_REQUEST_BYTES)
		throw new SpacesError(
			'invalid-record',
			'Record is too large: at most 1 MiB encoded and 1,000,000 bytes as a JSON write.'
		);
	return record;
}
async function verifyBlob(ref: AtprotoBlob, bytes: Uint8Array) {
	let ok = false;
	try {
		ok =
			ref.size === bytes.length &&
			bytes.length <= MAX_BLOB_BYTES &&
			fromString(ref.ref.$link).codec === 0x55 &&
			cidString(await createCid(0x55, bytes)) === ref.ref.$link;
	} catch {
		/* reported below */
	}
	if (!ok) throw new SpacesError('invalid-snapshot', 'Blob bytes do not match their reference.');
}
