import { decode, encode, fromBytes, isBytes } from '@atcute/cbor';
import { createSync, toString as cidString } from '@atcute/cid';
import { isDid, isNsid, isRecordKey, isTid } from '@atcute/lexicons/syntax';
import { blake3 } from '@noble/hashes/blake3.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { PersonalDataError, type SpaceSnapshot } from './personal-types.js';

export const MAX_SPACE_RECORD_BYTES = 1024 * 1024;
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
export function decodeSpaceRepo(
	bytes: Uint8Array,
	expected: { did: string; space: string },
	maxBytes = DEFAULT_MAX_REPO_BYTES
): SpaceSnapshot {
	try {
		if (
			bytes.length > maxBytes ||
			bytes.length < 5 ||
			!equal(bytes.subarray(0, 4), new Uint8Array([0x2a, 0x6c, 1, 0]))
		)
			return invalid('Invalid STAR archive magic or size.');
		let offset = 4;
		const frame = (limit: number): Uint8Array => {
			let length = 0;
			let end = false;
			for (let i = 0; i < 6; i++) {
				const byte = bytes[offset++];
				if (byte === undefined) return invalid('Truncated STAR frame length.');
				length += (byte & 0x7f) * 2 ** (7 * i);
				if (byte < 128) {
					if (i > 0 && byte === 0) return invalid('Noncanonical STAR frame length.');
					end = true;
					break;
				}
			}
			if (!end || length > limit || offset + length > bytes.length)
				return invalid('Oversized or truncated STAR frame.');
			const result = bytes.subarray(offset, offset + length);
			offset += length;
			return result;
		};
		const metaBytes = frame(64 * 1024);
		const meta: unknown = decode(metaBytes);
		if (
			!equal(encode(meta), metaBytes) ||
			!meta ||
			typeof meta !== 'object' ||
			(meta as { $type?: unknown }).$type !== 'atproto-space-repo'
		)
			return invalid('Invalid or noncanonical STAR metadata.');
		const commit = parseSpaceCommit(meta, expected);
		const state = new Uint16Array(1024);
		const records: SpaceSnapshot['records'] = [];
		let previous: Uint8Array | undefined;
		const decoder = new TextDecoder('utf-8', { fatal: true });
		while (offset < bytes.length) {
			const key = frame(2048);
			if (previous && compare(previous, key) >= 0)
				return invalid('Duplicate or out-of-order STAR record.');
			previous = key;
			const path = decoder.decode(key);
			const [collection, rkey, extra] = path.split('/');
			if (extra !== undefined || !isNsid(collection) || !isRecordKey(rkey))
				return invalid('Invalid STAR record path.');
			const valueBytes = frame(MAX_SPACE_RECORD_BYTES);
			const value: unknown = decode(valueBytes);
			if (
				!value ||
				typeof value !== 'object' ||
				Array.isArray(value) ||
				!equal(encode(value), valueBytes)
			)
				return invalid('Invalid or noncanonical record encoding.');
			const cid = cidString(createSync(0x71, valueBytes));
			const expanded = blake3(new TextEncoder().encode(`${path}/${cid}`), { dkLen: 2048 });
			const lanes = new DataView(expanded.buffer, expanded.byteOffset, expanded.byteLength);
			for (let i = 0; i < 1024; i++) state[i] = (state[i]! + lanes.getUint16(i * 2, true)) & 0xffff;
			// Convert lazy CID/bytes wrappers into durable, ordinary lexicon JSON values.
			records.push({
				collection,
				rkey,
				record: JSON.parse(JSON.stringify(value)) as Record<string, unknown>
			});
		}
		const stateBytes = new Uint8Array(2048);
		const view = new DataView(stateBytes.buffer);
		for (let i = 0; i < 1024; i++) view.setUint16(i * 2, state[i]!, true);
		if (!equal(sha256(stateBytes), commit.data))
			return invalid('Repo records do not match the commit digest; retry the full download.');
		return { revision: commit.rev, records };
	} catch (error) {
		if (error instanceof PersonalDataError) throw error;
		return invalid('Malformed space repo archive.');
	}
}
function compare(a: Uint8Array, b: Uint8Array) {
	for (let i = 0; i < Math.min(a.length, b.length); i++) if (a[i] !== b[i]) return a[i]! - b[i]!;
	return a.length - b.length;
}
function equal(a: Uint8Array, b: Uint8Array) {
	return compare(a, b) === 0;
}
