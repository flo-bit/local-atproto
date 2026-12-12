import { isDid, isNsid } from '@atcute/lexicons/syntax';
import type { Nsid } from '@atcute/lexicons';
import { insert, type SharedRecord } from './shared.js';
import { SharedStorage, sharedChannel } from './storage.js';
import { spaceUri } from './space-uri.js';
import { SpacesError } from './types.js';

function synthetic(did: string) {
	if (!isDid(did) || !/^did:web:[a-z0-9-]+\.invalid$/.test(did))
		throw new TypeError('Shared fixtures require a synthetic did:web:name.invalid.');
	return did;
}

/** Test-only in-memory exchange. Cannot target an existing URI, a real viewer or a real authority. */
export function createSharedFixture({
	authority,
	spaceType
}: {
	authority: string;
	spaceType: Nsid;
}) {
	if (!isNsid(spaceType)) throw new TypeError('Expected a space type.');
	const uri = spaceUri(synthetic(authority), spaceType, crypto.randomUUID());
	const records = new Map<string, SharedRecord>();
	let collection: Nsid | undefined;
	return {
		uri,
		/** Simulate one successful sync for this test viewer. Open the handle normally first. */
		async sync(viewer: string) {
			const did = synthetic(viewer);
			const storage = await SharedStorage.open({ did, spaceType }, () => {});
			try {
				await storage.shared(uri, (row) => {
					if (!row || row.status === 'blocked')
						throw new SpacesError('closed', 'Open the fixture first.');
					collection ??= row.collection;
					if (row.collection !== collection) throw new TypeError('Fixture collection mismatch.');
					for (const entry of records.values()) insert(row, entry);
					for (const [key, entry] of Object.entries(row.entries)) {
						if (entry.author !== did || !entry.pending) continue;
						entry.pending = false;
						records.set(key, entry);
					}
					row.status = 'active';
					row.revision++;
					return row;
				});
				const channel = sharedChannel(storage.db.name, uri);
				channel.postMessage(null);
				channel.close();
			} finally {
				storage.close();
			}
		}
	};
}
