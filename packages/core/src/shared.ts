import { collectBlobRefs } from './normalize.js';
import { recordCid } from './remote.js';
import { authorize } from './shared-remote.js';
import type { RecordRow, SpaceRow, Storage } from './storage.js';
import { SpacesError, type ConflictCopy, type SpacesAuth } from './types.js';

/** Runs under the same lease as owner sync. Install reads before attempting any writes. */
export async function syncJoined(
	storage: Storage,
	owner: string,
	row: SpaceRow,
	auth: SpacesAuth,
	signal: AbortSignal,
	resume: boolean,
	changed: (copies: ConflictCopy[]) => void
) {
	const { uri, joined } = row;
	const active = () => {
		if (signal.aborted || auth.did !== storage.identity.did)
			throw new SpacesError('disconnected', 'The connection changed.');
	};
	let sending: RecordRow | undefined;
	const guard = async () => {
		active();
		await storage.guardJoined(owner, row, sending);
		active();
	};
	const exchange = () => authorize(row, auth, signal, guard);
	const access = await exchange();
	const known = Object.keys(joined!.writers) as SpacesAuth['did'][];
	const repos = await access.read(known);
	for (const did of [row.authority, auth.did, ...known]) {
		if (!repos.has(did)) throw new SpacesError('invalid-snapshot', 'Missing writer repository.');
	}
	await guard();
	const { copies, paused } = await storage.sharedSnapshot(
		owner,
		row,
		repos,
		resume,
		active,
		access.writable
	);
	changed(copies);
	if (paused)
		throw new SpacesError('permission-required', 'Confirm before resuming shared drafts.');
	const pending = await storage.pending(uri);
	for (const record of pending) {
		if (
			record.author !== storage.identity.did ||
			!joined!.collections.includes(record.collection) ||
			collectBlobRefs(record.value).length
		)
			throw new SpacesError('unsupported', 'Unsupported shared write.');
		// Fresh authority proof and current own base, not an earlier writer-list hint.
		const fresh = await exchange();
		if (!fresh.writable)
			throw new SpacesError('permission-required', 'A published write grant is required.');
		const before = await fresh.own(!repos.get(auth.did)?.revision);
		const update = await storage.sharedSnapshot(
			owner,
			row,
			new Map([
				[row.authority, fresh.owner],
				[auth.did, before]
			]),
			false,
			active
		);
		changed(update.copies);
		const sent = record.deleted ? null : await recordCid(record.value);
		if (!(await storage.markJoined(owner, row, record, sent))) continue;
		sending = record;
		const after = await fresh.write(record);
		sending = undefined;
		active();
		const result = await storage.sharedSnapshot(
			owner,
			row,
			new Map([[auth.did, after]]),
			false,
			active
		);
		changed(result.copies);
		repos.set(auth.did, after);
		const current = await storage.record(uri, auth.did, record.collection, record.rkey);
		if (current?.dirty && current.revision === record.revision)
			throw new SpacesError('invalid-snapshot', 'The server has not confirmed this write.');
	}
}
