import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction } from 'idb';
import type { Did, Nsid } from '@atcute/lexicons';
import { collectBlobRefs, equalRecords } from './normalize.js';
import {
	SpacesError,
	storageError,
	type AtprotoBlob,
	type ConflictCopy,
	type RepoSnapshot,
	type RecoveredDraft,
	type SpaceInfo,
	type SpaceRef,
	type SpacesErrorInfo,
	type WriteOptions
} from './types.js';

export interface Joined {
	authorityOnly?: boolean;
	accessEpoch?: number;
	generation: string;
	status: NonNullable<SpaceInfo['shared']>;
	writable?: boolean;
	collections: Nsid[];
	refetch?: boolean;
	writers: Record<string, import('./shared-delta.js').Checkpoint>;
	unconfirmed?: Did[];
}
export function visible(row: SpaceRow) {
	return !row.joined || ['active', 'paused'].includes(row.joined.status);
}

export interface Identity {
	did: Did;
	spaceType: Nsid;
}
export interface SpaceRow {
	joined?: Joined;
	uri: string;
	authority: Did;
	key: string;
	/** Known to exist on the server. */
	remote: boolean;
	/** Waiting to be created on the server. */
	create: boolean;
	/** Waiting to be deleted on the server. Hidden from every read. */
	remove: boolean;
	/** Hex digest of the account's repo in this space as this dataset last had it. Unset = unknown. */
	digest?: string;
	/**
	 * When this browser made sure the space has a private member-list policy: by creating it,
	 * or by reading its policy. Unset = not checked; nothing is read from or written to it.
	 */
	policyCheckedAt?: number;
	error?: SpacesErrorInfo;
	attempts: number;
	retryAt?: number;
	lastSyncedAt?: number;
	createdAt: number;
}
const discovered = (ref: SpaceRef): SpaceRow => ({
	...ref,
	remote: true,
	create: false,
	remove: false,
	attempts: 0,
	createdAt: Date.now()
});
export interface RecordRow {
	space: string;
	author: Did;
	collection: Nsid;
	rkey: string;
	revision: number;
	dirty: 0 | 1;
	/** A pending delete. */
	deleted: boolean;
	value: Record<string, unknown>;
	/** CID of the server version this row is based on. */
	cid?: string;
	/**
	 * What the last request for this record carried, while its answer has not arrived: the
	 * CID of the value sent, or `null` for a delete. A pull that finds exactly that on the
	 * server is this browser's own write, not another device's.
	 */
	sent?: string | null;
	/** The current edit was handed to the network. A later local edit starts fresh. */
	attempted?: boolean;
}
type BlobKey = string | [string, Did, string];
export interface BlobRow {
	cid: BlobKey;
	bytes: ArrayBuffer;
	mimeType: string;
	/** The server has these bytes attached to a record. */
	remote: boolean;
	/** The MIME type the server detected, when it differs from the local one. */
	remoteMimeType?: string;
	addedAt: number;
}
interface Meta extends Identity {
	key: 'owner';
	version: 1;
	sequence: number;
	lastSyncedAt?: number;
	/** The last completed pass that listed the server's spaces, in any tab. */
	lastFullAt?: number;
	lease?: { owner: string; expires: number };
}
interface Schema extends DBSchema {
	drafts: { key: string; value: RecoveredDraft; indexes: { space: string } };
	meta: { key: string; value: Meta };
	spaces: { key: string; value: SpaceRow };
	records: {
		key: [string, string, string, string];
		value: RecordRow;
		indexes: { collection: string; space: string; dirty: number };
	};
	blobs: { key: BlobKey; value: BlobRow };
	conflicts: { key: string; value: ConflictCopy; indexes: { space: string } };
}
type Store = 'drafts' | 'meta' | 'spaces' | 'records' | 'blobs' | 'conflicts';
type Tx = IDBPTransaction<Schema, Store[], 'readwrite'>;

/** @internal */
export type LocalOperation =
	| { type: 'create-space'; uri: string; authority: Did; key: string }
	| { type: 'delete-space'; uri: string }
	| {
			type: 'write';
			generation?: string;
			space: string;
			author: Did;
			collection: Nsid;
			rkey: string;
			/** `null` deletes. */
			value: Record<string, unknown> | null;
			options: WriteOptions;
			/** Throws to refuse replacing protected (invalid) content. */
			guard?: (previous: RecordRow) => void;
	  };
/** @internal What the server answered for one sent record. */
export interface Acknowledgement {
	sent: RecordRow;
	/** The stored record's CID. Absent for a delete. */
	cid?: string;
	/** The value as sent, when it differs from the local one (a blob's MIME type). */
	value?: Record<string, unknown>;
}

export const databaseName = ({ did, spaceType }: Identity) =>
	`local-atproto:spaces:v1:${JSON.stringify([spaceType, did])}`;
function notice(name: string) {
	if (typeof BroadcastChannel === 'undefined') return;
	const channel = new BroadcastChannel(name);
	channel.postMessage({ spaces: [] });
	channel.close();
}

function checkOwner(owner: Meta | undefined, identity: Identity) {
	if (
		!owner ||
		owner.did !== identity.did ||
		owner.spaceType !== identity.spaceType ||
		owner.version !== 1
	)
		throw new SpacesError(
			'unsafe-space',
			'The local database has missing or mismatched owner metadata.'
		);
}

function createDraftStore(db: IDBPDatabase<Schema>) {
	db.createObjectStore('drafts', { keyPath: 'id' }).createIndex('space', 'space');
}

/** Copy only authored values, never a remote base or queued deletion. Flag uncertain delivery. */
async function recover(tx: Tx, uri: string, did: Did, except: readonly Nsid[] = []) {
	const store = tx.objectStore('drafts');
	const keep = (
		{ author, collection, rkey }: Pick<RecordRow, 'author' | 'collection' | 'rkey'>,
		value: Record<string, unknown>,
		possiblySent?: boolean
	) => {
		if (author === did && !except.includes(collection))
			return store.put({
				id: crypto.randomUUID(),
				space: uri,
				author,
				collection,
				rkey,
				value,
				...(possiblySent ? { possiblySent: true } : {})
			});
	};
	for (const row of await tx.objectStore('records').index('space').getAll(uri)) {
		if (row.dirty && !row.deleted) await keep(row, row.value, row.attempted ?? hasSent(row));
	}
	for (const copy of await tx.objectStore('conflicts').index('space').getAll(uri)) {
		if (copy.local) await keep(copy, copy.local, copy.attempted);
	}
}

