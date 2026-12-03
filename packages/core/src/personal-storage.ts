import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction } from 'idb';
import type { Nsid } from '@atcute/lexicons';
import { collectLocalBlobRefs } from './references.js';
import { equalRecords } from './normalize.js';
import {
	PersonalDataError,
	personalError,
	type OpenPersonalDataOptions,
	type SpaceSnapshot
} from './personal-types.js';

export interface StoredPersonalRecord {
	collection: Nsid;
	id: string;
	revision: number;
	dirty: 0 | 1;
	deleted: boolean;
	value: Record<string, unknown>;
}
interface Metadata extends OpenPersonalDataOptions {
	key: 'owner';
	version: 1;
	sequence: number;
	remoteRevision?: string;
	provisioned?: boolean;
	seenRemote?: boolean;
	lease?: { owner: string; expires: number };
}
interface Asset {
	key: string;
	bytes: ArrayBuffer;
	mimeType: string;
}
interface PersonalDatabase extends DBSchema {
	records: {
		key: [string, string];
		value: StoredPersonalRecord;
		indexes: { collection: string; dirty: number };
	};
	metadata: { key: string; value: Metadata };
	blobs: { key: string; value: Asset };
}
type Stores = Array<'records' | 'metadata' | 'blobs'>;
type Transaction = IDBPTransaction<PersonalDatabase, Stores, 'readwrite'>;
export const personalDatabaseName = ({ did, spaceType }: OpenPersonalDataOptions) =>
	`local-atproto:private:v1:${JSON.stringify([spaceType, did])}`;

