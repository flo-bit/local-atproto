import { isCid, isNsid, isRecordKey, isTid } from '@atcute/lexicons/syntax';
import { parseCid } from '@atproto/lex-data';
import { jsonToLex } from '@atproto/lex-json';
import {
	RepoCommit,
	verifyCommit,
	type SpaceCommit,
	type VerifyCommitParams,
	type RecordPathParts
} from '@atproto/space';
import { recordCid, commitDigest } from './remote.js';
import { SpacesError, type RepoSnapshot } from './types.js';

export interface Checkpoint {
	revision: string;
	digest: string;
	state?: Uint8Array;
}
export interface OpsPage {
	body: Record<string, unknown>;
	proof: VerifyCommitParams;
}

/** A MAC covers each page's commit, not the ops themselves. Do not return any
 * changes until the entire transition matches the authenticated set hash. */
export async function delta(
	base: Checkpoint,
	page: (cursor?: string) => Promise<OpsPage>
): Promise<RepoSnapshot | undefined> {
	const state = RepoCommit.fromState(base.state);
	if (commitDigest(state.setHash.digest()) !== base.digest) return;
	const changes = new Map<string, string | null>();
	const latest = new Map<string, { cid: string | null; value: unknown }>();
	let cursor: string | undefined,
		rev = base.revision,
		head: SpaceCommit | undefined,
		digest = '';
	const seen = new Set<string>();
	for (let i = 0; i < 100; i++) {
		const { body, proof } = await page(cursor);
		const commit = jsonToLex(body.commit as never) as unknown as SpaceCommit;
		if (!commit || !isTid(commit.rev) || commit.rev < base.revision) return;
		try {
			verifyCommit(commit, proof);
		} catch {
			throw new SpacesError('invalid-snapshot', 'Invalid incremental commit MAC.');
		}
		const hash = commitDigest(commit.data);
		if (head && (head.rev !== commit.rev || digest !== hash)) return;
		head = commit;
		digest = hash;
		if (!Array.isArray(body.ops) || body.ops.length > 100) return;
		for (const op of body.ops) {
			if (
				!op ||
				!isNsid(op.collection) ||
				!isRecordKey(op.rkey) ||
				!isTid(op.rev) ||
				op.rev <= base.revision ||
				op.rev < rev ||
				op.rev > head.rev
			)
				return;
			const { cid, prev, collection, rkey } = op;
			if (
				(cid !== null && !isCid(cid)) ||
				(prev !== null && !isCid(prev)) ||
				(prev === null && cid === null)
			)
				return;
			const path = `${collection}/${rkey}`;
			if (!changes.has(path)) changes.set(path, prev);
			else if (latest.get(path)!.cid !== prev) return;
			rev = op.rev;
			state.applyOp({
				collection,
				rkey,
				prev: prev === null ? null : parseCid(prev),
				cid: cid === null ? null : parseCid(cid)
			});
			latest.set(path, { cid, value: op.value });
		}
		if (body.cursor === undefined) {
			if (rev !== head.rev || !state.matches(head)) return;
			const records: RepoSnapshot['records'] = [];
			for (const [path, { cid, value }] of latest) {
				// Superseded ops often have no value. Only final values enter the projection.
				if (cid === null) continue;
				if (
					!value ||
					typeof value !== 'object' ||
					Array.isArray(value) ||
					(await recordCid(value as Record<string, unknown>)) !== cid
				)
					return;
				const [collection, rkey] = path.split('/') as [RecordPathParts['collection'], string];
				records.push({ collection, rkey, cid, record: value as Record<string, unknown> });
			}
			return { digest, revision: head.rev, state: state.setHash.state(), records, changes };
		}
		if (
			!body.ops.length ||
			typeof body.cursor !== 'string' ||
			!body.cursor ||
			seen.has(body.cursor)
		)
			return;
		cursor = body.cursor;
		seen.add(cursor);
	}
	// An unusually long log is cheaper to replace than to continue paging.
	return;
}