async function eraseRows(tx: Tx, uri: string) {
	const blobs = tx.objectStore('blobs');
	for (const key of await blobs.getAllKeys())
		if (Array.isArray(key) && key[0] === uri) await blobs.delete(key);
	for (const name of ['records', 'conflicts'] as const) {
		const store = tx.objectStore(name);
		for (const key of await store.index('space').getAllKeys(uri)) await store.delete(key);
	}
}

/** Never create another account's DB. Upgrade old shared DBs only to preserve their drafts. */
async function restrictExisting(identity: Identity, uri: string, action: 'pause' | 'purge') {
	let absent = false;
	try {
		const name = databaseName(identity);
		const db = await openDB<Schema>(name, 4, {
			upgrade(db, old, _next, tx) {
				if (old === 3) {
					createDraftStore(db);
					return;
				}
				absent = old < 3;
				void tx.done.catch(() => {}); // idb rejects both the opening request and the upgrade
				tx.abort();
			}
		});
		try {
			checkOwner(await db.get('meta', 'owner'), identity);
			if (action === 'pause') {
				const tx = db.transaction('spaces', 'readwrite');
				const row = await tx.store.get(uri);
				if (row?.joined && !row.joined.authorityOnly && visible(row)) {
					row.joined.status = 'paused';
					row.joined.writable = false;
					await tx.store.put(row);
				}
				await tx.done;
				notice(db.name);
			} else await new Storage(db, identity).forget(uri);
		} finally {
			db.close();
		}
	} catch (error) {
		if (absent && error instanceof Error && error.name === 'AbortError') return;
		throw storageError(error);
	}
}

/** A successful owner-side member removal is also a confirmed revocation on this device. */
export async function restrictSharedCopies(
	spaceType: Nsid,
	uri: string,
	viewers: readonly Did[],
	action: 'pause' | 'purge'
) {
	if (!viewers.length || !indexedDB.databases) return;
	try {
		const names = new Set(
			(await indexedDB.databases())
				.filter((db) => db.version === 3 || db.version === 4)
				.map((db) => db.name)
		);
		for (const did of new Set(viewers)) {
			if (names.has(databaseName({ did, spaceType })))
				await restrictExisting({ did, spaceType }, uri, action);
		}
	} catch (error) {
		throw storageError(error);
	}
}
const recordKey = (row: Pick<RecordRow, 'space' | 'author' | 'collection' | 'rkey'>) =>
	[row.space, row.author, row.collection, row.rkey] as [string, string, string, string];
/** An index key, not an IDBKeyRange: no dependency on that global. */
const spaceRange = (uri: string) => uri;
/** A request for this record went out and its answer has not arrived. */
const hasSent = (row: RecordRow) => row.sent !== undefined;
/** The row without the bookkeeping of an answered request. */
const answered = ({ sent: _sent, attempted: _attempted, ...row }: RecordRow): RecordRow => row;

export class Storage {
	constructor(
		readonly db: IDBPDatabase<Schema>,
		readonly identity: Identity
	) {}
	static async open(
		identity: Identity,
		lifecycle: (type: 'storage-blocked' | 'storage-closed') => void
	) {
		if (typeof indexedDB === 'undefined')
			throw new SpacesError(
				'storage-error',
				'IndexedDB is unavailable. Open spaces in the browser.'
			);
		let storage: Storage | undefined;
		try {
			const db = await openDB<Schema>(databaseName(identity), 4, {
				upgrade(db, old, _new, tx) {
					createDraftStore(db);
					if (old) return;
					db.createObjectStore('meta', { keyPath: 'key' });
					db.createObjectStore('spaces', { keyPath: 'uri' });
					const records = db.createObjectStore('records', {
						keyPath: ['space', 'author', 'collection', 'rkey']
					});
					records.createIndex('collection', 'collection');
					records.createIndex('space', 'space');
					records.createIndex('dirty', 'dirty');
					db.createObjectStore('blobs', { keyPath: 'cid' });
					db.createObjectStore('conflicts', { keyPath: 'id' }).createIndex('space', 'space');
					void tx
						.objectStore('meta')
						.put({ ...identity, key: 'owner', version: 1, sequence: 0 })
						.catch(() => {});
				},
				blocked: () => lifecycle('storage-blocked'),
				blocking: () => {
					db.close();
					lifecycle('storage-closed');
				},
				terminated: () => lifecycle('storage-closed')
			});
			storage = new this(db, identity);
			checkOwner(await db.get('meta', 'owner'), identity);
			return storage;
		} catch (error) {
			storage?.close();
			throw storageError(error);
		}
	}
	close() {
		this.db.close();
	}
	protected async tx<T>(stores: Store[], run: (tx: Tx) => Promise<T>): Promise<T> {
		let tx: Tx | undefined;
		try {
			tx = this.db.transaction(stores, 'readwrite');
			const result = await run(tx);
			await tx.done;
			return result;
		} catch (error) {
			try {
				tx?.abort();
			} catch {
				/* already finished */
			}
			await tx?.done.catch(() => {});
			throw storageError(error);
		}
	}
	protected async read<T>(run: () => Promise<T>): Promise<T> {
		try {
			return await run();
		} catch (error) {
			throw storageError(error);
		}
	}

