import type {} from '@atcute/atproto';
import type { Client, FailedClientResponse } from '@atcute/client';
import type { Did, Nsid } from '@atcute/lexicons';
import { isCid, isDid } from '@atcute/lexicons/syntax';
import { parseSpaceUri, spaceUri } from './space-uri.js';
import { encode } from '@atproto/lex-cbor';
import { cidForCbor, parseCid, type LexValue } from '@atproto/lex-data';
import { jsonToLex, lexToJson, parseLexBytes } from '@atproto/lex-json';
import {
	MAX_RECORD_SIZE,
	RepoCommit,
	readRepoStar,
	verifyRepoStar,
	type VerifySpaceRepoParams
} from '@atproto/space';
import {
	SpacesError,
	type AtprotoBlob,
	type Member,
	type RepoSnapshot,
	type SpacesAuth
} from './types.js';

export const MEMBER_POLICY = 'com.atproto.memberspace.policy';
export const MAX_RECORD_BYTES = MAX_RECORD_SIZE;
/** The PDS's JSON body limit for space writes. */
export const MAX_WRITE_REQUEST_BYTES = 1_000_000;
export const MAX_BLOB_BYTES = 32 * 1024 * 1024;
/** A repo is decoded in memory and applied as a whole. */
export const MAX_REPO_BYTES = 64 * 1024 * 1024;
const LIST_LIMIT = 100;
/** `com.atproto.space.applyWrites` accepts at most this many writes. */
export const MAX_BATCH_WRITES = 200;
const DAY = 24 * 60 * 60 * 1000;

const hex = (bytes: Uint8Array) =>
	Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');

/** Hex commit digest of a repo holding exactly these records. */
export function digestOf(records: Iterable<{ collection: Nsid; rkey: string; cid: string }>) {
	const commit = new RepoCommit();
	for (const { collection, rkey, cid } of records)
		commit.add(collection, rkey as never, parseCid(cid));
	return hex(commit.setHash.digest());
}
/** A repo with no records, or one that was never written. */
export const EMPTY_DIGEST = digestOf([]);

export { parseSpaceUri, spaceUri };

function invalid(message: string): never {
	throw new SpacesError('invalid-snapshot', message);
}
function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value))
		return invalid('Malformed server response.');
	return value as Record<string, unknown>;
}
export function commitDigest(value: unknown): string {
	// Bytes in an archive, `{ $bytes }` in JSON.
	const data =
		value instanceof Uint8Array
			? value
			: value && typeof value === 'object'
				? parseLexBytes(value as Record<string, unknown>)
				: undefined;
	return data?.length === 32 ? hex(data) : invalid('Invalid commit digest.');
}
/**
 * The size of a record as the server measures it. Uses the reference codec on purpose:
 * rolldown 1.2.3 (in Vite 8.2.1) drops a `return` from the string encoder of `@atcute/cbor`
 * 2.3.x in browser builds, which then writes every ASCII string under 1024 characters twice.
 */
export function encodedSize(record: Record<string, unknown>): number {
	return encode(jsonToLex(record as never) as LexValue).length;
}
/** The CID the server computes for a record it is sent: the same codec, the same bytes. */
export async function recordCid(record: Record<string, unknown>): Promise<string> {
	return (await cidForCbor(encode(jsonToLex(record as never) as LexValue))).toString();
}

