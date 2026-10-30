import type {} from '@atcute/atproto';
import type { Client, FailedClientResponse } from '@atcute/client';
import type { Blob as AtprotoBlob, Did, Nsid } from '@atcute/lexicons';
import { isCid, isDid, isNsid, isRecordKey } from '@atcute/lexicons/syntax';
import { PersonalDataError, type PersonalConnection } from './personal-types.js';
import {
	DEFAULT_MAX_REPO_BYTES,
	decodeSpaceRepo,
	parseSpaceCommit,
	readBoundedStream
} from './space-star.js';

export interface AtcutePersonalConnectionOptions {
	did: Did;
	/** Authenticated client from e.g. @svelte-atproto/oauth/browser. */
	client: Client;
	spaceType: Nsid;
	skey?: string;
	maxRepoBytes?: number;
}
/** Compatibility boundary for the permissioned-data branch's experimental XRPC methods.
 * Keep unknown responses here; do not augment or pretend these exist in released atcute schemas.
 */
export function createAtcutePersonalConnection(
	options: AtcutePersonalConnectionOptions
): PersonalConnection {
	const { did, spaceType } = options;
	const skey = options.skey ?? 'main';
	if (!isDid(did) || !isNsid(spaceType) || !isRecordKey(skey))
		throw new TypeError('Invalid personal space identity.');
	const space = `at://${did}/space/${spaceType}/${skey}`;
	const maxRepoBytes = options.maxRepoBytes ?? DEFAULT_MAX_REPO_BYTES;
	if (!Number.isSafeInteger(maxRepoBytes) || maxRepoBytes <= 0)
		throw new TypeError('maxRepoBytes must be a positive safe integer.');
	const client = options.client as unknown as Client<
		Record<string, unknown>,
		Record<string, unknown>
	>;
	const expected = { did, space };
	const get = async (method: string, params: Record<string, unknown>, signal: AbortSignal) => {
		const res = await client.get(method, { params, as: 'json', signal });
		if (!res.ok) throw rpcError(res);
		return object(res.data);
	};
	const post = async (
		method: string,
		input: Record<string, unknown>,
		signal: AbortSignal,
		as: 'json' | null = 'json'
	) => {
		const res = await client.post(method, { input, as, signal });
		if (!res.ok) throw rpcError(res);
		return as === null ? {} : object(res.data);
	};
	const describe = async (signal: AbortSignal) =>
		get('com.atproto.space.getSpace', { space }, signal);
	return Object.freeze({
		did,
		space,
		async ensureSpace({ create, signal }) {
			let config: Record<string, unknown>;
			try {
				config = await describe(signal);
			} catch (error) {
				if (!(error instanceof PersonalDataError) || error.code !== 'space-missing' || !create)
					throw error;
				try {
					const created = await post(
						'com.atproto.space.createSpace',
						{ spaceType, skey, policy: { $type: 'com.atproto.personalspace.policy' } },
						signal
					);
					if (created.uri !== space)
						throw new PersonalDataError('invalid-snapshot', 'PDS created an unexpected space.');
				} catch (error) {
					// Another device may have created the deterministic space concurrently.
					if (!(error instanceof PersonalDataError) || error.code !== 'busy') throw error;
				}
				config = await describe(signal);
			}
			const policy = object(config.policy);
			if (config.uri !== space)
				throw new PersonalDataError('unsafe-space', 'PDS described an unexpected space.');
			if (policy.$type === 'com.atproto.personalspace.policy') return;
			// The PDS migrates earlier owner-only simplespaces to memberspaces. Keep them
			// usable without changing their policy, but never accept public or unknown access.
			if (
				policy.$type !== 'com.atproto.memberspace.policy' ||
				(policy.publicRead !== undefined && policy.publicRead !== false) ||
				(policy.publicWrite !== undefined && policy.publicWrite !== false)
			)
				throw new PersonalDataError(
					'unsafe-space',
					'Personal sync refuses spaces with public, app-managed, or unknown access.'
				);
			const members = await get('com.atproto.memberspace.listMembers', { space, limit: 1 }, signal);
			if (!Array.isArray(members.members))
				throw new PersonalDataError('invalid-snapshot', 'PDS omitted the member list.');
			if (members.members.length || members.cursor)
				throw new PersonalDataError('unsafe-space', 'Personal sync refuses shared spaces.');
		},
		async getRevision(signal) {
			try {
				const data = await get('com.atproto.space.getLatestCommit', { space, repo: did }, signal);
				return parseSpaceCommit(data.commit, expected).rev;
			} catch (error) {
				if (error instanceof PersonalDataError && error.code === 'space-missing') {
					// Distinguish an empty, never-written repo from a deleted space.
					await describe(signal);
					return null;
				}
				throw error;
			}
		},
		async getRepo(signal) {
			const res = await client.get('com.atproto.space.getRepo', {
				params: { space, repo: did },
				as: 'stream',
				signal
			});
			if (!res.ok) throw rpcError(res);
			const bytes = await readBoundedStream(res.data, maxRepoBytes, signal);
			return decodeSpaceRepo(bytes, expected, maxRepoBytes);
		},
		async putRecord({ collection, rkey, record, signal }) {
			const input = { space, repo: did, collection, rkey, record };
			// The current branch has a 1,000,000-byte JSON request limit (in addition to 1 MiB encoded records).
			if (new TextEncoder().encode(JSON.stringify(input)).length > 1_000_000)
				throw new PersonalDataError(
					'invalid-record',
					'Write exceeds the PDS JSON request limit. Store large document bodies as blobs.'
				);
			const result = await post('com.atproto.space.putRecord', input, signal);
			if (result.uri !== `${space}/${did}/${collection}/${rkey}` || !isCid(result.cid))
				throw new PersonalDataError(
					'invalid-snapshot',
					'PDS returned an unexpected record URI or CID.'
				);
		},
		async deleteRecord({ collection, rkey, signal }) {
			// This endpoint is idempotent in the branch; do not swallow SpaceNotFound.
			await post(
				'com.atproto.space.deleteRecord',
				{ space, repo: did, collection, rkey },
				signal,
				null
			);
		},
		async uploadBlob(blob, signal) {
			const res = await options.client.post('com.atproto.repo.uploadBlob', {
				input: blob,
				headers: { 'content-type': blob.type },
				signal
			});
			if (!res.ok) throw rpcError(res);
			return res.data.blob;
		},
		async getBlob(blob: AtprotoBlob, signal) {
			const res = await client.get('com.atproto.space.getBlob', {
				params: { space, repo: did, cid: blob.ref.$link },
				as: 'stream',
				signal
			});
			if (!res.ok) throw rpcError(res);
			if (!Number.isSafeInteger(blob.size) || blob.size < 0 || blob.size > 32 * 1024 * 1024)
				throw new PersonalDataError('invalid-snapshot', 'Invalid or oversized blob reference.');
			return new Blob([await readBoundedStream(res.data, blob.size, signal)], {
				type: blob.mimeType
			});
		}
	} satisfies PersonalConnection);
}
function object(value: unknown): Record<string, unknown> {
	if (!value || typeof value !== 'object' || Array.isArray(value))
		throw new PersonalDataError('invalid-snapshot', 'Malformed PDS response.');
	return value as Record<string, unknown>;
}
function rpcError(response: FailedClientResponse): PersonalDataError {
	const name = response.data.error;
	// Do not copy arbitrary server messages/headers into persistent state or application logs.
	if (response.status === 401 || response.status === 403 || name === 'ScopeMissingError')
		return new PersonalDataError(
			'auth-required',
			'Sign in with the required space/blob permissions to sync.'
		);
	if (name === 'SpaceNotFound' || name === 'SpaceDeleted' || name === 'RepoNotFound')
		return new PersonalDataError('space-missing', 'The remote space or repo is missing.');
	if (
		response.status === 404 ||
		response.status === 501 ||
		['XRPCNotSupported', 'MethodNotFound', 'NotImplemented', 'UnsupportedMethod'].includes(name)
	)
		return new PersonalDataError(
			'unsupported',
			'This PDS does not support the required experimental Spaces API. Data remains local.'
		);
	if (name === 'SpaceAlreadyExists')
		return new PersonalDataError('busy', 'The space already exists.');
	if (response.status === 429 || response.status >= 500)
		return new PersonalDataError(
			'network',
			'The PDS is temporarily unavailable. Local changes were retained.'
		);
	return new PersonalDataError(
		'invalid-record',
		'The PDS rejected this operation. Check record schemas, limits, and permissions.'
	);
}
