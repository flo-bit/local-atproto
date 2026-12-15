import { createGroups, kemKey, pdsOrigin } from '@atmo-dev/groups';
import {
	AUTHORIZE_SPACE_SYNC,
	Transport,
	createSpaceRepo,
	credentialHeaders,
	exchangeSpaceCredential,
	isGroupsError,
	isRefusal,
	recordMacCheck
} from '@atmo-dev/groups/space';
import {
	COMMIT_MAC_PROFILE,
	encapsulate,
	formatMacRequest,
	verifySpaceToken,
	type VerifyCommitParams
} from '@atproto/space';
import type { Did } from '@atcute/lexicons';
import { isDid, isTid } from '@atcute/lexicons/syntax';
import { commitDigest, decodeRepo, EMPTY_DIGEST, readBoundedStream } from './remote.js';
import type { RecordRow, SpaceRow } from './storage.js';
import { delta } from './shared-delta.js';
import { SpacesError, type RepoSnapshot, type SpacesAuth } from './types.js';

const MiB = 1024 * 1024;
const invalid = () =>
	new SpacesError('invalid-snapshot', 'Incomplete or invalid shared repository.');
const blocked = () => new SpacesError('access-unconfirmed', 'Shared access could not be verified.');
const limit = () =>
	new SpacesError('resource-limit', 'The shared pass exceeded its resource budget.');