export async function readBoundedStream(
	stream: ReadableStream<Uint8Array>,
	maxBytes: number,
	signal: AbortSignal,
	limited = false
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
			if (length > maxBytes) {
				if (limited)
					throw new SpacesError('resource-limit', 'The shared download exceeds the byte budget.');
				invalid(`Response exceeds the ${maxBytes}-byte download limit.`);
			}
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

/**
 * Decode an account's own repo in a space from its STAR archive.
 *
 * The reference reader checks framing, path order and, once fully drained, that the records
 * match the commit's set hash. That shows the archive is complete and consistent. It is NOT
 * the MAC verification a reader of someone else's repo needs: the account's own OAuth
 * session over HTTPS is what authenticates this response.
 */
export async function decodeRepo(
	bytes: Uint8Array,
	expected: { did: string; space: string },
	proof?: VerifySpaceRepoParams,
	limit = Infinity,
	signal?: AbortSignal
): Promise<RepoSnapshot> {
	try {
		const repo = proof ? await verifyRepoStar([bytes], proof) : await readRepoStar([bytes]);
		try {
			const { commit } = repo;
			if (commit.repo !== expected.did || commit.space !== expected.space)
				return invalid('The archive is for another repo or space.');
			const records: RepoSnapshot['records'] = [];
			const checkpoint = proof ? new RepoCommit() : undefined;
			for await (const { collection, rkey, record, cid } of repo.records) {
				if (signal?.aborted) throw new SpacesError('disconnected', 'Interrupted archive.');
				if (records.length >= limit)
					throw new SpacesError('resource-limit', 'The shared pass exceeds the record budget.');
				checkpoint?.add(collection, rkey, cid);
				// The reader hashes the bytes as sent. Require them to be the canonical encoding
				// too, so the CID is the one any writer would compute for this value.
				const canonical = encode(record);
				if (!(await cidForCbor(canonical)).equals(cid))
					return invalid('Invalid or noncanonical record encoding.');
				records.push({
					collection: collection as Nsid,
					rkey,
					cid: cid.toString(),
					// Reference-library CID and bytes values become plain lexicon JSON.
					record: lexToJson(record) as Record<string, unknown>
				});
			}
			// Only reached when the iterator ended without a set-hash mismatch.
			return {
				digest: commitDigest(commit.data),
				revision: commit.rev,
				records,
				...(checkpoint ? { state: checkpoint.setHash.state() } : {})
			};
		} finally {
			await repo[Symbol.asyncDispose]();
		}
	} catch (error) {
		if (error instanceof SpacesError) throw error;
		return invalid('Malformed space repo archive.');
	}
}

/** What the server lists for one of the account's spaces. */
export interface ListedSpace {
	digest: string;
}
export type Remote = ReturnType<typeof createRemote>;

/**
 * The only place that knows `com.atproto.space.*` wire shapes (`@atproto/space` 0.1.0).
 * Owner-only: every call acts on the account's own repo with its own OAuth session.
 */
export function createRemote(auth: SpacesAuth, spaceType: Nsid) {
	const { did } = auth;
	const client = auth.client as unknown as Client<Record<string, unknown>, Record<string, unknown>>;
	const get = async (method: string, params: Record<string, unknown>, signal: AbortSignal) => {
		return object(await call(() => client.get(method, { params, as: 'json', signal }), signal));
	};
	const post = async (
		method: string,
		input: Record<string, unknown>,
		signal: AbortSignal,
		as: 'json' | null = 'json'
	) => {
		const res = await call(() => client.post(method, { input, as, signal }), signal);
		return as === null ? {} : object(res);
	};
	const getSpace = async (space: string, signal: AbortSignal) => {
		const data = await get('com.atproto.space.getSpace', { space }, signal);
		if (data.space !== space) invalid('The server described another space.');
		return object(data.policy);
	};
	return {
		did,
		auth,
		/** Every space of this type the account is the authority of, with its repo digest. */
		async *listSpaces(signal: AbortSignal): AsyncGenerator<Map<string, ListedSpace>> {
			const seen = new Set<string>();
			let cursor: string | undefined;
			do {
				const page = await get(
					'com.atproto.space.listSpaces',
					{ spaceDid: did, spaceType, limit: LIST_LIMIT, ...(cursor ? { cursor } : {}) },
					signal
				);
				if (!Array.isArray(page.spaces)) invalid('Malformed space listing.');
				const spaces = new Map<string, ListedSpace>();
				for (const item of page.spaces as unknown[]) {
					const view = object(item);
					const parsed = typeof view.space === 'string' ? parseSpaceUri(view.space) : undefined;
					if (!parsed || parsed.authority !== did || parsed.spaceType !== spaceType)
						invalid('The server listed a space that was not asked for.');
					if (spaces.has(view.space as string)) invalid('Duplicate space in listing.');
					spaces.set(view.space as string, {
						// No commit data: the account has not written to its repo in the space.
						digest: view.data === undefined ? EMPTY_DIGEST : commitDigest(view.data)
					});
				}
				if (page.cursor !== undefined && (typeof page.cursor !== 'string' || !page.cursor))
					invalid('Malformed space listing cursor.');
				cursor = nextCursor(page.cursor, seen);
				yield spaces;
			} while (cursor);
		},
		/**
		 * Returns `false` when a space with this key already exists. Such a space is not known
		 * to be private: check it with `checkPolicy` before using it.
		 */
		async createSpace(key: string, signal: AbortSignal): Promise<boolean> {
			const space = spaceUri(did, spaceType, key);
			try {
				const created = await post(
					'com.atproto.space.createSpace',
					{ spaceType, skey: key, policy: { $type: MEMBER_POLICY } },
					signal
				);
				if (created.space !== space) invalid('The server created an unexpected space.');
				return true;
			} catch (error) {
				if (!(error instanceof SpacesError) || error.code !== 'exists') throw error;
				return false;
			}
		},
		/**
		 * Make sure a space this dataset did not create is one it may hold private records in:
		 * a member-list policy that is neither publicly readable nor publicly writable.
		 *
		 * `allowedApps` (which apps may read), `publishPolicy` and `publishMembers` (copies of
		 * the policy and member list as records inside the space, readable by its members) do
		 * not widen who can read the space, and are accepted.
		 */
		async checkPolicy(
			space: string,
			signal: AbortSignal,
			requireHiddenMembers = false
		): Promise<void> {
			const policy = await getSpace(space, signal);
			if (policy.$type !== MEMBER_POLICY)
				throw new SpacesError(
					'unsafe-space',
					'This space has another kind of policy than this app uses. It was left untouched.'
				);
			if (
				requireHiddenMembers &&
				policy.publishMembers !== undefined &&
				policy.publishMembers !== false
			)
				throw new SpacesError('unsafe-space', 'This Space does not keep membership private.');
			if (
				(policy.publicRead !== undefined && policy.publicRead !== false) ||
				(policy.publicWrite !== undefined && policy.publicWrite !== false)
			)
				throw new SpacesError('unsafe-space', 'This space is public. Nothing was written to it.');
		},
		async deleteSpace(space: string, signal: AbortSignal): Promise<boolean> {
			try {
				await post('com.atproto.space.deleteSpace', { space }, signal, null);
				return true;
			} catch (error) {
				// Already gone is what the owner asked for, but isn't confirmation for a shared cache.
				if (!(error instanceof SpacesError) || error.code !== 'space-missing') throw error;
				return false;
			}
		},
		/**
		 * The current digest of the account's repo in a space. One small request.
		 * `undefined`: the account has no repo there (never written to, or the space is gone).
		 */
		async latestDigest(space: string, signal: AbortSignal): Promise<string | undefined> {
			try {
				const data = await get('com.atproto.space.getLatestCommit', { space, repo: did }, signal);
				const commit = object(data.commit);
				if (commit.repo !== did || commit.space !== space)
					invalid('The server returned a commit for another repo or space.');
				return commitDigest(commit.data);
			} catch (error) {
				if (error instanceof RepoMissing) return undefined;
				throw error;
			}
		},
		async getRepo(space: string, signal: AbortSignal): Promise<RepoSnapshot> {
			let stream: ReadableStream<Uint8Array>;
			try {
				stream = (await call(
					() =>
						client.get('com.atproto.space.getRepo', {
							params: { space, repo: did },
							as: 'stream',
							headers: { accept: 'application/vnd.dasl.star' },
							signal
						}),
					signal
				)) as ReadableStream<Uint8Array>;
			} catch (error) {
				if (error instanceof RepoMissing) return { digest: EMPTY_DIGEST, records: [] };
				throw error;
			}
			const bytes = await readBoundedStream(stream, MAX_REPO_BYTES, signal);
			return decodeRepo(bytes, { did, space });
		},
		/** Returns the record's CID as the server stored it. */
		async putRecord(
			space: string,
			collection: Nsid,
			rkey: string,
			record: Record<string, unknown>,
			signal: AbortSignal
		): Promise<string> {
			const input = { space, repo: did, collection, rkey, record };
			if (new TextEncoder().encode(JSON.stringify(input)).length > MAX_WRITE_REQUEST_BYTES)
				throw new SpacesError(
					'invalid-record',
					'The record exceeds the server limit for one write (1,000,000 bytes of JSON).'
				);
			const result = await post('com.atproto.space.putRecord', input, signal);
			if (result.uri !== `${space}/${did}/${collection}/${rkey}` || !isCid(result.cid))
				invalid('The server returned an unexpected record URI or CID.');
			return result.cid as string;
		},
		async deleteRecord(space: string, collection: Nsid, rkey: string, signal: AbortSignal) {
			await post('com.atproto.space.deleteRecord', { space, repo: did, collection, rkey }, signal);
		},
		/**
		 * Several writes to one space as one commit: all of them are applied, or none.
		 * Returns the stored CID per write (`undefined` for a delete), in order.
		 */
		async applyWrites(
			space: string,
			writes: readonly RemoteWrite[],
			signal: AbortSignal
		): Promise<Array<string | undefined>> {
			const input = {
				space,
				repo: did,
				writes: writes.map((write) =>
					write.action === 'delete'
						? {
								$type: 'com.atproto.space.applyWrites#delete',
								collection: write.collection,
								rkey: write.rkey
							}
						: {
								$type: `com.atproto.space.applyWrites#${write.action}`,
								collection: write.collection,
								rkey: write.rkey,
								value: write.value
							}
				)
			};
			const output = await post('com.atproto.space.applyWrites', input, signal);
			const results = output.results;
			if (!Array.isArray(results) || results.length !== writes.length)
				invalid('The server answered a batch of writes with another number of results.');
			return writes.map((write, index) => {
				if (write.action === 'delete') return undefined;
				const result = object((results as unknown[])[index]);
				if (
					result.uri !== `${space}/${did}/${write.collection}/${write.rkey}` ||
					!isCid(result.cid)
				)
					invalid('The server returned an unexpected record URI or CID.');
				return result.cid as string;
			});
		},
		/** Blobs are uploaded to the account, then attached by the record that refers to them. */
		async uploadBlob(blob: Blob, signal: AbortSignal): Promise<AtprotoBlob> {
			let data: unknown;
			try {
				data = await call(
					() =>
						client.post('com.atproto.repo.uploadBlob', {
							as: 'json',
							input: blob,
							headers: { 'content-type': blob.type },
							signal
						}),
					signal
				);
			} catch (error) {
				// Uploads have a limit of their own (1,000 a day on the reference server). It must
				// not stop records that need no upload.
				if (error instanceof SpacesError && error.code === 'rate-limited')
					throw new BlobRateLimited(error.retryAt);
				throw error;
			}
			const result = object(object(data).blob) as unknown as AtprotoBlob;
			if (
				typeof result.ref?.$link !== 'string' ||
				typeof result.mimeType !== 'string' ||
				!result.mimeType ||
				!Number.isSafeInteger(result.size)
			)
				invalid('The server answered an upload with a malformed blob reference.');
			return result;
		},
		async getBlob(space: string, author: Did, blob: AtprotoBlob, signal: AbortSignal) {
			if (author !== did)
				throw new SpacesError(
					'not-implemented',
					'Reading another writer’s blobs needs a space credential, which is not implemented.'
				);
			if (!Number.isSafeInteger(blob.size) || blob.size < 0 || blob.size > MAX_BLOB_BYTES)
				invalid('Invalid or oversized blob reference.');
			const stream = (await call(
				() =>
					client.get('com.atproto.space.getBlob', {
						params: { space, repo: author, cid: blob.ref.$link },
						as: 'stream',
						signal
					}),
				signal
			)) as ReadableStream<Uint8Array>;
			return readBoundedStream(stream, blob.size, signal);
		},
		async listMembers(space: string, signal: AbortSignal): Promise<Member[]> {
			const members: Member[] = [];
			const seen = new Set<string>();
			let cursor: string | undefined;
			do {
				const page = await get(
					'com.atproto.memberspace.listMembers',
					{ space, limit: 1000, ...(cursor ? { cursor } : {}) },
					signal
				);
				if (!Array.isArray(page.members)) invalid('Malformed member listing.');
				for (const item of page.members as unknown[]) {
					const member = object(item);
					if (!isDid(member.did)) invalid('Malformed member listing.');
					members.push({ did: member.did as Did, read: !!member.read, write: !!member.write });
				}
				cursor = nextCursor(page.cursor, seen);
			} while (cursor);
			return members;
		},
		async putMembers(space: string, members: readonly Member[], signal: AbortSignal) {
			await post('com.atproto.memberspace.putMembers', { space, members }, signal, null);
		},
		async removeMembers(space: string, dids: readonly Did[], signal: AbortSignal) {
			await post('com.atproto.memberspace.removeMembers', { space, dids }, signal, null);
		}
	};
}

export type RemoteWrite =
	| { action: 'create' | 'update'; collection: Nsid; rkey: string; value: Record<string, unknown> }
	| { action: 'delete'; collection: Nsid; rkey: string };
function nextCursor(value: unknown, seen: Set<string>): string | undefined {
	if (typeof value !== 'string' || !value) return undefined;
	if (seen.has(value)) invalid('The server returned the same page twice.');
	seen.add(value);
	return value;
}
/** The account has no repo in the space: never written to, or the space is gone. */
export class RepoMissing extends SpacesError {
	constructor() {
		super('space-missing', 'The repo is missing on the server.');
	}
}
/** A record refers to a blob the server does not hold, or holds with other metadata. */
export class BlobMissing extends SpacesError {
	constructor() {
		super('missing-blob', 'The server does not have a blob this record refers to.');
	}
}
/** The server's limit for blob uploads is reached. Records without new blobs still sync. */
export class BlobRateLimited extends SpacesError {
	constructor(retryAt?: number) {
		super(
			'rate-limited',
			'The server’s upload limit is reached. Images are sent later; everything else still syncs.',
			retryAt
		);
	}
}
/** A batch assumed a record exists (or does not) and the server disagrees: it changed there. */
export class WriteConflict extends SpacesError {
	constructor() {
		super(
			'conflict',
			'The space changed on the server while changes were being sent. They are sent again.'
		);
	}
}
const internal = (code: SpacesError['code'], message: string, retryAt?: number) =>
	new SpacesError(code, message, retryAt);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function call(run: () => Promise<any>, signal: AbortSignal): Promise<any> {
	let res: { ok: boolean; data: unknown };
	try {
		res = await run();
	} catch (error) {
		if (error instanceof SpacesError) throw error;
		if (signal.aborted) throw new SpacesError('disconnected', 'The connection was closed.');
		// An OAuth client that cannot refresh its session throws before any response exists.
		const name = error instanceof Error ? error.name : '';
		if (/Token|OAuth|Auth|Session/i.test(name))
			throw new SpacesError('auth-required', 'Sign in again to sync. Local changes are kept.');
		throw new SpacesError('network', 'The server could not be reached. Local changes are kept.');
	}
	if (res.ok) return res.data;
	throw rpcError(res as FailedClientResponse);
}
function rpcError(response: FailedClientResponse): SpacesError {
	const name = response.data?.error;
	const { status } = response;
	// Server messages and headers are never copied into state or logs.
	if (status === 429) {
		// Prefer the relative header; for the absolute one, measure against the server's own
		// clock when it sent one. Never wait longer than a day on the word of one response.
		const after = Number(response.headers?.get('retry-after'));
		const reset = Number(response.headers?.get('ratelimit-reset'));
		const served = Date.parse(response.headers?.get('date') ?? '');
		const wait =
			Number.isFinite(after) && after > 0
				? after * 1000
				: Number.isFinite(reset) && reset > 0
					? reset * 1000 - (Number.isFinite(served) ? served : Date.now())
					: undefined;
		return internal(
			'rate-limited',
			'The server asked to slow down. Local changes are kept.',
			wait === undefined ? undefined : Date.now() + Math.min(Math.max(wait, 1000), DAY)
		);
	}
	if (
		status === 403 ||
		name === 'ScopeMissingError' ||
		name === 'InsufficientScope' ||
		name === 'NotAuthorized'
	)
		return internal(
			'permission-required',
			'This app was not granted a permission it needs. Sign in again and allow it. Local changes are kept.'
		);
	if (
		status === 401 ||
		['ExpiredToken', 'InvalidToken', 'AuthRequired', 'AuthMissing'].includes(name ?? '')
	)
		return internal('auth-required', 'Sign in again to sync. Local changes are kept.');
	if (name === 'RepoNotFound') return new RepoMissing();
	if (name === 'BlobNotFound' || name === 'InvalidMimeType' || name === 'InvalidSize')
		return new BlobMissing();
	if (name === 'RecordNotFound' || name === 'RecordAlreadyExists') return new WriteConflict();
	if (name === 'SpaceNotFound' || name === 'SpaceDeleted')
		return internal('space-missing', 'The space does not exist on the server.');
	if (name === 'SpaceAlreadyExists') return internal('exists', 'The space already exists.');
	if (name === 'UnsupportedPolicy' || name === 'PolicyMismatch')
		return internal('unsafe-space', 'The space does not have a member-list policy.');
	if (
		status === 404 ||
		status === 501 ||
		['XRPCNotSupported', 'MethodNotFound', 'MethodNotImplemented', 'NotImplemented'].includes(
			name ?? ''
		)
	)
		return internal('unsupported', 'This server does not support Spaces. Data stays local.');
	if (
		status >= 500 ||
		['RepoTakendown', 'RepoSuspended', 'RepoDeactivated', 'AccountTakedown'].includes(name ?? '')
	)
		return internal('network', 'The server is unavailable. Local changes are kept.');
	return internal(
		'invalid-record',
		'The server refused this change. Check the record, its size and its blobs.'
	);
}
