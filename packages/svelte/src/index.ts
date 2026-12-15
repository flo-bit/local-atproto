import { readable, type Readable } from 'svelte/store';
import type { Did } from '@atcute/lexicons';
import type {
	CollectionValue,
	ConflictCopy,
	Entry,
	RecordSchema,
	SpaceCollection,
	SpaceInfo,
	Spaces,
	SyncState
} from '@atmo-dev/local-atproto';
export { createSpacesSession } from './session.js';
export type { SpacesSession, SpacesSessionState } from './session.js';
export type AsyncState<T> = { loading: boolean; data: T; error?: unknown };

/** Records of a collection: across every space of the dataset, or in one. */
export function collectionStore<S extends RecordSchema>(
	collection: SpaceCollection<S>,
	options: { space?: string } = {}
): Readable<AsyncState<Array<Entry<CollectionValue<S>>>>> {
	return queryStore(collection.data, () => collection.list(options), [], options.space);
}
/** One record. */
export function recordStore<S extends RecordSchema>(
	collection: SpaceCollection<S>,
	space: string,
	rkey: string,
	options: { author?: Did } = {}
): Readable<AsyncState<Entry<CollectionValue<S>> | undefined>> {
	return queryStore(collection.data, () => collection.get(space, rkey, options), undefined, space);
}
/** Every space of the dataset with its pending and error state. */
export function spacesStore(data: Spaces): Readable<AsyncState<SpaceInfo[]>> {
	return queryStore(data, () => data.spaces(), []);
}
/** Conflict copies waiting to be resolved: all of them, or one space's. */
export function conflictsStore(
	data: Spaces,
	options: { space?: string } = {}
): Readable<AsyncState<ConflictCopy[]>> {
	return queryStore(data, () => data.conflicts.list(options), [], options.space);
}
export function syncStore(data: Spaces): Readable<SyncState> {
	return readable(data.getSyncState(), (set) => {
		set(data.getSyncState());
		return data.subscribe((event) => {
			if (event.type === 'sync-changed') set(data.getSyncState());
		});
	});
}
function queryStore<T>(
	data: Spaces,
	load: () => Promise<T>,
	initial: T,
	space?: string
): Readable<AsyncState<T>> {
	// A key names a space the account owns; events name spaces by URI.
	const uri =
		space === undefined ? undefined : space.startsWith('at:') ? space : data.spaceUri(space);
	return readable<AsyncState<T>>({ loading: true, data: initial }, (set) => {
		set({ loading: true, data: initial });
		let active = true,
			request = 0,
			latest = initial;
		const closed = () => data.getSyncState().status === 'closed';
		const refresh = async () => {
			const current = ++request;
			try {
				const value = await load();
				if (active && current === request && !closed()) {
					latest = value;
					set({ loading: false, data: value });
				}
			} catch (error) {
				if (active && current === request)
					set({ loading: false, data: closed() ? initial : latest, error });
			}
		};
		const unsubscribe = data.subscribe((event) => {
			if (closed()) {
				++request;
				latest = initial;
				set({ loading: false, data: initial });
			} else if (
				event.type === 'changed' &&
				(uri === undefined || !event.spaces.length || event.spaces.some((ref) => ref.uri === uri))
			) {
				// An unscoped invalidation can be a shared revocation or erasure. Never
				// keep rendering the old result while reloading or if that read fails.
				if (!event.spaces.length) {
					latest = initial;
					set({ loading: true, data: initial });
				}
				void refresh();
			}
		});
		if (closed()) set({ loading: false, data: initial });
		else void refresh();
		return () => {
			active = false;
			++request;
			unsubscribe();
		};
	});
}