	join(ref: SpaceRef, collections: Nsid[], authorityOnly = false) {
		return this.tx(['meta', 'spaces', 'records', 'conflicts', 'drafts'], async (tx) => {
			const spaces = tx.objectStore('spaces'),
				row = (await spaces.get(ref.uri)) ?? discovered(ref);
			if (row.joined && row.joined.status !== 'lost') {
				if (!!row.joined.authorityOnly !== authorityOnly)
					throw new SpacesError(
						'unsafe-space',
						'Forget the previous selection before switching modes.'
					);
				if (String(row.joined.collections) !== String(collections)) {
					// A changed projection must not reuse unchanged checkpoints. Retire
					// removed collections without ever sending their outbox under new grants.
					if (row.joined.collections.some((c) => !collections.includes(c))) {
						await recover(tx, row.uri, this.identity.did, collections);
						for (const name of ['records', 'conflicts'] as const) {
							const store = tx.objectStore(name);
							let cursor = await store.index('space').openCursor(row.uri);
							while (cursor) {
								if (!collections.includes(cursor.value.collection)) await cursor.delete();
								cursor = await cursor.continue();
							}
						}
					}
					row.joined = {
						...row.joined,
						generation: crypto.randomUUID(),
						collections,
						refetch: true
					};
					delete row.digest;
					delete row.lastSyncedAt;
					delete row.retryAt;
					await spaces.put(row);
				}
				return row;
			}
			const meta = (await tx.objectStore('meta').get('owner'))!;
			if (
				row.create ||
				row.remove ||
				(ref.authority === meta.did && meta.lease && meta.lease.expires > Date.now())
			)
				throw new SpacesError('busy', 'Finish owner sync first.');
			for (const record of await tx.objectStore('records').index('space').getAll(ref.uri)) {
				if (record.dirty) throw new SpacesError('busy', 'Sync personal edits before sharing.');
			}
			if (await tx.objectStore('conflicts').index('space').count(ref.uri))
				throw new SpacesError('busy', 'Resolve personal conflicts before sharing.');
			row.joined = {
				generation: crypto.randomUUID(),
				status: 'new',
				collections,
				writers: {},
				...(authorityOnly ? { authorityOnly, writable: false } : {})
			};
			delete row.digest;
			delete row.error;
			delete row.retryAt;
			delete row.lastSyncedAt;
			await spaces.put(row);
			return row;
		});
	}
	drafts() {
		return this.read(() => this.db.getAll('drafts'));
	}
	discardDraft(id: string) {
		return this.tx(['drafts'], async (tx) => {
			const store = tx.objectStore('drafts');
			const draft = await store.get(id);
			if (draft) await store.delete(id);
			return draft?.space;
		});
	}
	async forget(uri: string, generation?: string) {
		await this.tx(['spaces', 'records', 'conflicts', 'drafts', 'blobs'], async (tx) => {
			const row = await tx.objectStore('spaces').get(uri);
			if (generation && row?.joined?.generation !== generation)
				throw new SpacesError('closed', 'Stale shared Space.');
			if (!row?.joined) return;
			if (!generation) await recover(tx, uri, this.identity.did);
			else {
				const store = tx.objectStore('drafts');
				for (const key of await store.index('space').getAllKeys(uri)) await store.delete(key);
			}
			await eraseRows(tx, uri);
			await tx.objectStore('spaces').delete(uri);
		});
		notice(this.db.name);
	}
	async sharedResult(
		owner: string | undefined,
		ref: SpaceRow,
		error?: SpacesErrorInfo,
		retryAt?: number
	) {
		await this.tx(['meta', 'spaces', 'records', 'conflicts', 'drafts', 'blobs'], async (tx) => {
			if (owner) await this.#leased(tx, owner);
			else if (error?.code !== 'access-lost' && error?.code !== 'access-unconfirmed')
				throw new SpacesError('busy', 'Expected a denied blob authorization.');
			const store = tx.objectStore('spaces'),
				row = await store.get(ref.uri);
			if (!row?.joined || row.joined.generation !== ref.joined?.generation)
				throw new SpacesError('closed', 'Stale shared Space.');
			if (row.joined.accessEpoch !== ref.joined?.accessEpoch)
				throw new SpacesError('closed', 'Access changed.');
			if (error?.code === 'access-unconfirmed' || error?.code === 'access-lost')
				row.joined.accessEpoch = (row.joined.accessEpoch ?? 0) + 1;
			if (error?.code === 'access-lost') {
				await recover(tx, row.uri, this.identity.did);
				await eraseRows(tx, row.uri);
				row.joined.status = 'lost';
				row.joined.writers = {};
				delete row.joined.unconfirmed;
				delete row.joined.writable;
				delete row.digest;
				delete row.lastSyncedAt;
				delete row.policyCheckedAt;
			} else if (error?.code === 'access-unconfirmed') {
				row.joined.status = 'blocked';
				delete row.joined.writable;
			} else if (error?.code === 'permission-required' && visible(row))
				row.joined.status = 'paused';
			if (error) {
				if (error.code === 'invalid-snapshot') row.joined.refetch = true;
				row.error = error;
				row.attempts++;
				if (error.code === 'permission-required') delete row.retryAt;
				else if (retryAt) row.retryAt = retryAt;
			} else {
				delete row.error;
				delete row.retryAt;
				row.attempts = 0;
				row.lastSyncedAt = Date.now();
			}
			await store.put(row);
		});
		if (error?.code === 'access-lost' || error?.code === 'access-unconfirmed') notice(this.db.name);
	}
	guardJoined(owner: string, ref: SpaceRow, sending?: RecordRow) {
		return this.tx(['meta', 'spaces', 'records'], async (tx) => {
			await this.#leased(tx, owner);
			const row = await tx.objectStore('spaces').get(ref.uri);
			if (!row?.joined || row.joined.generation !== ref.joined?.generation)
				throw new SpacesError('closed', 'Stale shared Space.');
			if (
				sending &&
				(row.joined.status !== 'active' ||
					(await tx.objectStore('records').get(recordKey(sending)))?.revision !== sending.revision)
			)
				throw new SpacesError('busy', 'The pending change was replaced.');
		});
	}
	markJoined(owner: string, ref: SpaceRow, record: RecordRow, sent: string | null) {
		return this.tx(['meta', 'spaces', 'records'], async (tx) => {
			await this.#leased(tx, owner);
			const row = await tx.objectStore('spaces').get(ref.uri);
			if (
				!row?.joined ||
				row.joined.generation !== ref.joined?.generation ||
				row.joined.status !== 'active'
			)
				throw new SpacesError('closed', 'Stale shared Space.');
			const store = tx.objectStore('records'),
				current = await store.get(recordKey(record));
			if (!current?.dirty || current.revision !== record.revision || current.cid !== record.cid)
				return false;
			await store.put({ ...current, sent, attempted: true });
			return true;
		});
	}
	async refusedJoined(owner: string, ref: SpaceRow, record: RecordRow) {
		await this.tx(['meta', 'spaces', 'records'], async (tx) => {
			await this.#leased(tx, owner);
			const row = await tx.objectStore('spaces').get(ref.uri);
			if (!row?.joined || row.joined.generation !== ref.joined?.generation)
				throw new SpacesError('closed', 'Stale shared Space.');
			const store = tx.objectStore('records'),
				current = await store.get(recordKey(record));
			if (current?.dirty && current.revision === record.revision && !record.attempted)
				await store.put({ ...answered(current), attempted: false });
		});
	}
	/** All writers verified before the first change. Only replace the authors actually supplied. */
	sharedSnapshot(
		owner: string,
		ref: SpaceRow,
		repos: Map<Did, RepoSnapshot>,
		resume: boolean,
		active: () => void,
		grant?: { writable: boolean | undefined }
	) {
		return this.tx(['meta', 'spaces', 'records', 'conflicts'], async (tx) => {
			const meta = await this.#leased(tx, owner);
			const row = await tx.objectStore('spaces').get(ref.uri);
			if (!row?.joined || row.joined.generation !== ref.joined?.generation)
				throw new SpacesError('closed', 'Stale shared Space.');
			if (row.joined.accessEpoch !== ref.joined?.accessEpoch)
				throw new SpacesError('closed', 'Access changed.');
			const copies: ConflictCopy[] = [];
			const unconfirmed = new Set(row.joined.unconfirmed);
			const store = tx.objectStore('records');
			let cached: Map<Did, RecordRow[]> | undefined;
			for (const [did, snapshot] of repos) {
				if (snapshot.unconfirmed) unconfirmed.add(did);
				else if (snapshot.unconfirmed === false) unconfirmed.delete(did);
				const previous = row.joined.writers[did];
				if (snapshot.retain) {
					// Only this projection needs a full pull when the directory lists it again.
					if (row.joined.refetch && previous) delete previous.state;
					continue;
				}
				if (snapshot.withdrawn) {
					if (did === meta.did || did === row.authority)
						throw new SpacesError('invalid-snapshot', 'Invalid withdrawal.');
					delete row.joined.writers[did];
					unconfirmed.delete(did);
					for (const key of await store.index('space').getAllKeys(row.uri)) {
						if (key[1] === did && row.joined.collections.includes(key[2] as Nsid))
							await store.delete(key);
					}
					continue;
				}
				if (
					previous &&
					(!snapshot.revision ||
						snapshot.revision < previous.revision ||
						(snapshot.revision === previous.revision && snapshot.digest !== previous.digest))
				)
					throw new SpacesError('invalid-snapshot', 'Writer repository moved backwards.');
				if (snapshot.revision)
					row.joined.writers[did] = {
						revision: snapshot.revision,
						digest: snapshot.digest,
						...(snapshot.state ? { state: snapshot.state } : {})
					};
				let local: RecordRow[] = [];
				if (snapshot.changes) {
					for (const [path, prev] of snapshot.changes) {
						const [collection, rkey] = path.split('/') as [Nsid, string];
						if (!row.joined.collections.includes(collection)) continue;
						const existing = await store.get([row.uri, did, collection, rkey]);
						if ((existing?.cid ?? null) !== prev)
							throw new SpacesError('invalid-snapshot', 'Incremental base mismatch.');
						if (existing) local.push(existing);
					}
					if (!snapshot.changes.size) continue;
				} else {
					if (!cached) {
						cached = new Map();
						for (const r of await store.index('space').getAll(row.uri)) {
							let group = cached.get(r.author);
							if (!group) cached.set(r.author, (group = []));
							group.push(r);
						}
					}
					local = cached.get(did) ?? [];
				}
				const records = snapshot.records.filter((record) =>
					row.joined!.collections.includes(record.collection)
				);
				const result = await this.#snapshot(tx, meta, row, did, { ...snapshot, records }, local);
				copies.push(...result.conflicts);
				if (did === meta.did) row.digest = snapshot.digest;
			}
			row.joined.unconfirmed = [...unconfirmed];
			const dirty = (await store.index('dirty').getAllKeys(1)).filter(([uri]) => uri === row.uri);
			if (grant) {
				if (row.joined.authorityOnly) row.joined.writable = false;
				else if (grant.writable !== undefined) row.joined.writable = grant.writable;
				else if (row.joined.writable !== false || resume) delete row.joined.writable;
				delete row.joined.refetch;
				// A verified own snapshot reconciled changed paths above. An authenticated
				// delta also proves untouched paths still have their prior base. Remaining
				// dirty values can be retried, subject to the independent access checks.
				const own = repos.get(meta.did);
				if (own && !own.retain)
					for (const key of dirty) {
						const r = await store.get(key);
						if (r?.author === meta.did && (r.attempted || hasSent(r))) await store.put(answered(r));
					}
			}
			const paused =
				dirty.length > 0 &&
				(row.joined.writable === false ||
					(!resume &&
						(unconfirmed.has(meta.did) || ['blocked', 'paused'].includes(row.joined.status))));
			row.joined.status = paused ? 'paused' : 'active';
			if (!row.joined.authorityOnly) row.policyCheckedAt = Date.now();
			active();
			await tx.objectStore('spaces').put(row);
			return { copies, paused, joined: row.joined };
		});
	}
	// ---- reads ----
	meta() {
		return this.read(async () => (await this.db.get('meta', 'owner'))!);
	}
	space(uri: string) {
		return this.read(() => this.db.get('spaces', uri));
	}
	spaces() {
		return this.read(() => this.db.getAll('spaces'));
	}
	record(space: string, author: Did, collection: Nsid, rkey: string) {
		return this.read(() => this.db.get('records', [space, author, collection, rkey]));
	}
	recordsByCollection(collection: Nsid) {
		return this.read(() => this.db.getAllFromIndex('records', 'collection', collection));
	}
	recordsBySpace(space: string) {
		return this.read(() => this.db.getAllFromIndex('records', 'space', space));
	}
	pending(space?: string) {
		// A pass visits each space twice. Never clone the entire dataset's outbox per visit.
		if (space !== undefined)
			return this.recordsBySpace(space).then((rows) => rows.filter((row) => row.dirty));
		return this.read(() => this.db.getAllFromIndex('records', 'dirty', 1));
	}
	/** Space URI → number of pending record writes. One index read. */
	pendingCounts() {
		return this.read(async () => {
			const counts = new Map<string, number>();
			for (const key of await this.db.getAllKeysFromIndex('records', 'dirty', 1))
				counts.set(key[0], (counts.get(key[0]) ?? 0) + 1);
			return counts;
		});
	}
	conflicts(space?: string) {
		return this.read(() =>
			space ? this.db.getAllFromIndex('conflicts', 'space', space) : this.db.getAll('conflicts')
		);
	}
	conflictCount() {
		return this.read(() => this.db.count('conflicts'));
	}
	blob(cid: string) {
		if (typeof cid !== 'string') throw new SpacesError('invalid-record', 'Invalid CID.');
		return this.read(() => this.db.get('blobs', cid));
	}
	/** Bind both cache hits and installs to the selected, still visible authority record. */
	authorityBlob(source: SpaceRow, ref: AtprotoBlob, active: () => void, bytes?: ArrayBuffer) {
		return this.tx(['spaces', 'records', 'blobs'], async (tx) => {
			const { uri, authority } = source;
			const row = await tx.objectStore('spaces').get(uri);
			if (
				!row?.joined?.authorityOnly ||
				row.joined.status !== 'active' ||
				row.joined.generation !== source.joined?.generation ||
				row.joined.accessEpoch !== source.joined.accessEpoch
			)
				throw new SpacesError('access-unconfirmed', 'This shared copy is no longer available.');
			const records = await tx.objectStore('records').index('space').getAll(uri);
			if (
				!records.some(
					(r) =>
						r.author === authority &&
						!r.deleted &&
						!r.dirty &&
						row.joined!.collections.includes(r.collection) &&
						collectBlobRefs(r.value).some((b) => equalRecords(b, ref))
				)
			)
				throw new SpacesError('missing-blob', 'No matching reference in the authority records.');
			const cid: BlobKey = [uri, authority, ref.ref.$link];
			const store = tx.objectStore('blobs');
			active();
			if (!bytes) return (await store.get(cid))?.bytes;
			await store.put({ cid, bytes, mimeType: ref.mimeType, remote: true, addedAt: Date.now() });
			active();
			return bytes;
		});
	}

