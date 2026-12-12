import type { Nsid } from '@atcute/lexicons';
import { isDid, isNsid } from '@atcute/lexicons/syntax';
import { parseSpaceUri } from './space-uri.js';
import { joinShared, type SharedSpace, type SharedRecordSchema } from './shared.js';
import { SharedStorage, purgeExisting } from './storage.js';
import { SpacesError } from './types.js';

export { SpacesError };
export type { SharedRecord, SharedRecordSchema, SharedSpace, SharedSyncOptions } from './shared.js';
export type { SpacesErrorCode } from './types.js';

export interface SharedTarget {
	/** The viewer, not necessarily the authority. */
	did: string;
	spaceType: Nsid;
	/** A full Space URI, never a bare key. */
	uri: string;
}

function target({ did, spaceType, uri }: SharedTarget) {
	const parsed = parseSpaceUri(uri);
	if (!isDid(did) || !parsed || parsed.spaceType !== spaceType)
		throw new SpacesError('invalid-record', 'Expected a viewer DID and a Space URI of this type.');
	return {
		identity: { did, spaceType },
		ref: { uri, authority: parsed.authority, key: parsed.key }
	};
}

/** Open just one shared handle. No owner sync, network access or membership request. */
export async function openSharedSpace<S extends SharedRecordSchema>(
	options: SharedTarget & { experimental: true; schema: S }
): Promise<SharedSpace<S>> {
	const { identity, ref } = target(options);
	const { schema } = options;
	const collection = schema.object.shape.$type.expected;
	if (
		options.experimental !== true ||
		!isNsid(collection) ||
		schema.type !== 'record' ||
		schema['~standard'].vendor !== '@atcute/lexicons'
	)
		throw new SpacesError('invalid-record', 'Expected a record schema and experimental opt-in.');
	let closed = false;
	let shared: SharedSpace<S> | undefined;
	const storage = await SharedStorage.open(identity, (event) => {
		if (event === 'storage-closed') {
			closed = true;
			shared?.close();
		}
	});
	try {
		shared = await joinShared(storage, ref, schema, collection);
		if (closed) {
			shared.close();
			throw new SpacesError('closed', 'The dataset was closed while opening.');
		}
		return shared;
	} catch (error) {
		storage.close();
		throw error;
	}
}

/** Erase only the specified viewer's local copy and drafts, if present. No network or join. */
export async function forgetSharedSpace(options: SharedTarget): Promise<void> {
	const { identity, ref } = target(options);
	await purgeExisting(identity, ref.uri);
}
