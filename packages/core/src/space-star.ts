import { decode, fromBytes, isBytes } from '@atcute/cbor';
import { createSync, toString as cidString } from '@atcute/cid';
import { isDid, isTid } from '@atcute/lexicons/syntax';
import { encode } from '@atproto/lex-cbor';
import { MAX_RECORD_SIZE, readRepoStar, readStar } from '@atproto/space';
import { PersonalDataError, type SpaceSnapshot } from './personal-types.js';

export const MAX_SPACE_RECORD_BYTES = MAX_RECORD_SIZE;
/** Bounded full snapshots for v1. No partially decoded snapshot is ever exposed. */
export const DEFAULT_MAX_REPO_BYTES = 64 * 1024 * 1024;
export interface SpaceCommit {
	ver: 1;
	repo: string;
	space: string;
	rev: string;
	data: Uint8Array;
}
function invalid(message: string): never {
	throw new PersonalDataError('invalid-snapshot', message);
}
export function parseSpaceCommit(
	value: unknown,
	expected: { did: string; space: string }
): SpaceCommit {
	if (!value || typeof value !== 'object') return invalid('Missing space commit.');
	const c = value as Record<string, unknown>;
	let data: Uint8Array;
	try {
		data =
			c.data instanceof Uint8Array
				? c.data
				: isBytes(c.data)
					? fromBytes(c.data)
					: invalid('Invalid commit digest.');
	} catch {
		return invalid('Invalid commit digest.');
	}
	if (
		c.ver !== 1 ||
		c.repo !== expected.did ||
		c.space !== expected.space ||
		!isDid(c.repo) ||
		!isTid(c.rev) ||
		data.length !== 32
	)
		return invalid('Commit version, identity, revision, or digest is invalid.');
	return { ver: 1, repo: c.repo, space: c.space as string, rev: c.rev, data };
}
export async function readBoundedStream(
	stream: ReadableStream<Uint8Array>,
	maxBytes: number,
	signal: AbortSignal
): Promise<Uint8Array<ArrayBuffer>> {
	const reader = stream.getReader();
	const abort = () => {
		void reader.cancel().catch(() => {});
	};
	signal.addEventListener('abort', abort, { once: true });
	try {
		const chunks: Uint8Array[] = [];
		let length = 0;
		while (true) {
			signal.throwIfAborted();
			const { done, value } = await reader.read();
			signal.throwIfAborted();
			if (done) break;
			length += value.length;
			if (length > maxBytes) invalid(`Response exceeds the ${maxBytes}-byte download limit.`);
			chunks.push(value);
		}
		const bytes = new Uint8Array(length);
		let offset = 0;
		for (const chunk of chunks) {
			bytes.set(chunk, offset);
			offset += chunk.length;
		}
		return bytes;
	} finally {
		signal.removeEventListener('abort', abort);
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

/** Owner OAuth authenticates the PDS response; this verifies completeness against its commit.
 * This is NOT credential/MAC verification for third-party syncers or shared-space readers.
 */
export async function decodeSpaceRepo(
	bytes: Uint8Array,
	expected: { did: string; space: string },
	maxBytes = DEFAULT_MAX_REPO_BYTES
): Promise<SpaceSnapshot> {
	try {
		if (bytes.length > maxBytes) return invalid('Repo exceeds the download limit.');
		// readRepoStar exposes only the commit, not unknown metadata fields. Inspect
		// the header separately to retain our tighter metadata cap, then dispose it.
		const header = await readStar([bytes]);
		try {
			if (encode(header.meta).length > 64 * 1024) return invalid('Oversized STAR metadata.');
		} finally {
			await header[Symbol.asyncDispose]();
		}
		const repo = await readRepoStar([bytes]);
		try {
			const commit = parseSpaceCommit(repo.commit, expected);
			const records: SpaceSnapshot['records'] = [];
			for await (const { collection, rkey, record, cid } of repo.records) {
				// The reference helper hashes the original bytes but accepts some
				// noncanonical CBOR. Its CID must also match the canonical encoding.
				const canonical = encode(record);
				if (cidString(createSync(0x71, canonical)) !== cid.toString())
					return invalid('Invalid or noncanonical record encoding.');
				// Bridge native reference-library CID/bytes values to durable atcute JSON.
				records.push({
					collection,
					rkey,
					record: JSON.parse(JSON.stringify(decode(canonical))) as Record<string, unknown>
				});
			}
			// The iterator checks the final LtHash only at EOF. Never expose its
			// individual records or return a snapshot until it has been fully drained.
			return { revision: commit.rev, records };
		} finally {
			await repo[Symbol.asyncDispose]();
		}
	} catch (error) {
		if (error instanceof PersonalDataError) throw error;
		return invalid('Malformed space repo archive.');
	}
}
