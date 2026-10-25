import { readable, type Readable } from 'svelte/store';
import type {
	AtprotoOutbox,
	OutboxEvent,
	PublicationAttempt,
	PublicationProgress,
	PublicationQuery,
	StagedWrite,
	Workspace,
	WorkspaceQuery
} from 'local-atproto';

export type AsyncState<T> =
	| { loading: true; data: T; error?: undefined }
	| { loading: false; data: T; error?: undefined }
	| { loading: false; data: T; error: unknown };

export function workspaceStore(
	outbox: AtprotoOutbox,
	workspaceId: string
): Readable<AsyncState<Workspace | undefined>> {
	return queryStore(
		outbox,
		() => outbox.getWorkspace(workspaceId),
		undefined,
		(event) =>
			(event.type === 'workspace-changed' || event.type === 'workspace-removed') &&
			event.workspaceId === workspaceId
	);
}

export function workspaceListStore(
	outbox: AtprotoOutbox,
	query: WorkspaceQuery = {}
): Readable<AsyncState<Workspace[]>> {
	return queryStore(
		outbox,
		() => outbox.listWorkspaces(query),
		[],
		(event) => event.type === 'workspace-changed' || event.type === 'workspace-removed'
	);
}

export function writesStore(
	outbox: AtprotoOutbox,
	workspaceId: string
): Readable<AsyncState<StagedWrite[]>> {
	return queryStore(
		outbox,
		() => outbox.listWrites(workspaceId),
		[],
		(event) =>
			(event.type === 'writes-changed' || event.type === 'workspace-removed') &&
			event.workspaceId === workspaceId
	);
}

export function publicationStore(
	outbox: AtprotoOutbox,
	attemptId: string
): Readable<AsyncState<PublicationAttempt | undefined>> {
	return queryStore(
		outbox,
		() => outbox.getPublication(attemptId),
		undefined,
		(event) => event.type === 'publication-changed' && event.attemptId === attemptId
	);
}

export function publicationListStore(
	outbox: AtprotoOutbox,
	query: PublicationQuery = {}
): Readable<AsyncState<PublicationAttempt[]>> {
	return queryStore(
		outbox,
		() => outbox.listPublications(query),
		[],
		(event) => event.type === 'publication-changed'
	);
}

export function publicationProgressStore(
	outbox: AtprotoOutbox,
	attemptId: string
): Readable<PublicationProgress | undefined> {
	return readable<PublicationProgress | undefined>(undefined, (set) => {
		let active = true;
		let request = 0;
		const refresh = async () => {
			const current = ++request;
			try {
				const progress = await outbox.getPublicationProgress(attemptId);
				if (active && current === request) set(progress);
			} catch {
				/* Attempt may have been removed. */
			}
		};
		const unsubscribe = outbox.subscribe((event) => {
			if (event.type === 'publication-progress' && event.progress.attemptId === attemptId) {
				request++;
				set(event.progress);
			}
			if (event.type === 'publication-changed' && event.attemptId === attemptId) void refresh();
		});
		void refresh();
		return () => {
			active = false;
			unsubscribe();
		};
	});
}

function queryStore<T>(
	outbox: AtprotoOutbox,
	load: () => Promise<T>,
	initial: T,
	shouldReload: (event: OutboxEvent) => boolean
): Readable<AsyncState<T>> {
	let latest = initial;
	return readable<AsyncState<T>>({ loading: true, data: initial }, (set) => {
		let active = true;
		let request = 0;
		const refresh = async () => {
			const current = ++request;
			try {
				const data = await load();
				if (active && current === request) {
					latest = data;
					set({ loading: false, data });
				}
			} catch (error) {
				if (active && current === request) set({ loading: false, data: latest, error });
			}
		};
		void refresh();
		const unsubscribe = outbox.subscribe((event) => {
			if (shouldReload(event)) void refresh();
		});
		return () => {
			active = false;
			unsubscribe();
		};
	});
}