/** One budget across the initial pull and all reauthorizations and write read-backs. */
export const budget = () => ({ bytes: 64 * MiB, records: 100_000, requests: 2048 });
function failure(error: unknown): never {
	if (error instanceof SpacesError) throw error;
	if (isGroupsError(error, 'too-large')) throw limit();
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

type Hint = { rev: string; digest: string };
function matches(hint: Hint | null | undefined, state: { revision?: string; digest: string }) {
	return !!hint && hint.rev === state.revision && hint.digest === state.digest;
}

/** A short-lived credential and fresh KEM exchange per signed request. */
export async function authorize(
	row: SpaceRow,
	auth: SpacesAuth,
	signal: AbortSignal,
	guard: () => Promise<void>,
	remaining: ReturnType<typeof budget>
) {
	const { uri: space, authority } = row;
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
	const check = async () => {
		if (--remaining.requests < 0) throw limit();
		await guard();
		signal.throwIfAborted();
	};
	const fail = (error: unknown): never => {
		if (remaining.requests < 0) throw limit();
		return failure(error);
	};
	const account = {
		did,
		async handle(path: string, init: RequestInit) {
			await check();
			return handler(path, safe(init));
		}
	};
	const options = {
		cacheTtlMs: 0,
		dohUrl: null,
		async fetch(url: string | URL, init?: RequestInit) {
			await check();
			return send(url, safe(init));
		}
	};
	const transport = new Transport(options);
	const { identity } = createGroups(options);
	async function host(repo: Did) {
		const doc = await identity.resolveDid(repo).catch(fail);
		const origin = pdsOrigin(doc),
			key = kemKey(doc);
		if (doc.id !== repo || !origin || !key || !transport.allowedOrigin(origin, 'repo-host'))
			throw invalid();
		return { origin, key, doc };
	}
	const home = await host(authority);
	const credential = await exchangeSpaceCredential(transport, account, space, home.origin).catch(
		fail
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
	async function request(
		repo: Did,
		origin: string,
		method: string,
		query: Record<string, string>,
		headers: Record<string, string> = {}
	) {
		const url = new URL(`/xrpc/com.atproto.space.${method}`, origin);
		url.search = new URLSearchParams({ space, ...query }).toString();
		const response = await transport
			.send(
				url,
				{ headers: { ...(await credentialHeaders(credential, repo)), ...headers } },
				{ purpose: 'repo-host' }
			)
			.catch(fail);
		if (response.status === 429 || (response.status >= 500 && response.status !== 501))
			throw new SpacesError('network', 'Writer unavailable.');
		return response;
	}
	async function bytes(response: Response, max: number) {
		if (!response.body) throw invalid();
		const value = await readBoundedStream(
			response.body,
			Math.min(max, remaining.bytes),
			signal,
			true
		);
		remaining.bytes -= value.length;
		return value;
	}
	async function json(response: Response, max = MiB) {
		const raw = await bytes(response, max);
		try {
			const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
			if (value && typeof value === 'object' && !Array.isArray(value))
				return value as Record<string, unknown>;
		} catch {
			/* malformed answer */
		}
		throw invalid();
	}
	// Verify access independently of a cached authority checkpoint. Unpublished
	// membership means unknown write permission, never proof of a positive grant.
	async function published(collection: string, rkey: string) {
		const mac = await recordMacCheck(home.key);
		const response = await request(
			authority,
			home.origin,
			'getRecord',
			{ repo: authority, collection, rkey },
			{ 'accept-signature': mac.header }
		);
		if (!response.ok) throw blocked();
		const { uri, cid, value } = await json(response);
		if (
			uri !== `${space}/${authority}/${collection}/${rkey}` ||
			typeof cid !== 'string' ||
			!(await mac.verify({ uri, cid, value }, response.headers))
		)
			throw blocked();
		const record = value as Record<string, unknown>;
		if (record.$type !== collection) throw blocked();
		return record;
	}
	// A viewer can explicitly request just the authority's authenticated repo.
	// The credential proves access, not policy privacy or a right to contribute.
	let writable: boolean | undefined;
	if (row.joined?.authorityOnly) writable = false;
	else
		try {
			const { policy } = (await published('com.atproto.space.policy', 'self')) as {
				policy: Record<string, unknown>;
			};
			if (
				policy?.$type !== 'com.atproto.memberspace.policy' ||
				(policy.publicRead !== undefined && policy.publicRead !== false) ||
				(policy.publicWrite !== undefined && policy.publicWrite !== false) ||
				(policy.publishMembers !== undefined && typeof policy.publishMembers !== 'boolean')
			)
				throw blocked();
			if (did === authority) writable = true;
			else if (policy.publishMembers === true) {
				const member = await published('com.atproto.memberspace.member', did);
				if (
					member.read !== true ||
					(member.write !== undefined && typeof member.write !== 'boolean')
				)
					throw blocked();
				writable = member.write === true;
			}
		} catch (error) {
			if (error instanceof SpacesError && error.code !== 'invalid-snapshot') throw error;
			throw blocked();
		}
	async function directory() {
		return listWriters(async (cursor) => {
			const response = await request(authority, home.origin, 'listWriters', {
				limit: '100',
				...(cursor ? { cursor } : {})
			});
			if ([401, 403, 404].includes(response.status)) throw blocked();
			if (!response.ok) throw invalid();
			return json(response);
		});
	}
	async function snapshot(repo: Did, first = false): Promise<RepoSnapshot> {
		const { origin, key } = repo === authority ? home : await host(repo);
		async function signed(
			method: string,
			query: Record<string, string>,
			headers: Record<string, string> = {}
		) {
			const kem = await encapsulate(key as `did:key:${string}`);
			const response = await request(
				repo,
				origin,
				method,
				{ repo, ...query },
				{ ...headers, 'accept-signature': formatMacRequest(COMMIT_MAC_PROFILE, kem.keyShare) }
			);
			const proof: VerifyCommitParams = {
				...kem,
				headers: response.headers,
				repo,
				space: space as VerifyCommitParams['space']
			};
			return { response, proof };
		}
		const joined = row.joined;
		const base = joined!.writers[repo];
		if (base?.state && !joined!.refetch) {
			try {
				const result = await delta(base, async (cursor) => {
					const { response, proof } = await signed('listRepoOps', {
						since: base.revision,
						limit: '50',
						...(cursor ? { cursor } : {})
					});
					if (!response.ok) {
						await response.body?.cancel();
						throw invalid();
					}
					const body = await json(response, 8 * MiB);
					if (Array.isArray(body.ops) && (remaining.records -= body.ops.length) < 0) throw limit();
					return { body, proof };
				});
				if (result) return result;
			} catch (error) {
				if (error instanceof SpacesError && error.code !== 'invalid-snapshot') throw error;
			}
			// A log gap, changed head, invalid delta or unsupported method gets one
			// independent verified replacement, never a partial application or retry loop.
		}
		const { response, proof } = await signed(
			'getRepo',
			{},
			{ accept: 'application/vnd.dasl.star' }
		);
		if (!response.ok) {
			if ([401, 403].includes(response.status) && repo === authority) throw blocked();
			if (
				first &&
				[400, 404].includes(response.status) &&
				(await json(response, 4096)).error === 'RepoNotFound'
			)
				return { digest: EMPTY_DIGEST, records: [] };
			throw invalid();
		}
		const result = await decodeRepo(
			await bytes(response, 32 * MiB),
			{ did: repo, space },
			proof,
			remaining.records,
			signal
		);
		remaining.records -= result.records.length;
		return result;
	}
	return {
		writable,
		async authorityBlob(cid: string, size: number) {
			if (!row.joined?.authorityOnly) throw blocked();
			const response = await request(authority, home.origin, 'getBlob', { repo: authority, cid });
			if ([401, 403].includes(response.status)) throw blocked();
			if (!response.ok) throw new SpacesError('missing-blob', 'The shared blob is unavailable.');
			return bytes(response, size);
		},
		async own(first: boolean) {
			const state = await snapshot(did, first);
			if (state.revision) state.unconfirmed = !matches((await directory()).get(did), state);
			return state;
		},
		async read(known: readonly Did[]) {
			const joined = row.joined;
			if (joined?.authorityOnly) return new Map([[authority, await snapshot(authority)]]);
			const writers = await directory();
			if (!writers.get(authority)) throw invalid();
			const repos = new Map<Did, RepoSnapshot>();
			for (const repo of new Set([authority, ...known, ...writers.keys(), did])) {
				const hint = writers.get(repo),
					prior = joined!.writers[repo];
				if (repo !== did && hint === null) {
					if (prior) repos.set(repo, { withdrawn: true, digest: '', records: [] });
					continue;
				}
				// Never import a newer, unlisted head from a known contributor. A prior
				// exact match costs no writer request. An omission is not a deletion.
				if (repo !== did && (!hint || (prior?.state && !joined!.refetch && matches(hint, prior)))) {
					repos.set(repo, {
						digest: prior?.digest ?? '',
						retain: true,
						unconfirmed: false,
						records: []
					});
					continue;
				}
				const state = await snapshot(repo, repo === did && !prior && !hint);
				if (
					hint &&
					(!state.revision ||
						state.revision < hint.rev ||
						(state.revision === hint.rev && state.digest !== hint.digest))
				)
					throw invalid();
				const unconfirmed = !!state.revision && !matches(hint, state);
				repos.set(
					repo,
					unconfirmed && repo !== did
						? { digest: '', retain: true, unconfirmed, records: [] }
						: { ...state, unconfirmed }
				);
			}
			return repos;
		},
		async write(row: RecordRow, refused: () => Promise<void>) {
			if (row.author !== did || row.space !== space) throw invalid();
			if (writable === false)
				throw new SpacesError('permission-required', 'The member grant is read-only.');
			const repo = createSpaceRepo(account);
			try {
				if (row.deleted) await repo.delete(space, row.collection, row.rkey);
				else if (row.cid) await repo.put(space, row.collection, row.rkey, row.value);
				else await repo.create(space, row.collection, row.value, row.rkey);
			} catch (error) {
				if (!isRefusal(error, 'already-exists')) {
					// Only a definite rejection of the actual write clears its attempt.
					// Failure during read-back is ambiguous, not a refusal.
					if (isRefusal(error)) await refused();
					fail(error);
				}
			}
			const after = await snapshot(did);
			after.unconfirmed = !matches((await directory()).get(did), after);
			return after;
		}
	};
}

/** Discovery hints, not a proof of absence. Follow even short pages. */
export async function listWriters(page: (cursor?: string) => Promise<Record<string, unknown>>) {
	const writers = new Map<Did, Hint | null>(),
		seen = new Set<string>(),
		cursors = new Set<string>();
	let cursor: string | undefined;
	for (let i = 0; i < 100; i++) {
		const { repos, cursor: next } = await page(cursor);
		if (!Array.isArray(repos) || repos.length > 100) throw invalid();
		for (const row of repos) {
			if (!isDid(row?.repo) || !isTid(row.spaceRev) || seen.has(row.repo)) throw invalid();
			seen.add(row.repo);
			if (row.$type === 'com.atproto.space.defs#repoRemoved') {
				writers.set(row.repo, null);
				continue;
			}
			if (row.$type !== 'com.atproto.space.defs#repoWrite' || !isTid(row.repoRev)) throw invalid();
			writers.set(row.repo, { rev: row.repoRev, digest: commitDigest(row.data) });
		}
		if (next === undefined) return writers;
		if (typeof next !== 'string' || !next || !repos.length || cursors.has(next)) throw invalid();
		cursors.add(next);
		cursor = next;
	}
	throw limit();
}
