import type { Did, Nsid } from '@atcute/lexicons';
import * as v from '@atcute/lexicons/validations';
import * as TID from '@atcute/tid';
import { collectBlobRefs, equalRecords, normalizeRecord } from './normalize.js';
import { encode } from '@atcute/cbor';
import { sharedChannel, type SharedStorage } from './storage.js';
import { SpacesError, type SpaceRef } from './types.js';

export interface SharedSyncOptions {
	/** The active account's session. Its handler must send only to that account's server. */
	session: { did: string; handle(path: string, init: RequestInit): Promise<Response> };
	/** Anonymous transport for Groups identity resolution and credential-authenticated reads. */
	fetch?: (url: string | URL, init?: RequestInit) => Promise<Response>;
	/** Explicit consent to retry drafts quarantined after an ambiguous denial. */
	resumePending?: boolean;
}
export interface SharedRecord<T = Record<string, unknown>> {
	author: Did;
	collection: Nsid;
	rkey: string;
	cid?: string;
	pending: boolean;
	value: T;
}
export interface SharedRow {
	generation: string;
	revision: number;
	collection: Nsid;
	status: 'new' | 'active' | 'blocked';
	entries: Record<string, SharedRecord>;
}
// Lexicons 3 adds string formats to the error union and has a distinct private InferInput
// symbol. Use the common record shape and Standard Schema input, not that error union.
interface LexiconValidator {
	readonly kind: 'schema';
	readonly '~run': (input: unknown, flags: number) => { ok: boolean } | undefined;
}
export interface SharedRecordSchema extends LexiconValidator {
	readonly type: 'record';
	readonly object: { readonly shape: { readonly $type: { readonly expected: Nsid } } };
	readonly key: LexiconValidator;
	readonly '~standard': {
		readonly vendor: string;
		readonly types?: { readonly input: Record<string, unknown> };
	};
}
type SharedValue<S extends SharedRecordSchema> = NonNullable<S['~standard']['types']>['input'];
export interface SharedSpace<S extends SharedRecordSchema> extends SpaceRef {
	view(): Promise<{ status: SharedRow['status']; entries: SharedRecord<SharedValue<S>>[] }>;
	append(value: Omit<SharedValue<S>, '$type'>): Promise<string>;
	sync(options: SharedSyncOptions): Promise<void>;
	/** Invalidation only. Clear any displayed results and read view() again. */
	subscribe(listener: () => void): () => void;
	/** Purge this generation, including drafts, for this viewer on this device. */
	forget(): Promise<void>;
	close(): void;
}

export const MAX_WRITERS = 8;
export const MAX_RECORDS = 100;
export const MAX_RECORD_BYTES = 16_384;
const id = (entry: SharedRecord) => JSON.stringify([entry.author, entry.collection, entry.rkey]);
const stale = () => new SpacesError('closed', 'This shared session is no longer current.');
const blocked = () =>
	new SpacesError('access-unconfirmed', 'Shared access must be confirmed first.');
export function verifiedWriters(row?: SharedRow): Did[] {
	if (row?.status !== 'active') return [];
	return [
		...new Set(
			Object.values(row.entries)
				.filter((e) => !e.pending)
				.map((e) => e.author)
		)
	].sort();
}
export function insert(row: SharedRow, entry: SharedRecord) {
	const existing = row.entries[id(entry)];
	if (existing && !equalRecords(existing.value, entry.value))
		throw new SpacesError(
			'conflict',
			'An append-only record changed. The local copy was retained.'
		);
	row.entries[id(entry)] = entry;
	const records = Object.values(row.entries);
	if (
		records.filter((e) => e.author === entry.author).length > MAX_RECORDS ||
		new Set(records.map((e) => e.author)).size > MAX_WRITERS
	)
		throw new SpacesError('invalid-snapshot', 'Shared cache limit exceeded.');
}

