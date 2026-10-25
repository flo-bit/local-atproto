import type { Blob as AtprotoBlob, Did, Nsid } from '@atcute/lexicons';
import { isDid, isNsid, isRecordKey } from '@atcute/lexicons/syntax';
import * as v from '@atcute/lexicons/validations';
import { encode } from '@atcute/cbor';
import { fromString, create as createCid, toString as cidString } from '@atcute/cid';
import * as TID from '@atcute/tid';
import { collectLocalBlobRefs, createLocalBlobRef, isLocalBlobRef } from './references.js';
import type { LocalBlobRef } from './types.js';
import { PersonalStorage, type StoredPersonalRecord } from './personal-storage.js';
import { normalizeWrite } from './normalize.js';
import {
	PersonalDataError,
	type CollectionInput,
	type CollectionValue,
	type OpenPersonalDataOptions,
	type PersonalConnection,
	type PersonalDataEvent,
	type PersonalDataListener,
	type PersonalEntry,
	type PersonalRecordSchema,
	type PersonalSyncState,
	type PersonalWriteOptions,
	type SpaceSnapshot
} from './personal-types.js';

const MAX_RECORD_BYTES = 1024 * 1024;
const MAX_BLOB_BYTES = 32 * 1024 * 1024;
const PLACEHOLDER_CID = 'bafkreiaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

/** Browser-only open; importing the module is SSR-safe. */
export async function openPersonalData(options: OpenPersonalDataOptions): Promise<PersonalData> {
	if (!options.namespace || !isNsid(options.spaceType) || !isRecordKey(options.skey ?? 'main'))
		throw new TypeError('A namespace, valid spaceType NSID, and valid space key are required.');
	if (
		options.syncIntervalMs !== undefined &&
		(!Number.isFinite(options.syncIntervalMs) || options.syncIntervalMs < 0)
	)
		throw new TypeError('syncIntervalMs must be a nonnegative finite number.');
	let instance: PersonalData | undefined;
	const storage = await PersonalStorage.open(options, (type) => {
		options.onStorageEvent?.(type);
		instance?.storageEvent(type);
	});
	try {
		const selected = await storage.selectedScope();
		const scope = selected && validSelectedScope(selected, options) ? selected : 'anonymous';
		instance = new PersonalData(storage, Object.freeze({ ...options }), scope);
		return instance;
	} catch (error) {
		storage.close();
		throw error;
	}
}