export class PersonalStorage {
	private constructor(readonly db: IDBPDatabase<PersonalDatabase>) {}
	static async open(
		options: OpenPersonalDataOptions,
		lifecycle: (type: 'storage-blocked' | 'storage-closed') => void
	) {
		if (typeof indexedDB === 'undefined')
			throw new PersonalDataError(
				'storage-error',
				'IndexedDB is unavailable. Open personal data in the browser.'
			);
		let storage: PersonalStorage | undefined;
		try {
			const db = await openDB<PersonalDatabase>(personalDatabaseName(options), 1, {
				upgrade(db, _old, _new, tx) {
					const records = db.createObjectStore('records', { keyPath: ['collection', 'id'] });
					records.createIndex('collection', 'collection');
					records.createIndex('dirty', 'dirty');
					db.createObjectStore('metadata', { keyPath: 'key' });
					db.createObjectStore('blobs', { keyPath: 'key' });
					void tx
						.objectStore('metadata')
						.put({ ...options, key: 'owner', version: 1, sequence: 0 })
						.catch(() => {});
				},
				blocked: () => lifecycle('storage-blocked'),
				blocking: () => {
					db.close();
					lifecycle('storage-closed');
				},
				terminated: () => lifecycle('storage-closed')
			});
			storage = new PersonalStorage(db);
			await storage.#transaction(['metadata', 'records', 'blobs'], async (tx) => {
				const owner = await tx.objectStore('metadata').get('owner');
				if (
					!owner ||
					owner.did !== options.did ||
					owner.spaceType !== options.spaceType ||
					owner.version !== 1
				)
					throw new PersonalDataError(
						'unsafe-space',
						'The local database has missing or mismatched owner metadata.'
					);
			});
			return storage;
		} catch (error) {
			storage?.close();
			throw personalError(error);
		}
	}
	state() {
		return this.db.get('metadata', 'owner');
	}
	get(collection: Nsid, id: string) {
		return this.db.get('records', [collection, id]);
	}
	list(collection?: Nsid) {
		return collection
			? this.db.getAllFromIndex('records', 'collection', collection)
			: this.db.getAll('records');
	}
	pendingCount() {
		return this.db.countFromIndex('records', 'dirty', 1);
	}
	async #transaction<T>(stores: Stores, run: (tx: Transaction) => Promise<T>): Promise<T> {
		let tx: Transaction | undefined;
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
			throw personalError(error);
		}
	}
	write(
		collection: Nsid,
		id: string,
		value: Record<string, unknown> | null,
		check: (previous: StoredPersonalRecord | undefined) => void
	) {
		return this.#transaction(['records', 'metadata', 'blobs'], async (tx) => {
			for (const ref of collectLocalBlobRefs(value)) {
				const asset = await tx.objectStore('blobs').get(ref.key);
				if (!asset || asset.mimeType !== ref.mimeType || asset.bytes.byteLength !== ref.size)
					throw new PersonalDataError('missing-blob', 'Local blob bytes or metadata are missing.');
			}
			const previous = await tx.objectStore('records').get([collection, id]);
			check(previous);
			const state = (await tx.objectStore('metadata').get('owner'))!;
			const record: StoredPersonalRecord = {
				collection,
				id,
				revision: ++state.sequence,
				dirty: 1,
				deleted: value === null,
				value: value ?? {}
			};
			await tx.objectStore('records').put(record);
			await tx.objectStore('metadata').put(state);
			return record;
		});
	}
	lease(owner: string, release = false, renew = false): Promise<boolean> {
		return this.#transaction(['metadata'], async (tx) => {
			const store = tx.objectStore('metadata'),
				state = (await store.get('owner'))!;
			if (
				renew &&
				(!state.lease || state.lease.owner !== owner || state.lease.expires <= Date.now())
			)
				return false;
			if (state.lease && state.lease.owner !== owner && state.lease.expires > Date.now())
				return false;
			if (release) {
				if (state.lease?.owner !== owner) return false;
				delete state.lease;
			} else state.lease = { owner, expires: Date.now() + 30_000 };
			await store.put(state);
			return true;
		});
	}
	private assertLease(state: Metadata | undefined, owner: string): asserts state is Metadata {
		if (!state?.lease || state.lease.owner !== owner || state.lease.expires <= Date.now())
			throw new PersonalDataError('busy', 'The synchronization lease was lost.');
	}
	provisioned(owner: string) {
		return this.#transaction(['metadata'], async (tx) => {
			const store = tx.objectStore('metadata'),
				state = await store.get('owner');
			this.assertLease(state, owner);
			state.provisioned = true;
			await store.put(state);
		});
	}
	acknowledge(owner: string, sent: StoredPersonalRecord, materialized?: Record<string, unknown>) {
		return this.#transaction(['records', 'metadata'], async (tx) => {
			const state = await tx.objectStore('metadata').get('owner');
			this.assertLease(state, owner);
			const key: [string, string] = [sent.collection, sent.id];
			const current = await tx.objectStore('records').get(key);
			if (current?.revision === sent.revision) {
				if (sent.deleted) await tx.objectStore('records').delete(key);
				else
					await tx
						.objectStore('records')
						.put({ ...current, value: materialized!, dirty: 0, revision: ++state.sequence });
			}
			delete state.remoteRevision;
			if (!sent.deleted) state.seenRemote = true;
			await tx.objectStore('metadata').put(state);
		});
	}
	applySnapshot(owner: string, snapshot: SpaceSnapshot) {
		return this.#transaction(['records', 'metadata'], async (tx) => {
			const state = await tx.objectStore('metadata').get('owner');
			this.assertLease(state, owner);
			const records = tx.objectStore('records');
			const remote = new Map(
				snapshot.records.map((r) => [JSON.stringify([r.collection, r.rkey]), r])
			);
			for (const row of await records.getAll()) {
				const key = JSON.stringify([row.collection, row.id]),
					next = remote.get(key);
				if (!row.dirty) {
					if (!next) await records.delete([row.collection, row.id]);
					else if (!equalRecords(next.record, row.value))
						await records.put({ ...row, value: next.record, revision: ++state.sequence });
				}
				remote.delete(key);
			}
			for (const next of remote.values())
				await records.put({
					collection: next.collection,
					id: next.rkey,
					value: next.record,
					dirty: 0,
					deleted: false,
					revision: ++state.sequence
				});
			state.remoteRevision = snapshot.revision;
			state.seenRemote = true;
			await tx.objectStore('metadata').put(state);
		});
	}
	asset(key: string) {
		return this.db.get('blobs', key);
	}
	async putAsset(key: string, blob: Blob) {
		const bytes = await blob.arrayBuffer();
		return this.#transaction(['blobs'], async (tx) => {
			const store = tx.objectStore('blobs'),
				existing = await store.get(key);
			if (existing) {
				if (existing.mimeType !== blob.type || existing.bytes.byteLength !== bytes.byteLength)
					throw new PersonalDataError(
						'invalid-record',
						'These bytes are already stored with different metadata.'
					);
				return;
			}
			await store.put({ key, bytes, mimeType: blob.type });
		});
	}
	close() {
		this.db.close();
	}
}
