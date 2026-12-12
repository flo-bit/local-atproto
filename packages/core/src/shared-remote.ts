import { createGroups } from '@atmo-dev/groups';
import {
	AUTHORIZE_SPACE_SYNC,
	GET_RECORD,
	LIST_WRITERS,
	createSpaceRepo,
	isGroupsError,
	isRefusal
} from '@atmo-dev/groups/space';
import { isDid, isRecordKey } from '@atcute/lexicons/syntax';
import { SpacesError, type SpaceRef } from './types.js';
import {
	MAX_RECORD_BYTES,
	MAX_RECORDS,
	MAX_WRITERS,
	type SharedRecord,
	type SharedSyncOptions
} from './shared.js';

// Groups 0.6 lists 100 values per page. Allow six JSON bytes per CBOR byte
// (e.g. escaped controls), plus collection, key, CID and envelope per row.
const MAX_ANSWER_BYTES = MAX_RECORDS * (6 * MAX_RECORD_BYTES + 1024);

// Only the authority answering a fresh exchange can confirm loss of access. An error
// from a writer (including one's own server on a create) cannot erase the cache.
function failure(error: unknown, authorityRead?: typeof GET_RECORD | typeof LIST_WRITERS): never {
	if (error instanceof SpacesError) throw error;
	if (isGroupsError(error, 'too-large'))
		throw new SpacesError('invalid-snapshot', 'Shared response exceeds the reader limit.');
	if (isGroupsError(error, 'reauthorize'))
		throw new SpacesError('auth-required', 'Sign in again to sync.');
	if (isGroupsError(error) && error.source === 'host' && error.nsid === AUTHORIZE_SPACE_SYNC) {
		if (
			isRefusal(error) &&
			(error.error === 'SpaceDeleted' || error.error === 'AccountNotAuthorized')
		)
			throw new SpacesError('access-lost', 'The authority confirmed loss of access.');
		if (error.kind === 'refused' || [401, 403, 404].includes(error.status ?? 0))
			throw new SpacesError('access-unconfirmed', 'The authority did not confirm access.');
	}
	if (authorityRead && isGroupsError(error) && error.nsid === authorityRead) {
		// Groups' policy URI, CID and MAC verification errors have no HTTP status.
		const invalidPolicy =
			authorityRead === GET_RECORD &&
			error.source === 'host' &&
			error.kind === 'unavailable' &&
			error.error === 'InvalidResponse' &&
			error.status === undefined;
		if (invalidPolicy || error.kind === 'refused' || [401, 403, 404].includes(error.status ?? 0))
			throw new SpacesError('access-unconfirmed', 'The authority read could not be verified.');
	}
	if (isRefusal(error))
		throw new SpacesError('permission-required', 'The server refused the operation.');
	throw new SpacesError('network', 'Shared sync failed. Try again later.');
}

/** A new reader per authorization: never carry its credential across passes or queued sends. */
export async function authorize(
	{ uri: space, authority }: SpaceRef,
	{ session, fetch: send = fetch }: SharedSyncOptions,
	guard: (reading?: boolean) => Promise<void>
) {
	const account = {
		did: session.did,
		async handle(path: string, init: RequestInit) {
			await guard();
			return session.handle(path, {
				...init,
				redirect: 'error',
				cache: 'no-store',
				credentials: 'omit'
			});
		}
	};
	const reader = createGroups({
		maxAnswerBytes: MAX_ANSWER_BYTES,
		cacheTtlMs: 0,
		dohUrl: null,
		fetch: async (url, init) => {
			await guard(true);
			return send(url, { ...init, redirect: 'error', cache: 'no-store', credentials: 'omit' });
		}
	})
		.person(account)
		.reader();
	const record = await reader
		.get({ space, repo: authority, collection: 'com.atproto.space.policy', rkey: 'self' })
		.catch((error) => failure(error, GET_RECORD));
	const policy = record?.value.policy as Record<string, unknown> | undefined;
	if (
		record?.value.$type !== 'com.atproto.space.policy' ||
		policy?.$type !== 'com.atproto.memberspace.policy' ||
		(policy.publicRead !== undefined && policy.publicRead !== false) ||
		(policy.publicWrite !== undefined && policy.publicWrite !== false)
	)
		throw new SpacesError(
			'access-unconfirmed',
			'A verified, private member-list policy is required.'
		);
	return {
		async create(entry: SharedRecord) {
			if (entry.author !== account.did) throw new SpacesError('unsafe-space', 'Wrong author.');
			try {
				await createSpaceRepo(account).create(space, entry.collection, entry.value, entry.rkey);
			} catch (error) {
				// A reply may have been lost. Only the verified read-back below acknowledges it.
				if (!isRefusal(error, 'already-exists')) failure(error);
			}
		},
		async read(collection: SharedRecord['collection'], receive: (entry: SharedRecord) => void) {
			const writers = await reader.writers(space).catch((error) => failure(error, LIST_WRITERS));
			if (writers.length > MAX_WRITERS)
				throw new SpacesError('invalid-snapshot', 'Too many shared writers.');
			for (const { did: author, empty } of writers) {
				if (empty) continue;
				if (!isDid(author)) throw new SpacesError('invalid-snapshot', 'Invalid writer.');
				const query = { space, repo: author, collection };
				const page = await reader.list({ ...query, max: MAX_RECORDS }).catch(failure);
				if (page.cutOff) throw new SpacesError('invalid-snapshot', 'Too many shared records.');
				for (const { cid, rkey } of page.records) {
					// A list has no MAC. Never project its values, or acknowledge based on it.
					if (!isRecordKey(rkey)) throw new SpacesError('invalid-snapshot', 'Invalid record key.');
					const verified = await reader.get({ ...query, rkey }).catch(failure);
					if (!verified || verified.cid !== cid)
						throw new SpacesError('invalid-snapshot', 'Record changed during sync.');
					receive({ author, collection, rkey, cid, value: verified.value, pending: false });
				}
			}
		}
	};
}
