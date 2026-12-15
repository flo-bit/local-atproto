import { createGroups, kemKey, pdsOrigin } from '@atmo-dev/groups';
import {
	AUTHORIZE_SPACE_SYNC,
	LIST_WRITERS,
	Transport,
	createSpaceRepo,
	credentialHeaders,
	exchangeSpaceCredential,
	isGroupsError,
	isRefusal
} from '@atmo-dev/groups/space';
import {
	COMMIT_MAC_PROFILE,
	encapsulate,
	formatMacRequest,
	verifySpaceToken
} from '@atproto/space';
import type { Did } from '@atcute/lexicons';
import { isDid, isTid } from '@atcute/lexicons/syntax';
import { commitDigest, decodeRepo, EMPTY_DIGEST, readBoundedStream } from './remote.js';
import type { RecordRow } from './storage.js';
import { SpacesError, type RepoSnapshot, type SpaceRef, type SpacesAuth } from './types.js';

const MAX_WRITERS = 8;
const MAX_BYTES = 4 * 1024 * 1024;
const invalid = () =>
	new SpacesError('invalid-snapshot', 'Incomplete or invalid shared repository.');
const blocked = () => new SpacesError('access-unconfirmed', 'Shared access could not be verified.');
function failure(error: unknown): never {
	if (error instanceof SpacesError) throw error;
	if (isGroupsError(error, 'too-large')) throw invalid();
	if (isGroupsError(error, 'reauthorize')) throw new SpacesError('auth-required', 'Sign in again.');
	if (isGroupsError(error) && error.source === 'host' && error.nsid === AUTHORIZE_SPACE_SYNC) {
		if (isRefusal(error) && ['SpaceDeleted', 'AccountNotAuthorized'].includes(error.error ?? ''))
			throw new SpacesError('access-lost', 'The authority confirmed loss of access.');
		if (error.kind === 'refused' || [401, 403, 404].includes(error.status ?? 0)) throw blocked();
	}
	if (isRefusal(error))
		throw new SpacesError('permission-required', 'The server refused this change.');
	throw new SpacesError('network', 'Shared sync failed. Try again later.');
}

