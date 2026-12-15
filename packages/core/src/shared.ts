import { collectBlobRefs } from './normalize.js';
import { recordCid } from './remote.js';
import { authorize, budget } from './shared-remote.js';
import type { RecordRow, SpaceRow, Storage } from './storage.js';
import { SpacesError, type ConflictCopy, type SpacesAuth, type RepoSnapshot } from './types.js';

/** Runs under the owner lease. Pull all writers atomically before trying the outbox. */
export async function syncJoined(
	storage: Storage,
	owner: string,
	row: SpaceRow,
	auth: SpacesAuth,
	signal: AbortSignal,
	resume: boolean,
	changed: (copies: ConflictCopy[]) => void
) {
	const { uri } = row;
	const remaining = budget();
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
	const exchange = () => authorize(row, auth, signal, guard, remaining);
	const install = async (
		repos: Map<SpacesAuth['did'], RepoSnapshot>,
		grant?: { writable: boolean | undefined }
	) => {
		active();
		const result = await storage.sharedSnapshot(owner, row, repos, resume, active, grant);
		row.joined = result.joined;
		changed(result.copies);
		if (result.paused)
			throw new SpacesError('permission-required', 'Confirm before resuming shared drafts.');
	};
	const access = await exchange();
	const known = Object.keys(row.joined!.writers) as SpacesAuth['did'][];
	const repos = await access.read(known);
	for (const did of row.joined!.authorityOnly
		? [row.authority]
		: [row.authority, auth.did, ...known])
		if (!repos.has(did)) throw new SpacesError('invalid-snapshot', 'Missing writer repository.');
	await guard();
	await install(repos, access);
	if (row.joined!.authorityOnly) return;
	for (const record of await storage.pending(uri)) {
		if (
			record.author !== storage.identity.did ||
			!row.joined!.collections.includes(record.collection) ||
			collectBlobRefs(record.value).length
		)
			throw new SpacesError('unsupported', 'Unsupported shared write.');
		const fresh = await exchange();
		if (fresh.writable === false)
			throw new SpacesError('permission-required', 'The member grant is read-only.');
		const before = await fresh.own(!row.joined!.writers[auth.did]);
		await install(new Map([[auth.did, before]]));
		const sent = record.deleted ? null : await recordCid(record.value);
		if (!(await storage.markJoined(owner, row, record, sent))) continue;
		sending = record;
		const after = await fresh.write(record, () => storage.refusedJoined(owner, row, record));
		sending = undefined;
		await install(new Map([[auth.did, after]]));
		const current = await storage.record(uri, auth.did, record.collection, record.rkey);
		if (current?.dirty && current.revision === record.revision)
			throw new SpacesError('invalid-snapshot', 'The server has not confirmed this write.');
		if (after.unconfirmed) break;
	}
}
