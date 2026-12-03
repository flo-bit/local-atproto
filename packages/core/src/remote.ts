import type {} from '@atcute/atproto';
import type { Client, FailedClientResponse } from '@atcute/client';
import type { Did, Nsid } from '@atcute/lexicons';
import { isCid, isDid, isNsid, isRecordKey } from '@atcute/lexicons/syntax';
import { encode } from '@atproto/lex-cbor';
import { cidForCbor, parseCid, type LexValue } from '@atproto/lex-data';
import { jsonToLex, lexToJson, parseLexBytes } from '@atproto/lex-json';
import { MAX_RECORD_SIZE, RepoCommit, readRepoStar } from '@atproto/space';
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

export const spaceUri = (authority: Did, spaceType: Nsid, key: string) =>
	`at:space/${authority}/${spaceType}/${key}`;
export function parseSpaceUri(
	uri: string
): { authority: Did; spaceType: Nsid; key: string } | undefined {
	if (!uri.startsWith('at:space/')) return undefined;
	const parts = uri.slice('at:space/'.length).split('/');
	if (parts.length !== 3) return undefined;
	const [authority, spaceType, key] = parts as [string, string, string];
	return isDid(authority) && isNsid(spaceType) && isRecordKey(key)
		? { authority, spaceType, key }
		: undefined;
}

function invalid(message: string): never {
	throw new SpacesError('invalid-snapshot', message);
}
function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value))
		return invalid('Malformed server response.');
	return value as Record<string, unknown>;
}
function commitDigest(value: unknown): string {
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
 * Vite 8.2.1's dependency pre-bundling (rolldown 1.2) drops a `return` from the string
 * encoder of `@atcute/cbor` 2.3.8, which then writes every short string twice.
 */
export function encodedSize(record: Record<string, unknown>): number {
	return encode(jsonToLex(record as never) as LexValue).length;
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
	expected: { did: string; space: string }
): Promise<RepoSnapshot> {
	try {
		const repo = await readRepoStar([bytes]);
		try {
			const { commit } = repo;
			if (commit.repo !== expected.did || commit.space !== expected.space)
				return invalid('The archive is for another repo or space.');
			const records: RepoSnapshot['records'] = [];
			for await (const { collection, rkey, record, cid } of repo.records) {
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
			return { digest: commitDigest(commit.data), revision: commit.rev, records };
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
		/** Every space of this type the account is the authority of, with its repo digest. */
		async listSpaces(signal: AbortSignal): Promise<Map<string, ListedSpace>> {
			const spaces = new Map<string, ListedSpace>();
			let cursor: string | undefined;
			do {
				const page = await get(
					'com.atproto.space.listSpaces',
					{ spaceDid: did, spaceType, limit: LIST_LIMIT, ...(cursor ? { cursor } : {}) },
					signal
				);
				if (!Array.isArray(page.spaces)) invalid('Malformed space listing.');
				for (const item of page.spaces as unknown[]) {
					const view = object(item);
					const parsed = typeof view.space === 'string' ? parseSpaceUri(view.space) : undefined;
					if (!parsed || parsed.authority !== did || parsed.spaceType !== spaceType)
						invalid('The server listed a space that was not asked for.');
					spaces.set(view.space as string, {
						// No commit data: the account has not written to its repo in the space.
						digest: view.data === undefined ? EMPTY_DIGEST : commitDigest(view.data)
					});
				}
				const next = typeof page.cursor === 'string' && page.cursor ? page.cursor : undefined;
				if (next !== undefined && next === cursor) invalid('The space listing does not advance.');
				cursor = next;
			} while (cursor);
			return spaces;
		},
		/** Returns `false` when a space with this key already exists. */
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
			}
			// Another device created it first. Use it only if it has the policy this library creates:
			// changing a policy's type later can discard its members.
			const policy = await getSpace(space, signal);
			if (policy.$type !== MEMBER_POLICY)
				throw new SpacesError(
					'unsafe-space',
					'A space with this key exists with another policy. It was left untouched.'
				);
			return false;
		},
		async deleteSpace(space: string, signal: AbortSignal): Promise<void> {
			try {
				await post('com.atproto.space.deleteSpace', { space }, signal, null);
			} catch (error) {
				// Already gone is what was asked for.
				if (!(error instanceof SpacesError) || error.code !== 'space-missing') throw error;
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
		/** Blobs are uploaded to the account, then attached by the record that refers to them. */
		async uploadBlob(blob: Blob, signal: AbortSignal): Promise<AtprotoBlob> {
			const data = await call(
				() =>
					client.post('com.atproto.repo.uploadBlob', {
						as: 'json',
						input: blob,
						headers: { 'content-type': blob.type },
						signal
					}),
				signal
			);
			return object(data).blob as AtprotoBlob;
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
				const next = typeof page.cursor === 'string' && page.cursor ? page.cursor : undefined;
				if (next !== undefined && next === cursor) invalid('The member listing does not advance.');
				cursor = next;
			} while (cursor);
			return members;
		},
		async putMembers(space: string, members: readonly Member[], signal: AbortSignal) {
			for (let i = 0; i < members.length; i += 100)
				await post(
					'com.atproto.memberspace.putMembers',
					{ space, members: members.slice(i, i + 100) },
					signal,
					null
				);
		},
		async removeMembers(space: string, dids: readonly Did[], signal: AbortSignal) {
			for (let i = 0; i < dids.length; i += 100)
				await post(
					'com.atproto.memberspace.removeMembers',
					{ space, dids: dids.slice(i, i + 100) },
					signal,
					null
				);
		}
	};
}

/** The account has no repo in the space: never written to, or the space is gone. */
export class RepoMissing extends SpacesError {
	constructor() {
		super('space-missing', 'The repo is missing on the server.');
	}
}
/** A record refers to a blob the server does not hold. */
export class BlobMissing extends SpacesError {
	constructor() {
		super('missing-blob', 'The server does not have a blob this record refers to.');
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
		const reset = Number(response.headers?.get('ratelimit-reset'));
		const after = Number(response.headers?.get('retry-after'));
		const retryAt =
			Number.isFinite(reset) && reset > 0
				? reset * 1000
				: Number.isFinite(after) && after > 0
					? Date.now() + after * 1000
					: undefined;
		return internal(
			'rate-limited',
			'The server asked to slow down. Local changes are kept.',
			retryAt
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
	if (name === 'BlobNotFound') return new BlobMissing();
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
