import { readable, type Readable } from 'svelte/store';
import type {
	CollectionValue,
	PersonalCollection,
	PersonalData,
	PersonalEntry,
	PersonalRecordSchema,
	PersonalSyncState
} from 'local-atproto';
export { createPersonalDataSession } from './session.js';
export type { PersonalDataSession, PersonalSessionState } from './session.js';
export type AsyncState<T> = { loading: boolean; data: T; error?: unknown };

export function collectionStore<S extends PersonalRecordSchema>(
	collection: PersonalCollection<S>
): Readable<AsyncState<Array<PersonalEntry<CollectionValue<S>>>>> {
	return queryStore(collection.data, () => collection.list(), [], collection.nsid);
}
export function recordStore<S extends PersonalRecordSchema>(
	collection: PersonalCollection<S>,
	id: string
): Readable<AsyncState<PersonalEntry<CollectionValue<S>> | undefined>> {
	return queryStore(collection.data, () => collection.get(id), undefined, collection.nsid);
}
export function syncStore(data: PersonalData): Readable<PersonalSyncState> {
	return readable(data.getSyncState(), (set) => {
		set(data.getSyncState());
		return data.subscribe((event) => {
			if (event.type === 'sync-changed') set(data.getSyncState());
		});
	});
}
function queryStore<T>(
	data: PersonalData,
	load: () => Promise<T>,
	initial: T,
	collection: string
): Readable<AsyncState<T>> {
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
				event.type === 'records-changed' &&
				(!event.collection || event.collection === collection)
			)
				void refresh();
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