/** @internal One bounded, append-only collection per viewer and full Space URI, outside owner sync. */
export async function joinShared<S extends SharedRecordSchema>(
	storage: SharedStorage,
	ref: SpaceRef,
	schema: S,
	collection: Nsid,
	connectionVersion: () => number = () => 0,
	onClose?: (close: () => void) => () => void
): Promise<SharedSpace<S>> {
	const { uri } = ref;
	const { did } = storage.identity;
	const row = await storage.shared(
		uri,
		(current) =>
			current ?? {
				generation: crypto.randomUUID(),
				revision: 0,
				status: 'new',
				collection,
				entries: {}
			}
	);
	if (!row || row.collection !== collection)
		throw new SpacesError('unsafe-space', 'A different collection is already joined.');
	const { generation } = row;
	let closed = false;
	let invalidations = 0;
	const listeners = new Set<() => void>();
	const invalidate = () => {
		invalidations++;
		for (const listener of listeners) {
			try {
				listener();
			} catch {
				/* a subscriber cannot prevent invalidation */
			}
		}
	};
	const channel = sharedChannel(storage.db.name, uri);
	channel.onmessage = invalidate;
	function close() {
		if (closed) return;
		closed = true;
		channel.close();
		off();
		invalidate();
		listeners.clear();
	}
	// A standalone handle owns its connection; root handles share their dataset's.
	const off = onClose ? onClose(close) : () => storage.close();
	function check(current?: SharedRow) {
		if (closed || current?.generation !== generation) throw stale();
		return current;
	}
	async function read() {
		if (closed) throw stale();
		// A notice may have invalidated a readonly transaction's result before delivery.
		for (;;) {
			const before = invalidations;
			const current = check(await storage.shared(uri));
			if (before === invalidations) return current;
		}
	}
	async function change(mutate: (current: SharedRow) => SharedRow | undefined) {
		if (closed) throw stale();
		await storage.shared(uri, (current) => mutate(check(current)));
		// close() may have raced the transaction's completion, but its peers still need notice.
		const sender = closed ? sharedChannel(storage.db.name, uri) : channel;
		sender.postMessage(null);
		if (closed) sender.close();
		else invalidate();
	}
	// Both majors implement the same strict boolean validator. Do not use the
	// non-strict Standard Schema validator or depend on the shape of an issue.
	const matches = (validator: LexiconValidator, value: unknown) =>
		v.is(validator as v.BaseSchema, value, { strict: true });
	function valid(entry: SharedRecord) {
		try {
			return (
				entry.collection === collection &&
				matches(schema.key, entry.rkey) &&
				matches(schema, entry.value) &&
				encode(entry.value).length <= MAX_RECORD_BYTES &&
				!collectBlobRefs(entry.value).length
			);
		} catch {
			return false;
		}
	}
	return {
		...ref,
		close,
		subscribe(listener) {
			if (closed) throw stale();
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
		forget: () => change(() => undefined),
		async view() {
			const { status, entries } = await read();
			const sorted =
				status === 'active'
					? Object.values(entries)
							.filter(valid)
							.sort((a, b) =>
								a.rkey === b.rkey ? (a.author < b.author ? -1 : 1) : a.rkey < b.rkey ? -1 : 1
							)
					: [];
			return { status, entries: sorted as SharedRecord<SharedValue<S>>[] };
		},
		async append(input) {
			const entry = {
				author: did,
				collection,
				rkey: TID.now(),
				pending: true,
				value: normalizeRecord({ ...input, $type: collection })
			};
			if (!valid(entry))
				throw new SpacesError('invalid-record', 'Invalid or unsupported shared record.');
			await change((current) => {
				if (current.status !== 'active') throw blocked();
				if (current.entries[id(entry)]) throw new SpacesError('exists', 'Record already exists.');
				insert(current, entry);
				return current;
			});
			return entry.rkey;
		},
		async sync(input) {
			const options = { ...input };
			const version = connectionVersion();
			const active = () => {
				if (closed || connectionVersion() !== version) throw stale();
				if (options.session.did !== did) throw new SpacesError('unsafe-space', 'Wrong account.');
			};
			active();
			const start = await read();
			const currentPass = (current: SharedRow) => {
				active();
				if (current.revision !== start.revision)
					throw new SpacesError('busy', 'Another shared sync finished first.');
			};
			// Check each outbound read after a notice, but don't clone the entire database
			// row for every record on an unchanged page. Session sends always hit IDB.
			let checked = invalidations;
			const guard = async (reading = false) => {
				active();
				if (reading && checked === invalidations) return;
				currentPass(await read());
				checked = invalidations;
			};
			const { authorize } = await import('./shared-remote.js');
			const onRemoteFailure = async (error: unknown): Promise<never> => {
				// Groups wraps thrown transport guards as network failures. Recheck local
				// liveness even without a BroadcastChannel notice (e.g. a delayed reply).
				if (error instanceof SpacesError && error.code === 'network') await guard();
				if (
					error instanceof SpacesError &&
					(error.code === 'access-lost' || error.code === 'access-unconfirmed')
				) {
					await change((current) => {
						if (error.code === 'access-lost') return undefined;
						current.status = 'blocked';
						current.revision++;
						return current;
					});
				}
				throw error;
			};
			const pending = Object.values(start.entries).filter((e) => e.pending);
			const exchange = () => authorize(ref, options, guard).catch(onRemoteFailure);
			let access = await exchange();
			if (start.status === 'blocked' && pending.length && !options.resumePending) {
				// Local confirmation is not a new denial. Another tab may already have resumed.
				await guard();
				throw blocked();
			}
			for (const [index, entry] of pending.entries()) {
				if (index) access = await exchange();
				await guard();
				if (!valid(entry) || entry.author !== did)
					throw new SpacesError('invalid-record', 'Invalid pending record.');
				await access.create(entry).catch(onRemoteFailure);
			}
			await guard();
			const fetched: SharedRecord[] = [];
			await access
				.read(collection, (entry) => {
					if (valid(entry)) fetched.push(entry);
				})
				.catch(onRemoteFailure);
			// Merge into the latest row, preserving concurrent appends and omitted writers.
			await change((current) => {
				currentPass(current);
				for (const entry of fetched) insert(current, entry);
				current.status = 'active';
				current.revision++;
				return current;
			});
		}
	};
}
