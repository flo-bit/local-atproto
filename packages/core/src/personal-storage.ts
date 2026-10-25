import { openDB, type DBSchema, type IDBPDatabase, type IDBPTransaction } from 'idb';
import type { Nsid } from '@atcute/lexicons';
import { collectLocalBlobRefs } from './references.js';
import {
	PersonalDataError,
	personalError,
	type OpenPersonalDataOptions,
	type SpaceSnapshot
} from './personal-types.js';

export interface StoredPersonalRecord {
	namespace: string;
	scope: string;
	collection: Nsid;
	id: string;
	revision: number;
	pending: boolean;
	deleted: boolean;
	value: Record<string, unknown>;
}
interface ScopeState {
	namespace: string;
	scope: string;
	sequence: number;
	remoteRevision?: string;
	provisioned?: boolean;
	seenRemote?: boolean;
	lease?: { owner: string; expires: number };
}
interface Asset {
	namespace: string;
	scope: string;
	key: string;
	bytes: ArrayBuffer;
	mimeType: string;
}
interface PersonalDatabase extends DBSchema {
	records: {
		key: [string, string, string, string];
		value: StoredPersonalRecord;
		indexes: { scope: [string, string] };
	};
	scopes: { key: [string, string]; value: ScopeState };
	assets: { key: [string, string, string]; value: Asset; indexes: { scope: [string, string] } };
	preferences: {
		key: [string, string, string];
		value: { namespace: string; spaceType: string; skey: string; scope: string };
	};
}
type Stores = Array<'records' | 'scopes' | 'assets' | 'preferences'>;
type Transaction = IDBPTransaction<PersonalDatabase, Stores, 'readwrite'>;
const LEASE_MS = 30_000;