/** A short-lived credential and fresh KEM exchange per STAR request. No bearer crosses hosts. */
export async function authorize(
	{ uri: space, authority }: SpaceRef,
	auth: SpacesAuth,
	signal: AbortSignal,
	guard: () => Promise<void>
) {
	const {
		did,
		client: { handler },
		fetch: send = fetch
	} = auth;
	if (!handler)
		throw new SpacesError('unsupported', 'Shared sync requires an atcute client with a handler.');
	const safe = (init?: RequestInit): RequestInit => ({
		...init,
		redirect: 'error',
		credentials: 'omit',
		cache: 'no-store',
		signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal
	});
	const account = {
		did,
		async handle(path: string, init: RequestInit) {
			await guard();
			signal.throwIfAborted();
			return handler(path, safe(init));
		}
	};
	const options = {
		cacheTtlMs: 0,
		dohUrl: null,
		async fetch(url: string | URL, init?: RequestInit) {
			await guard();
			signal.throwIfAborted();
			return send(url, safe(init));
		}
	};
	const transport = new Transport(options);
	const { identity } = createGroups(options);
	async function host(repo: Did) {
		const doc = await identity.resolveDid(repo).catch(failure);
		const origin = pdsOrigin(doc),
			key = kemKey(doc);
		if (doc.id !== repo || !origin || !key || !transport.allowedOrigin(origin, 'repo-host'))
			throw invalid();
		return { origin, key, doc };
	}
	const home = await host(authority);
	const credential = await exchangeSpaceCredential(transport, account, space, home.origin).catch(
		failure
	);
	try {
		const { payload } = await verifySpaceToken('credential', credential.token, {
			sub: space,
			getSigningKey(iss) {
				const key = home.doc.verificationMethod?.find(
					(m) => m.id === `${iss}#atproto` || m.id === '#atproto'
				);
				if (iss !== authority || key?.controller !== iss || !key.publicKeyMultibase)
					throw blocked();
				return `did:key:${key.publicKeyMultibase}`;
			}
		});
		if (payload.cnf.kid !== (await credential.signer.exportPublicKey('did'))) throw blocked();
	} catch {
		throw blocked();
	}
	async function snapshot(repo: Did, firstWrite = false): Promise<RepoSnapshot> {
		const { origin, key } = repo === authority ? home : await host(repo);
		const kem = await encapsulate(key as `did:key:${string}`);
		const url = new URL('/xrpc/com.atproto.space.getRepo', origin);
		url.search = new URLSearchParams({ space, repo }).toString();
		const response = await transport
			.send(
				url,
				{
					headers: {
						...(await credentialHeaders(credential, repo)),
						accept: 'application/vnd.dasl.star',
						'accept-signature': formatMacRequest(COMMIT_MAC_PROFILE, kem.keyShare)
					}
				},
				{ purpose: 'repo-host' }
			)
			.catch(failure);
		if (!response.ok || !response.body) {
			if (firstWrite && response.body && [400, 404].includes(response.status)) {
				const error = await readBoundedStream(response.body, 4096, signal);
				if (JSON.parse(new TextDecoder().decode(error)).error === 'RepoNotFound')
					return { digest: EMPTY_DIGEST, records: [] };
			}
			if (response.status === 429 || response.status >= 500)
				throw new SpacesError('network', 'Writer unavailable.');
			if (repo === authority && [400, 401, 403, 404].includes(response.status)) throw blocked();
			throw invalid();
		}
		const bytes = await readBoundedStream(response.body, MAX_BYTES, signal);
		const result = await decodeRepo(
			bytes,
			{ did: repo, space },
			{
				...kem,
				headers: response.headers,
				repo,
				space: space as `at:space/${Did}/${string}.${string}.${string}/${string}`
			}
		);
		if (result.records.length > 1000) throw invalid();
		return result;
	}
	const owner = await snapshot(authority).catch((error) => {
		if (error instanceof SpacesError && error.code === 'invalid-snapshot') throw blocked();
		throw error;
	});
	const published = owner.records.find(
		(r) => r.collection === 'com.atproto.space.policy' && r.rkey === 'self'
	)?.record;
	const policy = published?.policy as Record<string, unknown> | undefined;
	if (
		published?.$type !== 'com.atproto.space.policy' ||
		policy?.$type !== 'com.atproto.memberspace.policy' ||
		(policy.publicRead !== undefined && policy.publicRead !== false) ||
		(policy.publicWrite !== undefined && policy.publicWrite !== false)
	)
		throw blocked();
	// A credential proves only read access. A writer's PDS can accept a write
	// after a downgrade, even if the authority refuses its notification.
	const member = owner.records.find(
		(r) => r.collection === 'com.atproto.memberspace.member' && r.rkey === did.replace(/%3A/g, ':')
	)?.record;
	if (
		did !== authority &&
		policy.publishMembers === true &&
		(member?.$type !== 'com.atproto.memberspace.member' || member.read !== true)
	)
		throw blocked();
	const writable = did === authority || (policy.publishMembers === true && member?.write === true);
	return {
		writable,
		owner,
		own: (first: boolean) => (did === authority ? Promise.resolve(owner) : snapshot(did, first)),
		async read(known: readonly Did[]) {
			const writers = await listWriters(async (cursor) => {
				const answer = await transport
					.xrpc(
						home.origin,
						LIST_WRITERS,
						{
							query: { space, limit: '100', ...(cursor ? { cursor } : {}) },
							headers: await credentialHeaders(credential, authority)
						},
						'repo-host'
					)
					.catch(failure);
				if (!answer.ok) {
					if ([401, 403, 404].includes(answer.status)) throw blocked();
					throw invalid();
				}
				return answer.data;
			});
			// A published policy requires an authority repo. Its absence is a detectable gap.
			if (!writers.has(authority)) throw invalid();
			const repos = new Map<Did, RepoSnapshot>();
			// An omitted writer can still have records. Read known writers directly even
			// after a repoRemoved hint. A missing repo is not an authenticated empty repo.
			const targets = new Set([authority, ...known, ...writers.keys(), did]);
			if (targets.size > MAX_WRITERS) throw invalid();
			for (const repo of targets) {
				const hint = writers.get(repo);
				const state =
					repo === authority
						? owner
						: await snapshot(repo, repo === did && !known.includes(repo) && !hint);
				if (
					hint &&
					(!state.revision ||
						state.revision < hint.rev ||
						(state.revision === hint.rev && state.digest !== hint.digest))
				)
					throw invalid();
				repos.set(repo, state);
			}
			return repos;
		},
		async write(row: RecordRow) {
			if (row.author !== did || row.space !== space) throw invalid();
			if (!writable)
				throw new SpacesError('permission-required', 'A published write grant is required.');
			const repo = createSpaceRepo(account);
			try {
				if (row.deleted) await repo.delete(space, row.collection, row.rkey);
				else if (row.cid) await repo.put(space, row.collection, row.rkey, row.value);
				else await repo.create(space, row.collection, row.value, row.rkey);
			} catch (error) {
				if (!isRefusal(error, 'already-exists')) failure(error);
			}
			return snapshot(did);
		}
	};
}

/** listWriters is an unsigned discovery index, not a proof of absence. Follow even short pages. */
export async function listWriters(page: (cursor?: string) => Promise<Record<string, unknown>>) {
	const writers = new Map<Did, { rev: string; digest: string }>();
	const seen = new Set<string>();
	const cursors = new Set<string>();
	let cursor: string | undefined;
	for (let i = 0; i < 10; i++) {
		const { repos, cursor: next } = await page(cursor);
		if (!Array.isArray(repos) || repos.length > 100) throw invalid();
		for (const row of repos) {
			if (!isDid(row?.repo) || !isTid(row.spaceRev) || seen.has(row.repo)) throw invalid();
			seen.add(row.repo);
			if (row.$type === 'com.atproto.space.defs#repoRemoved') continue;
			if (row.$type !== 'com.atproto.space.defs#repoWrite' || !isTid(row.repoRev)) throw invalid();
			writers.set(row.repo, { rev: row.repoRev, digest: commitDigest(row.data) });
		}
		if (next === undefined) return writers;
		if (typeof next !== 'string' || !next || !repos.length || cursors.has(next)) throw invalid();
		cursors.add(next);
		cursor = next;
	}
	throw invalid();
}
