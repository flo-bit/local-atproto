import { expect, it, vi } from 'vitest';
import {
	COMMIT_MAC_PROFILE,
	createCommitMacHeaders,
	formatMacRequest,
	parseMacRequest,
	RepoCommit,
	type SpaceCommit
} from '@atproto/space';
import { lexToJson } from '@atproto/lex-json';
import { parseCid } from '@atproto/lex-data';
import { commitDigest, recordCid, readBoundedStream } from '../src/remote.js';
import { delta } from '../src/shared-delta.js';
import { ALICE, NOTE, uri } from './helpers.js';

it('verifies a multi-page transition with superseded values, deletion and a final create', async () => {
	const space = uri('book') as SpaceCommit['space'];
	const repo = ALICE;
	const baseRev = '3mwcj3b6uak2f',
		rev = '3mwcj3b6uak2h';
	const old = await recordCid({ text: 'old' }),
		mid = await recordCid({ text: 'mid' }),
		value = { $type: NOTE, text: 'new' },
		cid = await recordCid(value);
	const start = new RepoCommit().add(NOTE, 'previous', parseCid(old));
	const base = {
		revision: baseRev,
		digest: commitDigest(start.setHash.digest()),
		state: start.setHash.state()
	};
	const end = new RepoCommit().add(NOTE, 'next', parseCid(cid));
	const commit = end.toCommit({ space, repo, rev });
	const keyShare = 'did:key:zDnaTest';
	const mac = parseMacRequest(formatMacRequest(COMMIT_MAC_PROFILE, keyShare), COMMIT_MAC_PROFILE)!;
	const sharedSecret = new Uint8Array(32);
	const { headers } = createCommitMacHeaders(commit, { ...mac, sharedSecret });
	const proof = { repo, space, keyShare, sharedSecret, headers: new Headers(headers) } as const;
	const first = { collection: NOTE, rkey: 'previous', prev: old, cid: mid, rev: '3mwcj3b6uak2g' };
	const remove = { ...first, prev: mid, cid: null, rev };
	const add = { collection: NOTE, rkey: 'next', prev: null, cid, value, rev };
	const run = () =>
		delta(base, async (cursor) => ({
			proof,
			body: {
				commit: lexToJson(commit),
				...(cursor ? { ops: [remove, add] } : { ops: [first], cursor: 'page2' })
			}
		}));
	const result = await run();
	expect(result?.records).toMatchObject([{ record: value }]);
	expect(result?.changes).toEqual(
		new Map([
			[`${NOTE}/previous`, old],
			[`${NOTE}/next`, null]
		])
	);
	expect(result?.state).toEqual(end.setHash.state());
	remove.prev = old;
	expect(await run()).toBeUndefined();
	remove.prev = mid;
	first.prev = mid;
	expect(await run()).toBeUndefined();
	first.prev = old;
	add.value.text = 'changed';
	expect(await run()).toBeUndefined();
	add.value.text = 'new';
	proof.headers.delete('signature');
	await expect(run()).rejects.toMatchObject({ code: 'invalid-snapshot' });
});
it('cancels a streaming shared response at the byte limit', async () => {
	const cancel = vi.fn();
	const stream = new ReadableStream<Uint8Array>({
		pull(c) {
			c.enqueue(new Uint8Array(5000));
		},
		cancel
	});
	await expect(
		readBoundedStream(stream, 8192, new AbortController().signal, true)
	).rejects.toMatchObject({ code: 'resource-limit' });
	expect(cancel).toHaveBeenCalled();
});