export class PersonalStorage {
	private constructor(
		readonly db: IDBPDatabase<PersonalDatabase>,
		readonly namespace: string,
		readonly spaceType: string,
		readonly skey: string
	) {}
	static async open(
		options: OpenPersonalDataOptions,
		lifecycle: (type: 'storage-blocked' | 'storage-closed') => void
	) {
		if (typeof indexedDB === 'undefined')
			throw new PersonalDataError(
				'storage-error',
				'IndexedDB is unavailable. Open personal data in the browser.'
			);
		try {
			const db = await openDB<PersonalDatabase>(
				options.databaseName ?? 'local-atproto-personal',
				1,
				{
					upgrade(db) {
						const records = db.createObjectStore('records', {
							keyPath: ['namespace', 'scope', 'collection', 'id']
						});
						records.createIndex('scope', ['namespace', 'scope']);
						db.createObjectStore('scopes', { keyPath: ['namespace', 'scope'] });
						const assets = db.createObjectStore('assets', {
							keyPath: ['namespace', 'scope', 'key']
						});
						assets.createIndex('scope', ['namespace', 'scope']);
						db.createObjectStore('preferences', { keyPath: ['namespace', 'spaceType', 'skey'] });
					},
					blocked: () => lifecycle('storage-blocked'),
					blocking: () => {
						db.close();
						lifecycle('storage-closed');
					},
					terminated: () => lifecycle('storage-closed')
				}
			);
			return new PersonalStorage(db, options.namespace, options.spaceType, options.skey ?? 'main');
		} catch (error) {
			throw personalError(error);
		}
	}
	async selectedScope() {
		return (await this.db.get('preferences', [this.namespace, this.spaceType, this.skey]))?.scope;
	}
	select(scope: string) {
		return this.#transaction(['preferences'], async (tx) => {
			await tx
				.objectStore('preferences')
				.put({ namespace: this.namespace, spaceType: this.spaceType, skey: this.skey, scope });
		});
	}
	state(scope: string) {
		return this.db.get('scopes', [this.namespace, scope]);
	}
	get(scope: string, collection: Nsid, id: string) {
		return this.db.get('records', [this.namespace, scope, collection, id]);
	}
	list(scope: string) {
		return this.db.getAllFromIndex('records', 'scope', [this.namespace, scope]);
	}
	private fresh(scope: string): ScopeState {
		return { namespace: this.namespace, scope, sequence: 0 };
	}

	/** Always abort and drain a failed transaction, including its tx.done rejection. */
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
				/* Already committed/aborted. */
			}
			await tx?.done.catch(() => {});
			throw personalError(error);
		}
	}
	write(
		scope: string,
		collection: Nsid,
		id: string,
		value: Record<string, unknown> | null,
		check: (previous: StoredPersonalRecord | undefined) => void
	) {
		return this.#transaction(['records', 'scopes', 'assets'], async (tx) => {
			for (const ref of collectLocalBlobRefs(value)) {
				const asset = await tx.objectStore('assets').get([this.namespace, scope, ref.key]);
				if (!asset || asset.mimeType !== ref.mimeType || asset.bytes.byteLength !== ref.size)
					throw new PersonalDataError(
						'missing-blob',
						'Local blob bytes or metadata are missing. Add the blob before saving this record.'
					);
			}
			const previous = await tx.objectStore('records').get([this.namespace, scope, collection, id]);
			check(previous);
			const state =
				(await tx.objectStore('scopes').get([this.namespace, scope])) ?? this.fresh(scope);
			const record: StoredPersonalRecord = {
				namespace: this.namespace,
				scope,
				collection,
				id,
				revision: ++state.sequence,
				pending: true,
				deleted: value === null,
				value: value ?? {}
			};
			await tx.objectStore('records').put(record);
			await tx.objectStore('scopes').put(state);
			return record;
		});
	}
	/** Copy then remove anonymous content atomically; never move it between accounts. */
	adopt(scope: string) {
		return this.#transaction(['records', 'assets', 'scopes', 'preferences'], async (tx) => {
			const records = await tx
				.objectStore('records')
				.index('scope')
				.getAll([this.namespace, 'anonymous']);
			const assets = await tx
				.objectStore('assets')
				.index('scope')
				.getAll([this.namespace, 'anonymous']);
			const state =
				(await tx.objectStore('scopes').get([this.namespace, scope])) ?? this.fresh(scope);
			for (const record of records) {
				if (
					!record.deleted &&
					(await tx
						.objectStore('records')
						.get([this.namespace, scope, record.collection, record.id]))
				)
					throw new PersonalDataError(
						'stale-record',
						'Anonymous and account data have the same record ID. Rename or resolve it before adoption.'
					);
			}
			for (const record of records) {
				if (!record.deleted)
					await tx
						.objectStore('records')
						.put({ ...record, scope, pending: true, revision: ++state.sequence });
				await tx
					.objectStore('records')
					.delete([this.namespace, 'anonymous', record.collection, record.id]);
			}
			for (const asset of assets) {
				const existing = await tx.objectStore('assets').get([this.namespace, scope, asset.key]);
				if (
					existing &&
					asset.key.startsWith('sha256:') &&
					(existing.mimeType !== asset.mimeType ||
						existing.bytes.byteLength !== asset.bytes.byteLength)
				)
					throw new PersonalDataError(
						'invalid-record',
						'Anonymous and account blobs have conflicting metadata.'
					);
				if (!existing) await tx.objectStore('assets').put({ ...asset, scope });
				await tx.objectStore('assets').delete([this.namespace, 'anonymous', asset.key]);
			}
			await tx.objectStore('scopes').put(state);
			await tx
				.objectStore('preferences')
				.put({ namespace: this.namespace, spaceType: this.spaceType, skey: this.skey, scope });
		});
	}
	lease(scope: string, owner: string, release = false, renew = false): Promise<boolean> {
		return this.#transaction(['scopes'], async (tx) => {
			const store = tx.objectStore('scopes');
			const state = (await store.get([this.namespace, scope])) ?? this.fresh(scope);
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
			} else state.lease = { owner, expires: Date.now() + LEASE_MS };
			await store.put(state);
			return true;
		});
	}
	private assertLease(state: ScopeState | undefined, owner: string): asserts state is ScopeState {
		if (!state?.lease || state.lease.owner !== owner || state.lease.expires <= Date.now())
			throw new PersonalDataError('busy', 'The synchronization lease was lost.');
	}
	provisioned(scope: string, owner: string) {
		return this.#transaction(['scopes'], async (tx) => {
			const store = tx.objectStore('scopes');
			const state = await store.get([this.namespace, scope]);
			this.assertLease(state, owner);
			state.provisioned = true;
			await store.put(state);
		});
	}
	acknowledge(
		scope: string,
		owner: string,
		sent: StoredPersonalRecord,
		materialized?: Record<string, unknown>
	) {
		return this.#transaction(['records', 'scopes'], async (tx) => {
			const state = await tx.objectStore('scopes').get([this.namespace, scope]);
			this.assertLease(state, owner);
			const key: [string, string, string, string] = [
				this.namespace,
				scope,
				sent.collection,
				sent.id
			];
			const current = await tx.objectStore('records').get(key);
			// A response to an old upload must never acknowledge a newer local edit.
			if (current?.revision === sent.revision) {
				if (sent.deleted) await tx.objectStore('records').delete(key);
				else
					await tx
						.objectStore('records')
						.put({ ...current, value: materialized!, pending: false, revision: ++state.sequence });
			}
			// Even an unchanged commit must be downloaded after an upload/retry.
			delete state.remoteRevision;
			if (!sent.deleted) state.seenRemote = true;
			await tx.objectStore('scopes').put(state);
		});
	}
	applySnapshot(scope: string, owner: string, snapshot: SpaceSnapshot) {
		return this.#transaction(['records', 'scopes'], async (tx) => {
			const state = await tx.objectStore('scopes').get([this.namespace, scope]);
			this.assertLease(state, owner);
			const records = tx.objectStore('records');
			const local = await records.index('scope').getAll([this.namespace, scope]);
			const remote = new Map(
				snapshot.records.map((r) => [JSON.stringify([r.collection, r.rkey]), r])
			);
			for (const row of local) {
				const key = JSON.stringify([row.collection, row.id]);
				if (row.pending) {
					remote.delete(key);
					continue;
				}
				const next = remote.get(key);
				if (!next) await records.delete([this.namespace, scope, row.collection, row.id]);
				else if (JSON.stringify(next.record) !== JSON.stringify(row.value))
					await records.put({ ...row, value: next.record, revision: ++state.sequence });
				remote.delete(key);
			}
			for (const next of remote.values())
				await records.put({
					namespace: this.namespace,
					scope,
					collection: next.collection,
					id: next.rkey,
					value: next.record,
					pending: false,
					deleted: false,
					revision: ++state.sequence
				});
			state.remoteRevision = snapshot.revision;
			state.seenRemote = true;
			await tx.objectStore('scopes').put(state);
		});
	}
	asset(scope: string, key: string) {
		return this.db.get('assets', [this.namespace, scope, key]);
	}
	async putAsset(scope: string, key: string, blob: Blob) {
		const bytes = await blob.arrayBuffer();
		return this.#transaction(['assets'], async (tx) => {
			const store = tx.objectStore('assets');
			const existing = await store.get([this.namespace, scope, key]);
			if (key.startsWith('sha256:') && existing) {
				if (existing.mimeType !== blob.type || existing.bytes.byteLength !== bytes.byteLength)
					throw new PersonalDataError(
						'invalid-record',
						'These bytes are already stored with different metadata.'
					);
				return;
			}
			await store.put({ namespace: this.namespace, scope, key, bytes, mimeType: blob.type });
		});
	}
	/** Alias the locally uploaded bytes by CID, so acknowledged records remain available offline. */
	mapUpload(scope: string, key: string, cid: string) {
		return this.#transaction(['assets'], async (tx) => {
			const store = tx.objectStore('assets');
			const asset = await store.get([this.namespace, scope, key]);
			if (!asset) throw new PersonalDataError('missing-blob', 'Local blob bytes are missing.');
			await store.put({ ...asset, key: cid });
		});
	}
	close() {
		this.db.close();
	}
}