	// ---- local writes ----
	/** Every operation commits, or none does. Returns the written rows and the touched space URIs. */
	apply(operations: readonly LocalOperation[]) {
		return this.tx(['meta', 'spaces', 'records', 'conflicts'], async (tx) => {
			const meta = (await tx.objectStore('meta').get('owner'))!;
			const spaces = tx.objectStore('spaces'),
				records = tx.objectStore('records');
			const touched = new Set<string>();
			const rows: Array<RecordRow | undefined> = [];
			const created: SpaceRow[] = [];
			for (const op of operations) {
				if (op.type === 'create-space') {
					const existing = await spaces.get(op.uri);
					if (existing)
						throw new SpacesError(
							'exists',
							existing.remove
								? 'A deletion of a space with this key is still waiting to sync.'
								: 'A space with this key already exists.'
						);
					const row: SpaceRow = {
						uri: op.uri,
						authority: op.authority,
						key: op.key,
						remote: false,
						create: true,
						remove: false,
						attempts: 0,
						createdAt: Date.now()
					};
					await spaces.put(row);
					created.push(row);
					touched.add(op.uri);
					rows.push(undefined);
				} else if (op.type === 'delete-space') {
					const existing = await spaces.get(op.uri);
					if (!existing || existing.remove)
						throw new SpacesError('space-missing', 'No such space.');
					if (existing.joined)
						throw new SpacesError(
							'unsupported',
							'Forget the shared copy before deleting an owned Space.'
						);
					for (const key of await records.index('space').getAllKeys(spaceRange(op.uri)))
						await records.delete(key);
					const conflicts = tx.objectStore('conflicts');
					for (const key of await conflicts.index('space').getAllKeys(spaceRange(op.uri)))
						await conflicts.delete(key);
					// Always a tombstone, also for a space not known to be on the server: its creation
					// may have reached the server without the answer reaching this browser.
					const { error: _error, retryAt: _retryAt, ...rest } = existing;
					await spaces.put({ ...rest, create: false, remove: true, attempts: 0 });
					touched.add(op.uri);
					rows.push(undefined);
				} else {
					const space = await spaces.get(op.space);
					if (!space || space.remove) throw new SpacesError('space-missing', 'No such space.');
					if (op.generation !== space.joined?.generation)
						throw new SpacesError('closed', 'Stale shared Space.');
					if (space.joined) {
						if (space.joined.authorityOnly || space.joined.writable === false)
							throw new SpacesError('permission-required', 'This Space is read-only.');
						if (!visible(space))
							throw new SpacesError('access-unconfirmed', 'Verify shared access first.');
						if (
							!space.joined.collections.includes(op.collection) ||
							collectBlobRefs(op.value).length
						)
							throw new SpacesError('unsupported', 'Unsupported shared collection or blob.');
					}
					// An edit is a reason to try a failing space again without waiting out its backoff.
					if (space.retryAt !== undefined) {
						const { retryAt: _retryAt, ...rest } = space;
						await spaces.put(rest);
					}
					const key = recordKey(op);
					const previous = await records.get(key);
					const live = previous && !previous.deleted ? previous : undefined;
					if (
						op.options.expectedRevision !== undefined &&
						op.options.expectedRevision !== (live?.revision ?? 0)
					)
						throw new SpacesError(
							'stale-record',
							'The record changed locally. Reload or merge before saving.'
						);
					if (live) op.guard?.(live);
					// Saving what is already there is not a change.
					if (op.value !== null && live && equalRecords(live.value, op.value)) {
						rows.push(live);
						continue;
					}
					if (op.value === null && (!previous || (previous.deleted && previous.dirty))) {
						rows.push(undefined);
						continue;
					}
					// A record that never reached the server needs no delete there. One that was sent
					// may have arrived with its answer lost: that is found out before the next write.
					if (op.value === null && previous && previous.cid === undefined && !hasSent(previous)) {
						await records.delete(key);
						touched.add(op.space);
						rows.push(undefined);
						continue;
					}
					const row: RecordRow = {
						space: op.space,
						author: op.author,
						collection: op.collection,
						rkey: op.rkey,
						revision: ++meta.sequence,
						dirty: 1,
						deleted: op.value === null,
						value: op.value ?? {},
						...(previous?.cid !== undefined ? { cid: previous.cid } : {}),
						// A newer edit does not change what is on its way.
						...(previous && hasSent(previous)
							? { sent: previous.sent, ...(space.joined ? { attempted: false } : {}) }
							: {})
					};
					await records.put(row);
					touched.add(op.space);
					rows.push(row);
				}
			}
			await tx.objectStore('meta').put(meta);
			return { rows, created, touched: [...touched] };
		});
	}
	resolveConflict(id: string) {
		return this.tx(['conflicts'], async (tx) => {
			const copy = await tx.objectStore('conflicts').get(id);
			if (copy) await tx.objectStore('conflicts').delete(id);
			return copy;
		});
	}
	async putBlob(cid: string, blob: Blob, remote: boolean) {
		const bytes = await blob.arrayBuffer();
		return this.tx(['blobs'], async (tx) => {
			const store = tx.objectStore('blobs'),
				existing = await store.get(cid);
			if (existing) {
				if (existing.bytes.byteLength !== bytes.byteLength)
					throw new SpacesError('invalid-record', 'These bytes are already stored differently.');
				if (remote && !existing.remote) await store.put({ ...existing, remote: true });
				return existing;
			}
			const row: BlobRow = { cid, bytes, mimeType: blob.type, remote, addedAt: Date.now() };
			await store.put(row);
			return row;
		});
	}
	/** Drop cached bytes nothing refers to. `keep` receives every stored record and conflict value. */
	pruneBlobs(referenced: (value: unknown) => string[], olderThan: number) {
		return this.tx(['records', 'conflicts', 'blobs'], async (tx) => {
			const keep = new Set<string>();
			for (const row of await tx.objectStore('records').getAll())
				for (const cid of referenced(row.value)) {
					if (row.author === this.identity.did) keep.add(cid);
					else keep.add(JSON.stringify([row.space, row.author, cid]));
				}
			for (const copy of await tx.objectStore('conflicts').getAll())
				for (const cid of [...referenced(copy.local), ...referenced(copy.remote)]) keep.add(cid);
			let removed = 0;
			const blobs = tx.objectStore('blobs');
			let cursor = await blobs.openCursor();
			while (cursor) {
				const key = cursor.value.cid;
				if (
					!keep.has(typeof key === 'string' ? key : JSON.stringify(key)) &&
					cursor.value.addedAt < olderThan
				) {
					await cursor.delete();
					removed++;
				}
				cursor = await cursor.continue();
			}
			return removed;
		});
	}

