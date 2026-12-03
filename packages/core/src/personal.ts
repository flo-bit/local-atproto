import type { Blob as AtprotoBlob, Nsid } from '@atcute/lexicons';
import { isDid, isNsid, isRecordKey } from '@atcute/lexicons/syntax';
import * as v from '@atcute/lexicons/validations';
import { encode } from '@atcute/cbor';
import { fromString, create as createCid, toString as cidString } from '@atcute/cid';
import * as TID from '@atcute/tid';
import { collectLocalBlobRefs, createLocalBlobRef, isLocalBlobRef } from './references.js';
import { PersonalStorage, type StoredPersonalRecord } from './personal-storage.js';
import { normalizeRecord } from './normalize.js';
import { createAtcutePersonalConnection } from './spaces.js';
import {
	PersonalDataError,
	type CollectionInput,
	type CollectionValue,
	type LocalBlobRef,
	type OpenPersonalDataOptions,
	type PersonalAuth,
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

/** Browser-only open; importing the module is SSR-safe. No network access. */
export async function openPersonalData(options: OpenPersonalDataOptions): Promise<PersonalData> {
	if (!isDid(options.did) || !isNsid(options.spaceType))
		throw new TypeError('An owner DID and app spaceType NSID are required.');
	let instance: PersonalData | undefined;
	const identity = Object.freeze({ did: options.did, spaceType: options.spaceType });
	const storage = await PersonalStorage.open(identity, (type) => instance?.storageEvent(type));
	try {
		instance = new PersonalData(storage, identity, await storage.pendingCount());
		return instance;
	} catch (error) {
		storage.close();
		throw error;
	}
}

export class PersonalData {
	#identity: Readonly<OpenPersonalDataOptions>;
	get did() {
		return this.#identity.did;
	}
	get space() {
		return `at://${this.did}/space/${this.#identity.spaceType}/main`;
	}
	#storage: PersonalStorage;
	#spaceType: OpenPersonalDataOptions['spaceType'];
	#connection: PersonalConnection | undefined;
	#controller: AbortController | undefined;
	#running: Promise<void> | undefined;
	#resync = false;
	#closed = false;
	#generation = 0;
	#countRequest = 0;
	#closing?: Promise<void>;
	#scheduled: ReturnType<typeof setTimeout> | undefined;
	#interval: ReturnType<typeof setInterval>;
	#channel: BroadcastChannel | undefined;
	#listeners = new Set<PersonalDataListener>();
	#downloads = new Set<Promise<Blob | undefined>>();
	#state: PersonalSyncState;
	#wake = () => this.#schedule();
	readonly blobs = {
		add: (blob: Blob): Promise<LocalBlobRef> => this.#addBlob(blob),
		get: (ref: LocalBlobRef | AtprotoBlob, options?: { cachedOnly?: boolean }) => {
			const operation = this.#getBlob(ref, options?.cachedOnly ?? false);
			this.#downloads.add(operation);
			void operation.then(
				() => this.#downloads.delete(operation),
				() => this.#downloads.delete(operation)
			);
			return operation;
		},
		prefetch: async (refs: readonly (LocalBlobRef | AtprotoBlob)[]) => {
			for (const ref of refs) await this.blobs.get(ref);
		}
	};
	/** @internal Open through openPersonalData. */
	constructor(
		storage: PersonalStorage,
		options: Readonly<OpenPersonalDataOptions>,
		pendingCount: number
	) {
		this.#storage = storage;
		this.#identity = options;
		this.#spaceType = options.spaceType;
		this.#state = { status: 'local-only', pendingCount };
		if (typeof BroadcastChannel !== 'undefined') {
			this.#channel = new BroadcastChannel(storage.db.name);
			this.#channel.onmessage = () => {
				if (this.#closed) return;
				void this.#refreshCount()
					.then(() => {
						if (!this.#closed) this.#emit({ type: 'records-changed' });
					})
					.catch(() => {});
				this.#schedule();
			};
		}
		if (typeof window !== 'undefined') {
			window.addEventListener('online', this.#wake);
			window.addEventListener('focus', this.#wake);
		}
		if (typeof document !== 'undefined') document.addEventListener('visibilitychange', this.#wake);
		this.#interval = setInterval(this.#wake, 30_000);
		this.#interval.unref?.();
	}
	getSyncState(): PersonalSyncState {
		return structuredClone(this.#state);
	}
	subscribe(listener: PersonalDataListener) {
		this.#listeners.add(listener);
		return () => {
			this.#listeners.delete(listener);
		};
	}
	#emit(event: PersonalDataEvent) {
		for (const listener of this.#listeners) {
			try {
				listener(event);
			} catch {
				/* subscribers cannot break durable saves */
			}
		}
	}
	async #refreshCount() {
		const request = ++this.#countRequest;
		const pendingCount = await this.#storage.pendingCount();
		if (!this.#closed && request === this.#countRequest) {
			this.#state = { ...this.#state, pendingCount };
			this.#emit({ type: 'sync-changed' });
		}
	}
	async #changed(collection?: Nsid) {
		if (this.#closed) return;
		await this.#refreshCount();
		if (this.#closed) return;
		this.#emit({ type: 'records-changed', ...(collection ? { collection } : {}) });
		try {
			this.#channel?.postMessage(null);
		} catch {
			/* notifications cannot invalidate writes */
		}
	}
	#setState(state: Omit<PersonalSyncState, 'pendingCount'>) {
		this.#state = {
			pendingCount: this.#state.pendingCount,
			...(this.#state.lastSyncedAt ? { lastSyncedAt: this.#state.lastSyncedAt } : {}),
			...state
		};
		this.#emit({ type: 'sync-changed' });
	}
	#assertOpen() {
		if (this.#closed) throw new PersonalDataError('closed', 'Personal data is closed.');
	}
	/** @internal Storage lifecycle notification. */
	storageEvent(type: 'storage-blocked' | 'storage-closed') {
		if (type === 'storage-closed') void this.close();
		this.#emit({ type });
	}
	collection<S extends PersonalRecordSchema>(schema: S): PersonalCollection<S> {
		this.#assertOpen();
		const collection = schema.object.shape.$type.expected;
		if (!isNsid(collection))
			throw new TypeError('Expected an atcute record schema with a literal $type NSID.');
		return new PersonalCollection(this, schema, collection);
	}
	async connect(auth: PersonalAuth): Promise<void> {
		this.#assertOpen();
		if (auth.did !== this.did)
			throw new PersonalDataError('unsafe-space', 'This dataset cannot change owners.');
		const connection = createAtcutePersonalConnection({
			did: this.did,
			spaceType: this.#spaceType,
			client: auth.client
		});
		if (connection.did !== this.did || connection.space !== this.space)
			throw new PersonalDataError('unsafe-space', 'Unexpected connection identity.');
		const generation = ++this.#generation;
		await this.#stop();
		this.#assertOpen();
		if (generation !== this.#generation)
			throw new PersonalDataError('disconnected', 'A newer connection replaced this operation.');
		this.#connection = connection;
		this.#controller = new AbortController();
		// A session is not proof of a successful synchronization.
		this.#setState({ status: 'idle' });
		this.#schedule();
	}
	async disconnect(): Promise<void> {
		this.#assertOpen();
		const generation = ++this.#generation;
		await this.#stop();
		if (!this.#closed && generation === this.#generation) this.#setState({ status: 'local-only' });
	}
	async #stop() {
		clearTimeout(this.#scheduled);
		this.#scheduled = undefined;
		this.#resync = false;
		this.#controller?.abort();
		this.#connection = undefined;
		this.#controller = undefined;
		await this.#running?.catch(() => {});
		await Promise.allSettled([...this.#downloads]);
	}
	#schedule() {
		if (this.#closed || !this.#connection) return;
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
		const connection = this.#connection,
			signal = this.#controller?.signal;
		if (!connection || !signal)
			throw new PersonalDataError(
				'auth-required',
				'Connect an authenticated session to sync. Local data remains available.'
			);
		clearTimeout(this.#scheduled);
		this.#scheduled = undefined;
		const running = this.#synchronize(connection, signal);
		this.#running = running;
		try {
			await running;
		} finally {
			if (this.#running === running) this.#running = undefined;
			if (this.#resync) {
				this.#resync = false;
				this.#schedule();
			}
		}
	}
	async #synchronize(connection: PersonalConnection, connectionSignal: AbortSignal) {
		const pass = new AbortController(),
			abort = () => pass.abort();
		connectionSignal.addEventListener('abort', abort, { once: true });
		if (connectionSignal.aborted) pass.abort();
		const signal = pass.signal,
			owner = crypto.randomUUID();
		let acquired = false,
			leaseError: unknown,
			heartbeat: ReturnType<typeof setInterval> | undefined;
		const active = async () => {
			if (
				signal.aborted ||
				this.#closed ||
				this.#connection !== connection ||
				connection.did !== this.did ||
				connection.space !== this.space
			)
				throw new PersonalDataError('disconnected', 'The synchronization connection changed.');
			if (!(await this.#storage.lease(owner, false, acquired)))
				throw new PersonalDataError(
					'busy',
					'Another tab is syncing this space or its lease was lost.'
				);
			acquired = true;
		};
		try {
			await active();
			heartbeat = setInterval(() => {
				void active().catch((error) => {
					leaseError = error;
					pass.abort();
				});
			}, 5_000);
			heartbeat.unref?.();
			this.#setState({ status: 'syncing' });
			const state = await this.#storage.state();
			await connection.ensureSpace({ create: !state?.provisioned, signal });
			await active();
			await this.#storage.provisioned(owner);
			const pending = (await this.#storage.list()).filter((r) => r.dirty);
			const uploads = new Map<string, AtprotoBlob>();
			for (const row of pending) {
				await active();
				if (row.deleted) {
					await connection.deleteRecord({ collection: row.collection, rkey: row.id, signal });
					await active();
					await this.#storage.acknowledge(owner, row);
				} else {
					for (const ref of collectLocalBlobRefs(row.value)) {
						const asset = await this.#storage.asset(ref.key);
						if (!asset || asset.bytes.byteLength !== ref.size || asset.mimeType !== ref.mimeType)
							throw new PersonalDataError(
								'missing-blob',
								'Local blob bytes or metadata are missing.'
							);
						if (uploads.has(ref.key)) continue;
						await active();
						const uploaded = await connection.uploadBlob(
							new Blob([asset.bytes], { type: asset.mimeType }),
							signal
						);
						await verifyBlob(uploaded, new Uint8Array(asset.bytes));
						if (uploaded.mimeType !== ref.mimeType || uploaded.ref.$link !== ref.key)
							throw new PersonalDataError(
								'invalid-snapshot',
								'Blob upload changed its content or MIME type.'
							);
						await active();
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
					await this.#storage.acknowledge(owner, row, materialized);
				}
				await this.#changed(row.collection);
			}
			await active();
			const revision = await connection.getRevision(signal);
			await active();
			const baseline = await this.#storage.state();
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
				await this.#storage.applySnapshot(owner, snapshot);
				await this.#changed();
			}
			await active();
			await this.#refreshCount();
			this.#setState({ status: 'idle', lastSyncedAt: Date.now() });
		} catch (error) {
			if (!connectionSignal.aborted && !this.#closed && this.#connection === connection) {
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
					error: { code: failure.code, message: failure.message }
				});
				throw failure;
			}
		} finally {
			clearInterval(heartbeat);
			connectionSignal.removeEventListener('abort', abort);
			if (acquired) await this.#storage.lease(owner, true).catch(() => {});
		}
	}
	/** @internal Collection implementation. */
	async read(collection: Nsid, id?: string) {
		this.#assertOpen();
		const rows =
			id === undefined
				? await this.#storage.list(collection)
				: [await this.#storage.get(collection, id)];
		this.#assertOpen();
		return rows.filter((r): r is StoredPersonalRecord => !!r && !r.deleted);
	}
	/** @internal Collection implementation. */
	async write(
		schema: PersonalRecordSchema,
		collection: Nsid,
		id: string,
		value: Record<string, unknown> | null,
		options: PersonalWriteOptions
	) {
		this.#assertOpen();
		if (!isRecordKey(id) || !v.safeParse(schema.key, id).ok)
			throw new PersonalDataError('invalid-record', 'Record key does not match the lexicon.');
		if (value !== null) {
			value = normalizeRecord(value);
			validateLocal(schema, value);
		}
		const row = await this.#storage.write(collection, id, value, (previous) => {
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
		await this.#changed(collection);
		this.#schedule();
		this.#assertOpen();
		return row;
	}
	async #addBlob(blob: Blob): Promise<LocalBlobRef> {
		this.#assertOpen();
		if (!blob.type || blob.size > MAX_BLOB_BYTES)
			throw new PersonalDataError(
				'invalid-record',
				'Blobs need a MIME type and must not exceed 32 MiB.'
			);
		const key = cidString(await createCid(0x55, new Uint8Array(await blob.arrayBuffer())));
		this.#assertOpen();
		await this.#storage.putAsset(key, blob);
		this.#assertOpen();
		return createLocalBlobRef(key, blob.type, blob.size);
	}
	async #getBlob(ref: LocalBlobRef | AtprotoBlob, cachedOnly: boolean): Promise<Blob | undefined> {
		this.#assertOpen();
		const local = isLocalBlobRef(ref),
			key = local ? ref.key : ref.ref.$link;
		const cached = await this.#storage.asset(key);
		this.#assertOpen();
		if (cached) {
			if (cached.bytes.byteLength !== ref.size || cached.mimeType !== ref.mimeType)
				throw new PersonalDataError(
					'invalid-snapshot',
					'Cached blob metadata does not match its reference.'
				);
			return new Blob([cached.bytes], { type: cached.mimeType });
		}
		if (cachedOnly) return undefined;
		if (local) throw new PersonalDataError('missing-blob', 'Local blob bytes are missing.');
		const connection = this.#connection,
			signal = this.#controller?.signal;
		if (!connection || !signal)
			throw new PersonalDataError(
				'disconnected',
				'This blob is not cached. Connect to download it.'
			);
		if (connection.did !== this.did || connection.space !== this.space)
			throw new PersonalDataError('disconnected', 'The blob connection identity changed.');
		if (ref.size > MAX_BLOB_BYTES)
			throw new PersonalDataError('invalid-record', 'Blob exceeds the 32 MiB cache limit.');
		let bytes: Uint8Array<ArrayBuffer>;
		try {
			await connection.ensureSpace({ create: false, signal });
			if (signal.aborted || connection !== this.#connection)
				throw new PersonalDataError('disconnected', 'The blob connection changed.');
			const blob = await connection.getBlob(ref, signal);
			bytes = new Uint8Array(await blob.arrayBuffer());
		} catch (error) {
			this.#assertOpen();
			if (signal.aborted || connection !== this.#connection)
				throw new PersonalDataError('disconnected', 'The blob connection changed.');
			throw error instanceof PersonalDataError
				? error
				: new PersonalDataError('network', 'Blob download failed; local bytes were retained.');
		}
		await verifyBlob(ref, bytes);
		this.#assertOpen();
		if (signal.aborted || connection !== this.#connection)
			throw new PersonalDataError('disconnected', 'Connection changed while downloading a blob.');
		const typed = new Blob([bytes], { type: ref.mimeType });
		await this.#storage.putAsset(key, typed);
		this.#assertOpen();
		return typed;
	}
	close(): Promise<void> {
		if (this.#closed) return this.#closing ?? Promise.resolve();
		this.#closed = true;
		++this.#generation;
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
		this.#setState({ status: 'closed' });
		this.#listeners.clear();
		return (this.#closing = this.#stop().finally(() => this.#storage.close()));
	}
}
export class PersonalCollection<S extends PersonalRecordSchema> {
	/** @internal Create through data.collection. */
	constructor(
		readonly data: PersonalData,
		private readonly schema: S,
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
		const metadata = { id: row.id, revision: row.revision, pending: !!row.dirty };
		return isValidStored(this.schema, row)
			? { ...metadata, valid: true, value: row.value as CollectionValue<S> }
			: {
					...metadata,
					valid: false,
					value: row.value,
					error: 'Record does not match the supported lexicon.'
				};
	}
}
function replaceBlobs(value: unknown, replace: (ref: LocalBlobRef) => AtprotoBlob): unknown {
	if (isLocalBlobRef(value)) return replace(value);
	if (Array.isArray(value)) return value.map((v) => replaceBlobs(v, replace));
	if (value !== null && typeof value === 'object') {
		if ('$atprotoLocal' in value)
			throw new PersonalDataError('invalid-record', 'Only local blob placeholders are supported.');
		return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, replaceBlobs(v, replace)]));
	}
	return value;
}
function validateLocal(schema: PersonalRecordSchema, value: Record<string, unknown>) {
	try {
		const expanded = replaceBlobs(value, (ref) => ({
			$type: 'blob',
			ref: { $link: ref.key },
			mimeType: ref.mimeType,
			size: ref.size
		}));
		if (
			!v.safeParse(schema, expanded, { strict: true }).ok ||
			encode(expanded).length > MAX_RECORD_BYTES
		)
			throw new Error();
	} catch {
		throw new PersonalDataError(
			'invalid-record',
			'Record does not match its lexicon or exceeds the 1 MiB encoded size limit.'
		);
	}
}
function isValidStored(schema: PersonalRecordSchema, row: StoredPersonalRecord) {
	try {
		if (!row.dirty && collectLocalBlobRefs(row.value).length) return false;
		validateLocal(schema, row.value);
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
			bytes.length > MAX_BLOB_BYTES ||
			fromString(ref.ref.$link).codec !== 0x55 ||
			cidString(await createCid(0x55, bytes)) !== ref.ref.$link
		)
			throw new Error();
	} catch {
		throw new PersonalDataError('invalid-snapshot', 'Blob bytes do not match their reference.');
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