export class PersonalData {
	#scope = 'anonymous';
	#connection: PersonalConnection | undefined;
	#controller: AbortController | undefined;
	#running: Promise<void> | undefined;
	#resync = false;
	#closed = false;
	#transition = false;
	#scheduled: ReturnType<typeof setTimeout> | undefined;
	#interval?: ReturnType<typeof setInterval>;
	#channel: BroadcastChannel | undefined;
	#listeners = new Set<PersonalDataListener>();
	#state: PersonalSyncState = { status: 'local-only' };
	#wake = () => this.#schedule();
	readonly blobs: {
		add: (blob: Blob) => Promise<LocalBlobRef>;
		get: (
			ref: LocalBlobRef | AtprotoBlob,
			options?: { cachedOnly?: boolean }
		) => Promise<Blob | undefined>;
		prefetch: (refs: readonly (LocalBlobRef | AtprotoBlob)[]) => Promise<void>;
	};
	constructor(
		readonly storage: PersonalStorage,
		readonly options: Readonly<OpenPersonalDataOptions>,
		scope = 'anonymous'
	) {
		this.#scope = scope;
		if (scope !== 'anonymous') {
			const [did, space] = JSON.parse(scope);
			this.#state = { status: 'local-only', target: { did, space } };
		}
		this.blobs = {
			add: (blob) => this.#addBlob(blob),
			get: (ref, options) => this.#getBlob(ref, options?.cachedOnly ?? false),
			prefetch: async (refs) => {
				for (const ref of refs) await this.#getBlob(ref, false);
			}
		};
		if (options.broadcast !== false && typeof BroadcastChannel !== 'undefined') {
			this.#channel = new BroadcastChannel(
				`local-atproto-personal:${storage.db.name}:${options.namespace}`
			);
			this.#channel.onmessage = ({ data }) => {
				if (data?.scope !== this.#scope || this.#closed) return;
				this.#emit({ type: 'records-changed' });
				this.#schedule();
			};
		}
		if (typeof window !== 'undefined') {
			window.addEventListener('online', this.#wake);
			window.addEventListener('focus', this.#wake);
		}
		if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.#wake);
		const interval = options.syncIntervalMs ?? 30_000;
		if (interval) {
			this.#interval = setInterval(this.#wake, interval);
			this.#interval.unref?.();
		}
	}
	getSyncState(): PersonalSyncState {
		return structuredClone(this.#state);
	}
	subscribe(listener: PersonalDataListener): () => void {
		this.#listeners.add(listener);
		return () => this.#listeners.delete(listener);
	}
	#emit(event: PersonalDataEvent) {
		for (const listener of this.#listeners) {
			try {
				listener(event);
			} catch {
				/* A subscriber cannot break a durable save. */
			}
		}
	}
	#changed(scope: string, collection?: Nsid) {
		if (scope === this.#scope)
			this.#emit({ type: 'records-changed', ...(collection ? { collection } : {}) });
		this.#broadcast(scope);
	}
	#broadcast(scope: string) {
		try {
			this.#channel?.postMessage({ scope });
		} catch {
			/* Notifications cannot invalidate a committed write. */
		}
	}
	#setState(state: PersonalSyncState) {
		this.#state = state;
		this.#emit({ type: 'sync-changed' });
	}
	#assertOpen() {
		if (this.#closed) throw new PersonalDataError('closed', 'Personal data is closed.');
		if (this.#transition)
			throw new PersonalDataError('busy', 'An account transition is in progress.');
	}
	#assertScope(scope: string) {
		this.#assertOpen();
		if (scope !== this.#scope)
			throw new PersonalDataError(
				'disconnected',
				'The active account changed during this operation.'
			);
	}
	storageEvent(type: 'storage-blocked' | 'storage-closed') {
		if (type === 'storage-closed') {
			this.#closed = true;
			this.#controller?.abort();
			this.#setState({ status: 'closed' });
			this.#cleanup();
		}
		this.#emit({ type });
	}
	collection<S extends PersonalRecordSchema>(schema: S): PersonalCollection<S> {
		const collection = schema.object.shape.$type.expected;
		if (!isNsid(collection))
			throw new TypeError('Expected an atcute record schema with a literal $type NSID.');
		return new PersonalCollection(this, schema, collection);
	}

	async connect(
		connection: PersonalConnection,
		options: { adoptAnonymous?: boolean } = {}
	): Promise<void> {
		this.#assertOpen();
		const target = { did: connection.did, space: connection.space };
		if (
			!isDid(target.did) ||
			target.space !==
				`at://${target.did}/space/${this.options.spaceType}/${this.options.skey ?? 'main'}`
		)
			throw new PersonalDataError(
				'unsafe-space',
				'Connection must name the configured personal space owned by this account.'
			);
		const previousScope = this.#scope;
		const previousTarget = this.#state.target;
		this.#transition = true;
		try {
			await this.#stop();
			const scope = JSON.stringify([target.did, target.space]);
			if (options.adoptAnonymous) await this.storage.adopt(scope);
			else await this.storage.select(scope);
			this.#scope = scope;
			// Capture immutable identity instead of trusting a caller-mutated adapter later.
			this.#connection = connection;
			this.#controller = new AbortController();
		} catch (error) {
			this.#scope = previousScope;
			this.#setState({
				status: 'local-only',
				...(previousTarget ? { target: previousTarget } : {})
			});
			throw error;
		} finally {
			this.#transition = false;
			this.#emit({ type: 'scope-changed' });
		}
		this.#setState({ status: 'idle', target });
		this.#broadcast('anonymous');
		// Adoption changes the destination dataset even if network sync cannot run.
		if (options.adoptAnonymous) this.#broadcast(this.#scope);
		this.#schedule();
	}
	async disconnect(): Promise<void> {
		this.#assertOpen();
		this.#transition = true;
		try {
			await this.#stop();
			await this.storage.select('anonymous');
		} finally {
			this.#scope = 'anonymous';
			this.#transition = false;
			this.#setState({ status: 'local-only' });
			this.#emit({ type: 'scope-changed' });
		}
	}
	async #stop() {
		clearTimeout(this.#scheduled);
		this.#scheduled = undefined;
		this.#resync = false;
		this.#controller?.abort();
		this.#connection = undefined;
		await this.#running?.catch(() => {});
		this.#controller = undefined;
	}
	#schedule() {
		if (this.#closed || this.#transition || !this.#connection) return;
		if (this.#running) {
			this.#resync = true;
			return;
		}
		if (this.#scheduled) return;
		this.#scheduled = setTimeout(() => {
			this.#scheduled = undefined;
			void this.sync().catch(() => {});
		}, 25);
		this.#scheduled.unref?.();
	}
	async sync(): Promise<void> {
		this.#assertOpen();
		if (this.#running) return this.#running;
		const connection = this.#connection;
		const signal = this.#controller?.signal;
		if (!connection || !signal) return;
		clearTimeout(this.#scheduled);
		this.#scheduled = undefined;
		const scope = this.#scope;
		this.#running = this.#synchronize(connection, scope, signal);
		try {
			await this.#running;
		} finally {
			this.#running = undefined;
			if (this.#resync) {
				this.#resync = false;
				this.#schedule();
			}
		}
	}
	async #synchronize(connection: PersonalConnection, scope: string, connectionSignal: AbortSignal) {
		const pass = new AbortController();
		const abort = () => pass.abort();
		connectionSignal.addEventListener('abort', abort, { once: true });
		if (connectionSignal.aborted) pass.abort();
		const signal = pass.signal;
		let leaseError: unknown;
		const owner = crypto.randomUUID();
		let heartbeat: ReturnType<typeof setInterval> | undefined;
		const [did, space] = JSON.parse(scope) as [Did, string];
		const target = { did, space };
		let acquired = false;
		const active = async () => {
			if (
				signal.aborted ||
				this.#connection !== connection ||
				this.#scope !== scope ||
				connection.did !== target.did ||
				connection.space !== target.space
			)
				throw new PersonalDataError('disconnected', 'The synchronization connection changed.');
			if (!(await this.storage.lease(scope, owner, false, acquired)))
				throw new PersonalDataError(
					'busy',
					'Another tab is syncing this space or its lease was lost.'
				);
			acquired = true;
		};
		try {
			await active();
			heartbeat = setInterval(() => {
				void active().catch((error: unknown) => {
					leaseError = error;
					pass.abort();
				});
			}, 5_000);
			heartbeat.unref?.();
			this.#setState({ status: 'syncing', target });
			const state = await this.storage.state(scope);
			await connection.ensureSpace({ create: !state?.provisioned, signal });
			await active();
			await this.storage.provisioned(scope, owner);
			// Freeze this pass; edits during requests remain pending for a later pass.
			const pending = (await this.storage.list(scope)).filter((r) => r.pending);
			for (const row of pending) {
				await active();
				if (row.deleted) {
					await connection.deleteRecord({ collection: row.collection, rkey: row.id, signal });
					await active();
					await this.storage.acknowledge(scope, owner, row);
				} else {
					const uploads = new Map<string, AtprotoBlob>();
					for (const ref of collectLocalBlobRefs(row.value)) {
						const asset = await this.storage.asset(scope, ref.key);
						if (!asset || asset.bytes.byteLength !== ref.size || asset.mimeType !== ref.mimeType)
							throw new PersonalDataError('missing-blob', `Missing local blob: ${ref.key}`);
						// Upload again on a later attempt: unreferenced remote uploads may have expired.
						await active();
						const uploaded = await connection.uploadBlob(
							new Blob([asset.bytes], { type: asset.mimeType }),
							signal
						);
						await verifyBlob(uploaded, new Uint8Array(asset.bytes));
						if (uploaded.mimeType !== ref.mimeType)
							throw new PersonalDataError('invalid-record', 'Blob upload changed its MIME type.');
						await active();
						await this.storage.mapUpload(scope, ref.key, uploaded.ref.$link);
						uploads.set(ref.key, uploaded);
					}
					const materialized = replaceBlobs(row.value, (ref) => uploads.get(ref.key)!) as Record<
						string,
						unknown
					>;
					if (encode(materialized).length > MAX_RECORD_BYTES)
						throw new PersonalDataError(
							'invalid-record',
							'Record exceeds the space record size limit.'
						);
					await active();
					await connection.putRecord({
						collection: row.collection,
						rkey: row.id,
						record: materialized,
						signal
					});
					await active();
					await this.storage.acknowledge(scope, owner, row, materialized);
				}
				this.#changed(scope, row.collection);
			}
			await active();
			const revision = await connection.getRevision(signal);
			await active();
			const baseline = await this.storage.state(scope);
			if (revision === null) {
				if (baseline?.seenRemote)
					throw new PersonalDataError(
						'space-missing',
						'The previously synced remote repo is missing. Local content was retained.'
					);
			} else if (revision !== baseline?.remoteRevision) {
				const snapshot = await connection.getRepo(signal);
				validateSnapshot(snapshot);
				await active();
				await this.storage.applySnapshot(scope, owner, snapshot);
				this.#changed(scope);
			}
			await active();
			this.#setState({ status: 'idle', target, lastSyncedAt: Date.now() });
		} catch (error) {
			if (!connectionSignal.aborted && this.#connection === connection && this.#scope === scope) {
				const cause = leaseError ?? error;
				const failure =
					cause instanceof PersonalDataError
						? cause
						: new PersonalDataError(
								'network',
								'Synchronization failed; local changes were retained.'
							);
				this.#setState({
					status: 'error',
					target,
					error: { code: failure.code, message: failure.message }
				});
				throw failure;
			}
		} finally {
			clearInterval(heartbeat);
			connectionSignal.removeEventListener('abort', abort);
			await this.storage.lease(scope, owner, true).catch(() => {});
		}
	}

	async read(collection: Nsid, id?: string) {
		this.#assertOpen();
		const scope = this.#scope;
		const rows =
			id === undefined
				? await this.storage.list(scope)
				: [await this.storage.get(scope, collection, id)];
		this.#assertScope(scope);
		return rows.filter(
			(r): r is StoredPersonalRecord => !!r && !r.deleted && r.collection === collection
		);
	}
	async write(
		schema: PersonalRecordSchema,
		collection: Nsid,
		id: string,
		value: Record<string, unknown> | null,
		options: PersonalWriteOptions
	) {
		this.#assertOpen();
		const scope = this.#scope;
		if (!isRecordKey(id) || !v.safeParse(schema.key, id).ok)
			throw new PersonalDataError('invalid-record', 'Record key does not match the lexicon.');
		if (value !== null) {
			try {
				const normalized = normalizeWrite({ action: 'put', collection, rkey: id, record: value });
				if (normalized.action === 'put') value = normalized.record;
			} catch {
				throw new PersonalDataError(
					'invalid-record',
					'Record contains a value outside the ATProto data model.'
				);
			}
			validateLocal(schema, value);
		}
		const row = await this.storage.write(scope, collection, id, value, (previous) => {
			if (
				options.expectedRevision !== undefined &&
				options.expectedRevision !== (previous?.revision ?? 0)
			)
				throw new PersonalDataError(
					'stale-record',
					'The record changed locally. Reload or merge before saving.'
				);
			if (
				previous &&
				!previous.deleted &&
				!isValidStored(schema, previous) &&
				!options.replaceInvalid
			)
				throw new PersonalDataError(
					'invalid-record',
					'Unsupported remote content is protected. Explicitly opt in to replacing it.'
				);
		});
		this.#changed(scope, collection);
		this.#schedule();
		this.#assertScope(scope);
		return row;
	}
	async #addBlob(blob: Blob): Promise<LocalBlobRef> {
		this.#assertOpen();
		const scope = this.#scope;
		if (!blob.type || blob.size > MAX_BLOB_BYTES)
			throw new PersonalDataError(
				'invalid-record',
				'Blobs need a MIME type and must not exceed 32 MiB.'
			);
		const bytes = new Uint8Array(await blob.arrayBuffer());
		const cid = await createCid(0x55, bytes);
		const key =
			`sha256:${Array.from(cid.digest.contents, (b) => b.toString(16).padStart(2, '0')).join('')}` as const;
		this.#assertScope(scope);
		const existing = await this.storage.asset(scope, key);
		if (existing && existing.mimeType !== blob.type)
			throw new PersonalDataError(
				'invalid-record',
				'These bytes are already stored with a different MIME type.'
			);
		if (!existing) await this.storage.putAsset(scope, key, blob);
		this.#assertScope(scope);
		return createLocalBlobRef({ key, mimeType: blob.type, size: blob.size });
	}
	async #getBlob(ref: LocalBlobRef | AtprotoBlob, cachedOnly: boolean): Promise<Blob | undefined> {
		this.#assertOpen();
		const scope = this.#scope;
		const local = isLocalBlobRef(ref);
		const key = local ? ref.key : ref.ref.$link;
		const cached = await this.storage.asset(scope, key);
		this.#assertScope(scope);
		if (cached) {
			if (cached.bytes.byteLength !== ref.size)
				throw new PersonalDataError(
					'invalid-snapshot',
					'Cached blob size does not match its reference.'
				);
			return new Blob([cached.bytes], { type: ref.mimeType });
		}
		if (cachedOnly) return undefined;
		if (local) throw new PersonalDataError('missing-blob', 'Local blob bytes are missing.');
		const connection = this.#connection;
		const signal = this.#controller?.signal;
		if (!connection || !signal)
			throw new PersonalDataError(
				'disconnected',
				'This blob is not cached. Connect to download it.'
			);
		if (JSON.stringify([connection.did, connection.space]) !== scope)
			throw new PersonalDataError('disconnected', 'The blob connection identity changed.');
		if (ref.size > MAX_BLOB_BYTES)
			throw new PersonalDataError('invalid-record', 'Blob exceeds the 32 MiB cache limit.');
		const blob = await connection.getBlob(ref, signal);
		const bytes = new Uint8Array(await blob.arrayBuffer());
		await verifyBlob(ref, bytes);
		this.#assertScope(scope);
		if (signal.aborted || connection !== this.#connection)
			throw new PersonalDataError('disconnected', 'Connection changed while downloading a blob.');
		const typed = new Blob([bytes], { type: ref.mimeType });
		await this.storage.putAsset(scope, key, typed);
		this.#assertScope(scope);
		return typed;
	}
	#cleanup() {
		clearInterval(this.#interval);
		clearTimeout(this.#scheduled);
		this.#channel?.close();
		this.#channel = undefined;
		if (typeof window !== 'undefined') {
			window.removeEventListener('online', this.#wake);
			window.removeEventListener('focus', this.#wake);
		}
		if (typeof document !== 'undefined')
			document.removeEventListener('visibilitychange', this.#wake);
	}
	async close() {
		if (this.#closed) return;
		this.#transition = true;
		await this.#stop();
		this.#closed = true;
		this.#cleanup();
		this.storage.close();
		this.#setState({ status: 'closed' });
		this.#listeners.clear();
	}
}

export class PersonalCollection<S extends PersonalRecordSchema> {
	constructor(
		readonly data: PersonalData,
		readonly schema: S,
		readonly nsid: Nsid
	) {}
	subscribe(listener: PersonalDataListener) {
		return this.data.subscribe(listener);
	}
	async get(id: string): Promise<PersonalEntry<CollectionValue<S>> | undefined> {
		const row = (await this.data.read(this.nsid, id))[0];
		return row ? this.#entry(row) : undefined;
	}
	async list(): Promise<Array<PersonalEntry<CollectionValue<S>>>> {
		return (await this.data.read(this.nsid))
			.sort((a, b) => a.id.localeCompare(b.id))
			.map((r) => this.#entry(r));
	}
	async create(value: CollectionInput<S>, options: { id?: string } = {}): Promise<string> {
		const id = options.id ?? TID.now();
		await this.put(id, value, { expectedRevision: 0 });
		return id;
	}
	async put(
		id: string,
		value: CollectionInput<S>,
		options: PersonalWriteOptions = {}
	): Promise<PersonalEntry<CollectionValue<S>>> {
		return this.#entry(
			await this.data.write(this.schema, this.nsid, id, { ...value, $type: this.nsid }, options)
		);
	}
	async delete(id: string, options: PersonalWriteOptions = {}): Promise<void> {
		await this.data.write(this.schema, this.nsid, id, null, options);
	}
	#entry(row: StoredPersonalRecord): PersonalEntry<CollectionValue<S>> {
		const metadata = { id: row.id, revision: row.revision, pending: row.pending };
		if (!isValidStored(this.schema, row))
			return {
				...metadata,
				valid: false,
				value: row.value,
				error: 'Record does not match the supported lexicon.'
			};
		return { ...metadata, valid: true, value: row.value as CollectionValue<S> };
	}
}
function replaceBlobs(value: unknown, replace: (ref: LocalBlobRef) => AtprotoBlob): unknown {
	if (isLocalBlobRef(value)) return replace(value);
	if (Array.isArray(value)) return value.map((v) => replaceBlobs(v, replace));
	if (value !== null && typeof value === 'object') {
		if ('$atprotoLocal' in value)
			throw new PersonalDataError(
				'invalid-record',
				'Personal records only support local blob placeholders. Use relative IDs for links.'
			);
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceBlobs(v, replace)]));
	}
	return value;
}
function validateLocal(schema: PersonalRecordSchema, value: Record<string, unknown>) {
	try {
		const expanded = replaceBlobs(value, (ref) => ({
			$type: 'blob',
			ref: { $link: PLACEHOLDER_CID },
			mimeType: ref.mimeType,
			size: ref.size
		}));
		if (
			!v.safeParse(schema, expanded, { strict: true }).ok ||
			encode(expanded).length > MAX_RECORD_BYTES
		)
			throw new Error('Invalid record');
	} catch {
		throw new PersonalDataError(
			'invalid-record',
			'Record does not match its lexicon or exceeds the 1 MiB encoded size limit.'
		);
	}
}
function isValidStored(schema: PersonalRecordSchema, row: StoredPersonalRecord) {
	return (
		(row.pending || collectLocalBlobRefs(row.value).length === 0) && isValidLocal(schema, row.value)
	);
}
function isValidLocal(schema: PersonalRecordSchema, value: Record<string, unknown>) {
	try {
		validateLocal(schema, value);
		return true;
	} catch {
		return false;
	}
}
async function verifyBlob(ref: AtprotoBlob, bytes: Uint8Array) {
	try {
		if (
			ref.$type !== 'blob' ||
			!ref.mimeType ||
			ref.size !== bytes.length ||
			bytes.length > MAX_BLOB_BYTES
		)
			throw new Error();
		const cid = fromString(ref.ref.$link);
		if (cid.codec !== 0x55 || cidString(await createCid(0x55, bytes)) !== ref.ref.$link)
			throw new Error();
	} catch {
		throw new PersonalDataError('invalid-snapshot', 'Blob bytes do not match their reference.');
	}
}
function validSelectedScope(scope: string, options: OpenPersonalDataOptions) {
	if (scope === 'anonymous') return true;
	try {
		const value: unknown = JSON.parse(scope);
		return (
			Array.isArray(value) &&
			value.length === 2 &&
			isDid(value[0]) &&
			value[1] === `at://${value[0]}/space/${options.spaceType}/${options.skey ?? 'main'}`
		);
	} catch {
		return false;
	}
}
function validateSnapshot(snapshot: SpaceSnapshot) {
	const seen = new Set<string>();
	if (!snapshot.revision || !Array.isArray(snapshot.records))
		throw new PersonalDataError('invalid-snapshot', 'Snapshot is incomplete.');
	for (const row of snapshot.records) {
		const key = JSON.stringify([row.collection, row.rkey]);
		if (
			!isNsid(row.collection) ||
			!isRecordKey(row.rkey) ||
			!row.record ||
			typeof row.record !== 'object' ||
			Array.isArray(row.record) ||
			seen.has(key)
		)
			throw new PersonalDataError(
				'invalid-snapshot',
				'Snapshot contains an invalid or duplicate record.'
			);
		seen.add(key);
	}
}