	// ---- sync lease ----
	/** `takeOver`: the caller knows the current holder is gone (it holds the dataset's Web Lock). */
	lease(owner: string, release = false, renew = false, takeOver = false): Promise<boolean> {
		return this.tx(['meta'], async (tx) => {
			const store = tx.objectStore('meta'),
				meta = (await store.get('owner'))!;
			if (renew && (!meta.lease || meta.lease.owner !== owner || meta.lease.expires <= Date.now()))
				return false;
			if (!takeOver && meta.lease && meta.lease.owner !== owner && meta.lease.expires > Date.now())
				return false;
			if (release) {
				if (meta.lease?.owner !== owner) return false;
				delete meta.lease;
			} else meta.lease = { owner, expires: Date.now() + 30_000 };
			await store.put(meta);
			return true;
		});
	}
	/**
	 * Every write of a pass goes through here and extends the lease, so a pass that keeps
	 * making progress keeps it even when the tab's timers are throttled in the background.
	 */
	async #leased(tx: Tx, owner: string): Promise<Meta> {
		const meta = await tx.objectStore('meta').get('owner');
		if (!meta?.lease || meta.lease.owner !== owner || meta.lease.expires <= Date.now())
			throw new SpacesError('busy', 'The synchronization lease was lost.');
		meta.lease = { owner, expires: Date.now() + 30_000 };
		await tx.objectStore('meta').put(meta);
		return meta;
	}
	#copy(
		space: SpaceRow,
		row: Pick<RecordRow, 'author' | 'collection' | 'rkey'>,
		kind: ConflictCopy['kind'],
		local: Record<string, unknown> | null,
		remote: Record<string, unknown> | null
	): ConflictCopy {
		return {
			id: crypto.randomUUID(),
			space: space.uri,
			key: space.key,
			authority: space.authority,
			author: row.author,
			collection: row.collection,
			rkey: row.rkey,
			kind,
			local,
			remote,
			at: Date.now()
		};
	}

	// ---- sync writes (all require the lease) ----
	completed(owner: string, full: boolean) {
		return this.tx(['meta'], async (tx) => {
			const meta = await this.#leased(tx, owner);
			meta.lastSyncedAt = Date.now();
			if (full) meta.lastFullAt = meta.lastSyncedAt;
			await tx.objectStore('meta').put(meta);
			return meta.lastSyncedAt;
		});
	}
	/**
	 * Add newly listed spaces. An omission is not proof of deletion; sync checks it separately.
	 */
	discover(owner: string, refs: SpaceRef[]): Promise<SpaceRow[]> {
		return this.tx(['meta', 'spaces'], async (tx) => {
			await this.#leased(tx, owner);
			const spaces = tx.objectStore('spaces');
			const rows: SpaceRow[] = [];
			for (const ref of refs) {
				const row = await spaces.get(ref.uri);
				if (row?.remote) {
					rows.push(row);
					continue;
				}
				let next: SpaceRow;
				if (row) {
					// Created here and, meanwhile, on another device: adopt the server's space,
					// unchecked. A pending local delete of it stays pending.
					const { digest: _digest, policyCheckedAt: _checked, ...rest } = row;
					next = { ...rest, remote: true, create: false };
				} else next = discovered(ref);
				await spaces.put(next);
				rows.push(next);
			}
			return rows;
		});
	}
	/** Install a verified direct read only if no local operation won the race. */
	prefetch(owner: string, ref: SpaceRef, snapshot: RepoSnapshot) {
		return this.tx(['meta', 'spaces', 'records', 'conflicts'], async (tx) => {
			const meta = await this.#leased(tx, owner);
			if (await tx.objectStore('spaces').get(ref.uri)) return;
			const now = Date.now();
			const row = { ...discovered(ref), policyCheckedAt: now, lastSyncedAt: now };
			await this.#snapshot(tx, meta, row, ref.authority, snapshot);
			return { ...row, digest: snapshot.digest };
		});
	}
	/**
	 * The space is on the server now. `created`: this pass created it, so it is empty and has
	 * the policy this library sets. Otherwise it already existed there and is unchecked.
	 */
	spaceCreated(owner: string, uri: string, created: boolean, emptyDigest: string) {
		return this.tx(['meta', 'spaces'], async (tx) => {
			await this.#leased(tx, owner);
			const row = await tx.objectStore('spaces').get(uri);
			if (!row) return;
			const { digest: _digest, policyCheckedAt: _checked, ...rest } = row;
			await tx.objectStore('spaces').put({
				...rest,
				remote: true,
				create: false,
				...(created ? { digest: emptyDigest, policyCheckedAt: Date.now() } : {})
			});
		});
	}
	policyChecked(owner: string, uri: string) {
		return this.tx(['meta', 'spaces'], async (tx) => {
			await this.#leased(tx, owner);
			const row = await tx.objectStore('spaces').get(uri);
			if (row) await tx.objectStore('spaces').put({ ...row, policyCheckedAt: Date.now() });
		});
	}
	/**
	 * The space's policy was read and refused. It counts as never checked again, in every
	 * tab: nothing is read from or written to it until a later reading accepts it.
	 */
	policyRefused(owner: string, uri: string) {
		return this.tx(['meta', 'spaces'], async (tx) => {
			await this.#leased(tx, owner);
			const row = await tx.objectStore('spaces').get(uri);
			if (!row) return;
			const { policyCheckedAt: _checked, ...rest } = row;
			await tx.objectStore('spaces').put(rest);
		});
	}
	/**
	 * Note on each record what is about to be sent for it, before the request goes out: if the
	 * answer is lost, a later pull recognises the write as this browser's own. Returns the
	 * records still there to be sent (one deleted here meanwhile without ever reaching the
	 * server is not sent).
	 */
	sending(owner: string, sends: ReadonlyArray<{ record: RecordRow; sent: string | null }>) {
		return this.tx(['meta', 'records'], async (tx) => {
			await this.#leased(tx, owner);
			const records = tx.objectStore('records');
			const present: RecordRow[] = [];
			for (const { record, sent } of sends) {
				const current = await records.get(recordKey(record));
				if (!current) continue;
				await records.put({ ...current, sent });
				present.push(record);
			}
			return present;
		});
	}
	/** A confirmed deletion. Preserve edits if another device deleted the space. */
	spaceRemoved(owner: string, uri: string, origin: 'local' | 'remote') {
		return this.tx(['meta', 'spaces', 'records', 'conflicts'], async (tx) => {
			await this.#leased(tx, owner);
			const row = await tx.objectStore('spaces').get(uri);
			const copies: ConflictCopy[] = [];
			if (!row || row.remove !== (origin === 'local')) return copies;
			const records = tx.objectStore('records');
			for (const record of await records.index('space').getAll(spaceRange(uri))) {
				if (record.dirty && !record.deleted && !row.remove) {
					const copy = this.#copy(row, record, 'space-deleted', record.value, null);
					await tx.objectStore('conflicts').put(copy);
					copies.push(copy);
				}
				await records.delete(recordKey(record));
			}
			await tx.objectStore('spaces').delete(uri);
			return copies;
		});
	}
	/**
	 * The space changed on the server after the local delete was queued: keep it. The delete
	 * is dropped, the copy that says so is stored and the server's content is applied in one
	 * transaction, so a failure cannot leave an empty space behind. The policy was read with
	 * the content; `undefined` means it was refused: the space comes back unchecked and empty,
	 * like any space of another kind, and nothing of it is downloaded.
	 */
	cancelRemove(owner: string, uri: string, author: Did, snapshot: RepoSnapshot | undefined) {
		return this.tx(['meta', 'spaces', 'records', 'conflicts'], async (tx) => {
			const meta = await this.#leased(tx, owner);
			const row = await tx.objectStore('spaces').get(uri);
			if (!row?.remove) return { changed: false, conflicts: [] as ConflictCopy[] };
			const { digest: _digest, policyCheckedAt: _checked, ...rest } = row;
			const copy = this.#copy(
				row,
				{ author: row.authority, collection: '' as Nsid, rkey: '' },
				'space-delete-cancelled',
				null,
				null
			);
			await tx.objectStore('conflicts').put(copy);
			if (!snapshot) {
				await tx.objectStore('spaces').put({ ...rest, remove: false });
				return { changed: true, conflicts: [copy] };
			}
			const space: SpaceRow = { ...rest, remove: false, policyCheckedAt: Date.now() };
			const result = await this.#snapshot(tx, meta, space, author, snapshot);
			return { changed: true, conflicts: [copy, ...result.conflicts] };
		});
	}
	/**
	 * Replace one author's rows in a space with a verified snapshot. A pending local version
	 * whose base is no longer what the server has loses: the server version becomes the row
	 * and the local version is kept as a conflict copy.
	 */
	applySnapshot(owner: string, uri: string, author: Did, snapshot: RepoSnapshot) {
		return this.tx(['meta', 'spaces', 'records', 'conflicts'], async (tx) => {
			const meta = await this.#leased(tx, owner);
			const space = await tx.objectStore('spaces').get(uri);
			// A space deleted here meanwhile keeps the digest it was deleted at: that is what
			// "did it change on the server since?" is asked against before it is deleted there.
			if (!space || space.remove) return { changed: false, conflicts: [] as ConflictCopy[] };
			return this.#snapshot(tx, meta, space, author, snapshot);
		});
	}
	async #snapshot(
		tx: Tx,
		meta: Meta,
		space: SpaceRow,
		author: Did,
		snapshot: RepoSnapshot,
		local?: RecordRow[]
	) {
		const uri = space.uri;
		const records = tx.objectStore('records'),
			conflicts = tx.objectStore('conflicts');
		const remote = new Map(snapshot.records.map((r) => [`${r.collection}/${r.rkey}`, r]));
		const created: ConflictCopy[] = [];
		let changed = false;
		for (const row of local ?? (await records.index('space').getAll(spaceRange(uri)))) {
			if (
				row.author !== author ||
				(space.joined && !space.joined.collections.includes(row.collection))
			)
				continue;
			const path = `${row.collection}/${row.rkey}`,
				next = remote.get(path);
			remote.delete(path);
			if (row.dirty && next?.cid === row.cid) {
				// The server did not move: whatever was sent for this record did not arrive.
				if (hasSent(row)) await records.put(answered(row));
				continue;
			}
			let same = false;
			if (row.dirty) {
				same = row.deleted ? !next : !!next && equalRecords(next.record, row.value);
				// What the server has is exactly what this browser sent last, and the answer was
				// lost (a dropped connection, a reload). Not another device: the newer local
				// version stays pending on top of it, with no conflict copy.
				const own = hasSent(row) && (row.sent === null ? !next : next?.cid === row.sent);
				if (!same && own) {
					const { cid: _cid, ...rest } = answered(row);
					await records.put(next ? { ...rest, cid: next.cid } : rest);
					changed = true;
					continue;
				}
				if (!same) {
					const copy = this.#copy(
						space,
						row,
						row.deleted ? 'delete' : 'update',
						row.deleted ? null : row.value,
						next?.record ?? null
					);
					if (space.joined && (row.attempted ?? hasSent(row))) copy.attempted = true;
					await conflicts.put(copy);
					created.push(copy);
				}
			} else if (next && next.cid === row.cid) continue;
			changed = true;
			if (!next) await records.delete(recordKey(row));
			else
				await records.put({
					space: uri,
					author,
					collection: row.collection,
					rkey: row.rkey,
					value: next.record,
					cid: next.cid,
					dirty: 0,
					deleted: false,
					// The value an editor holds did not change: neither does its revision.
					revision: same ? row.revision : ++meta.sequence
				});
		}
		for (const next of remote.values()) {
			changed = true;
			await records.put({
				space: uri,
				author,
				collection: next.collection,
				rkey: next.rkey,
				value: next.record,
				cid: next.cid,
				dirty: 0,
				deleted: false,
				revision: ++meta.sequence
			});
		}
		if (!space.joined) await tx.objectStore('spaces').put({ ...space, digest: snapshot.digest });
		await tx.objectStore('meta').put(meta);
		return { changed, conflicts: created };
	}
	/**
	 * The server accepted these writes, and its repo in the space now has `digest`. Newer
	 * local edits stay pending on top of the new base.
	 */
	acknowledge(owner: string, uri: string, acks: readonly Acknowledgement[], digest: string) {
		return this.tx(['meta', 'spaces', 'records'], async (tx) => {
			const meta = await this.#leased(tx, owner);
			const records = tx.objectStore('records');
			const space = await tx.objectStore('spaces').get(uri);
			for (const { sent, cid, value } of acks) {
				const key = recordKey(sent);
				const current = await records.get(key);
				if (!current) {
					// Deleted here while the write was on its way: the server has it now, so the
					// delete has to be sent too. Not for a space that is being deleted as a whole.
					if (cid !== undefined && space && !space.remove)
						await records.put({
							space: sent.space,
							author: sent.author,
							collection: sent.collection,
							rkey: sent.rkey,
							revision: ++meta.sequence,
							dirty: 1,
							deleted: true,
							value: {},
							cid
						});
				} else if (current.revision === sent.revision) {
					if (sent.deleted) await records.delete(key);
					else {
						// The revision is the editor's compare-and-set token: it moves only when the
						// value does (here: when the server stored a blob under another MIME type).
						const changed = value !== undefined && !equalRecords(value, current.value);
						await records.put({
							...answered(current),
							value: value ?? current.value,
							cid: cid!,
							dirty: 0,
							revision: changed ? ++meta.sequence : current.revision
						});
					}
				} else if (cid === undefined) {
					// A newer local version, now based on the server not having the record.
					const { cid: _cid, ...rest } = answered(current);
					if (current.deleted) await records.delete(key);
					else await records.put(rest);
				} else await records.put({ ...answered(current), cid });
			}
			// Also for a space deleted here meanwhile: its delete is checked against this digest.
			if (space) await tx.objectStore('spaces').put({ ...space, digest });
			await tx.objectStore('meta').put(meta);
		});
	}
	/** Mark uploaded blobs as held by the server once a record that refers to them was accepted. */
	blobsUploaded(uploaded: ReadonlyMap<string, string>) {
		return this.tx(['blobs'], async (tx) => {
			for (const [cid, mimeType] of uploaded) {
				const row = await tx.objectStore('blobs').get(cid);
				if (!row) continue;
				const { remoteMimeType: _previous, ...rest } = row;
				await tx.objectStore('blobs').put({
					...rest,
					remote: true,
					...(mimeType !== row.mimeType ? { remoteMimeType: mimeType } : {})
				});
			}
		});
	}
	/**
	 * The outcome of one space's attempt. Like every sync write it needs the lease: a pass that
	 * lost it must not overwrite what the tab that took over found. A refusal (`unsafe-space`),
	 * from whichever request, makes the space unchecked again, as `policyRefused` does.
	 */
	spaceResult(owner: string, uri: string, error: SpacesErrorInfo | undefined, retryAt?: number) {
		return this.tx(['meta', 'spaces'], async (tx) => {
			await this.#leased(tx, owner);
			const row = await tx.objectStore('spaces').get(uri);
			if (!row) return;
			const { error: _error, retryAt: _retryAt, ...rest } = row;
			if (error?.code === 'unsafe-space') delete rest.policyCheckedAt;
			await tx
				.objectStore('spaces')
				.put(
					error
						? { ...rest, error, attempts: row.attempts + 1, ...(retryAt ? { retryAt } : {}) }
						: { ...rest, attempts: 0, lastSyncedAt: Date.now() }
				);
		});
	}
	/** These records' requests were refused or never sent: nothing of them is on its way. */
	unsent(owner: string, records: readonly RecordRow[]) {
		return this.tx(['meta', 'records'], async (tx) => {
			await this.#leased(tx, owner);
			const store = tx.objectStore('records');
			for (const record of records) {
				const current = await store.get(recordKey(record));
				if (current && hasSent(current)) await store.put(answered(current));
			}
		});
	}
}
