/**
 * An in-memory server speaking the `com.atproto.space.*` wire of `@atproto/space` 0.1.0, for
 * tests. Archives are written by the reference `writeRepoStar`, digests by `RepoCommit`.
 * It counts requests per method. It is not a PDS: no OAuth, no scope checks, no lexicons.
 */
import { create as createCid, toString as cidString } from '@atcute/cid';
import { Client } from '@atcute/client';
import type { Did, Nsid } from '@atcute/lexicons';
import * as TID from '@atcute/tid';
import { encode } from '@atproto/lex-cbor';
import { cidForCbor, parseCid, type LexValue } from '@atproto/lex-data';
import { encodeLexBytes, jsonToLex } from '@atproto/lex-json';
import { RepoCommit, writeRepoStar } from '@atproto/space';

interface StoredRecord {
	bytes: Uint8Array;
	cid: string;
	value: Record<string, unknown>;
}
interface Repo {
	records: Map<string, StoredRecord>;
	/** Bumped on every commit. 0 = never written. */
	revision: number;
}
interface Space {
	policy: Record<string, unknown>;
	members: Map<string, { read: boolean; write: boolean }>;
	repos: Map<string, Repo>;
}
export interface MockPdsOptions {
	/** Page size cap of `listSpaces`. The real limit is 100. */
	listLimit?: number;
}
const json = (data: unknown, status = 200, headers: Record<string, string> = {}) =>
	new Response(JSON.stringify(data), {
		status,
		headers: { 'content-type': 'application/json', ...headers }
	});
const failure = (error: string, status = 400, headers: Record<string, string> = {}) =>
	json({ error, message: error }, status, headers);
const blobLinks = (value: unknown, into: Array<{ cid: string; mimeType: string }> = []) => {
	if (value && typeof value === 'object') {
		const v = value as Record<string, unknown>;
		if (v.$type === 'blob' && v.ref && typeof (v.ref as Record<string, unknown>).$link === 'string')
			into.push({ cid: (v.ref as { $link: string }).$link, mimeType: String(v.mimeType) });
		else for (const child of Object.values(v)) blobLinks(child, into);
	}
	return into;
};

export class MockPds {
	readonly spaces = new Map<string, Space>();
	readonly blobs = new Map<string, { bytes: Uint8Array; mimeType: string }>();
	/** Requests received, by method NSID. */
	readonly requests: Record<string, number> = {};
	/** Every request in order, as `method` strings. */
	readonly log: string[] = [];
	/** `false`: every request fails like a dropped connection. */
	online = true;
	/** `false`: every request is answered 401. */
	authorized = true;
	/** Answer the next N requests with 429. */
	rateLimit = 0;
	/** Blob uploads left before `uploadBlob` answers 429 (the real limit is 1,000 a day). */
	uploadLimit = Infinity;
	/** Return a response to answer a request yourself, e.g. to inject one failure. */
	intercept:
		| ((
				method: string,
				input: Record<string, unknown>
		  ) => Response | undefined | Promise<Response | undefined>)
		| undefined = undefined;
	/** The MIME type the server stores for an upload. Default: the declared one. */
	detectMimeType: ((declared: string) => string) | undefined = undefined;
	#clock = 0;
	#limit: number;
	constructor(options: MockPdsOptions = {}) {
		this.#limit = options.listLimit ?? 100;
	}
	get total() {
		return this.log.length;
	}
	/** Forget the request counts. */
	reset() {
		this.log.length = 0;
		for (const key of Object.keys(this.requests)) delete this.requests[key];
	}
	uri(did: string, spaceType: string, key: string) {
		return `at:space/${did}/${spaceType}/${key}`;
	}
	#repo(space: Space, did: string) {
		let repo = space.repos.get(did);
		if (!repo) space.repos.set(did, (repo = { records: new Map(), revision: 0 }));
		return repo;
	}
	#commit(uri: string, did: string, repo: Repo) {
		const commit = RepoCommit.fromRecords(
			[...repo.records].map(([path, record]) => {
				const [collection, rkey] = path.split('/') as [string, string];
				return { collection: collection as never, rkey: rkey as never, cid: parseCid(record.cid) };
			})
		);
		return commit.toCommit({
			space: uri as never,
			repo: did as never,
			rev: TID.create(1_700_000_000_000_000 + repo.revision, 1) as never
		});
	}

	// ---- direct access, as "another device" or for assertions ----
	createSpace(did: string, spaceType: string, key: string, policy?: Record<string, unknown>) {
		const uri = this.uri(did, spaceType, key);
		this.spaces.set(uri, {
			policy: policy ?? { $type: 'com.atproto.memberspace.policy' },
			members: new Map(),
			repos: new Map()
		});
		return uri;
	}
	deleteSpace(uri: string) {
		this.spaces.delete(uri);
	}
	async put(
		uri: string,
		did: string,
		collection: string,
		rkey: string,
		value: Record<string, unknown>
	) {
		const space = this.spaces.get(uri);
		if (!space) throw new Error(`No such space: ${uri}`);
		const repo = this.#repo(space, did);
		const bytes = encode(jsonToLex(value as never) as LexValue);
		const cid = (await cidForCbor(bytes)).toString();
		repo.records.set(`${collection}/${rkey}`, { bytes, cid, value: structuredClone(value) });
		repo.revision = ++this.#clock;
		return cid;
	}
	remove(uri: string, did: string, collection: string, rkey: string) {
		const repo = this.spaces.get(uri)?.repos.get(did);
		if (repo?.records.delete(`${collection}/${rkey}`)) repo.revision = ++this.#clock;
	}
	get(uri: string, did: string, collection: string, rkey: string) {
		return this.spaces.get(uri)?.repos.get(did)?.records.get(`${collection}/${rkey}`)?.value;
	}
	records(uri: string, did: string) {
		return [...(this.spaces.get(uri)?.repos.get(did)?.records ?? [])].map(([path, record]) => ({
			path,
			value: record.value
		}));
	}
	async addBlob(blob: Blob) {
		const bytes = new Uint8Array(await blob.arrayBuffer());
		const cid = cidString(await createCid(0x55, bytes));
		this.blobs.set(cid, { bytes, mimeType: blob.type });
		return { $type: 'blob' as const, ref: { $link: cid }, mimeType: blob.type, size: bytes.length };
	}

	/** An authenticated atcute client for `did`. */
	client(did: Did): Client {
		return new Client({
			handler: (path, init) => {
				init.signal?.throwIfAborted();
				return this.fetch(did, {
					url: path,
					body: init.body as string | Blob | null | undefined
				});
			}
		});
	}
	/**
	 * Answer one XRPC request as `did`. For harnesses that route real HTTP to the mock, such
	 * as a browser test intercepting requests. Throws like `fetch` while `online` is false.
	 */
	async fetch(
		did: string,
		request: {
			url: string;
			body?: string | Blob | Uint8Array | null | undefined;
			contentType?: string;
		}
	): Promise<Response> {
		const url = new URL(request.url, 'https://pds.test');
		const method = url.pathname.replace('/xrpc/', '');
		this.log.push(method);
		this.requests[method] = (this.requests[method] ?? 0) + 1;
		if (!this.online) throw new TypeError('Failed to fetch');
		if (this.rateLimit > 0) {
			this.rateLimit--;
			return failure('RateLimitExceeded', 429);
		}
		if (!this.authorized) return failure('InvalidToken', 401);
		const params = Object.fromEntries(url.searchParams);
		const { body } = request;
		let input: Record<string, unknown> = {};
		let blob: Blob | undefined;
		if (method === 'com.atproto.repo.uploadBlob')
			blob =
				body instanceof Blob
					? body
					: new Blob([(body ?? '') as BlobPart], { type: request.contentType ?? '' });
		else if (typeof body === 'string' && body) input = JSON.parse(body) as Record<string, unknown>;
		else if (body instanceof Uint8Array && body.length)
			input = JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
		const answered = await this.intercept?.(method, { ...params, ...input });
		if (answered) return answered;
		return this.#handle(did, method, params, input, blob);
	}
	async #handle(
		did: string,
		method: string,
		params: Record<string, string>,
		input: Record<string, unknown>,
		blob: Blob | undefined
	): Promise<Response> {
		const uri = (params.space ?? input.space) as string | undefined;
		const space = uri === undefined ? undefined : this.spaces.get(uri);
		const owner = uri?.split('/')[1];
		switch (method) {
			case 'com.atproto.space.listSpaces': {
				const limit = Math.min(Number(params.limit ?? 50), this.#limit);
				const all = [...this.spaces.keys()]
					.filter((u) => {
						const [, authority, type] = u.split('/');
						return (
							(!params.spaceDid || authority === params.spaceDid) &&
							(!params.spaceType || type === params.spaceType) &&
							(authority === did || this.spaces.get(u)!.repos.has(did))
						);
					})
					.sort()
					.filter((u) => !params.cursor || u > params.cursor)
					.slice(0, limit);
				return json({
					// As the PDS does: a full page always has a cursor, even when it was the last.
					...(all.length < limit ? {} : { cursor: all.at(-1) }),
					spaces: all.map((u) => {
						const repo = this.spaces.get(u)!.repos.get(did);
						if (!repo?.revision) return { space: u };
						const commit = this.#commit(u, did, repo);
						return { space: u, repoRev: commit.rev, data: encodeLexBytes(commit.data) };
					})
				});
			}
			case 'com.atproto.space.createSpace': {
				const created = this.uri(did, input.spaceType as string, input.skey as string);
				if (this.spaces.has(created)) return failure('SpaceAlreadyExists');
				this.createSpace(
					did,
					input.spaceType as string,
					input.skey as string,
					input.policy as never
				);
				return json({ space: created });
			}
			case 'com.atproto.space.getSpace':
				if (!space) return failure('SpaceNotFound');
				if (owner !== did) return failure('NotAuthorized');
				return json({ space: uri, policy: space.policy });
			case 'com.atproto.space.deleteSpace':
				if (!space) return failure('SpaceNotFound');
				if (owner !== did) return failure('NotAuthorized');
				this.spaces.delete(uri!);
				return new Response(null, { status: 200 });
			case 'com.atproto.space.getLatestCommit': {
				const repo = space?.repos.get(params.repo!);
				if (params.repo !== did || !repo?.revision) return failure('RepoNotFound');
				const commit = this.#commit(uri!, did, repo);
				return json({ commit: { ...commit, data: encodeLexBytes(commit.data) } });
			}
			case 'com.atproto.space.getRepo': {
				const repo = space?.repos.get(params.repo!);
				if (params.repo !== did || !repo?.revision) return failure('RepoNotFound');
				const sorted = [...repo.records].sort(([a], [b]) => (a < b ? -1 : 1));
				const chunks: Uint8Array[] = [];
				for await (const chunk of writeRepoStar(
					this.#commit(uri!, did, repo),
					sorted.map(([path, record]) => {
						const [collection, rkey] = path.split('/') as [string, string];
						return { collection: collection as never, rkey: rkey as never, bytes: record.bytes };
					})
				))
					chunks.push(chunk);
				return new Response(new Blob(chunks as BlobPart[]), {
					headers: { 'content-type': 'application/vnd.dasl.star' }
				});
			}
			case 'com.atproto.space.putRecord': {
				if (!space) return failure('SpaceNotFound');
				if (input.repo !== did) return failure('Forbidden', 403);
				if (new TextEncoder().encode(JSON.stringify(input)).length > 1_000_000)
					return failure('PayloadTooLarge', 413);
				const collection = input.collection as string;
				if (
					collection === 'com.atproto.space.policy' ||
					collection === 'com.atproto.memberspace.member'
				)
					return failure('InvalidRequest');
				for (const link of blobLinks(input.record)) {
					const stored = this.blobs.get(link.cid);
					if (!stored) return failure('BlobNotFound');
					if (stored.mimeType !== link.mimeType) return failure('InvalidMimeType');
				}
				const cid = await this.put(
					uri!,
					did,
					collection,
					input.rkey as string,
					input.record as never
				);
				return json({
					uri: `${uri}/${did}/${collection}/${input.rkey as string}`,
					cid,
					validationStatus: 'unknown'
				});
			}
			case 'com.atproto.space.applyWrites': {
				if (!space) return failure('SpaceNotFound');
				if (input.repo !== did) return failure('Forbidden', 403);
				const writes = input.writes as Array<Record<string, unknown>>;
				if (writes.length > 200) return failure('InvalidRequest');
				// All or nothing, as one commit: check everything before applying anything.
				const repo = this.#repo(space, did);
				const present = new Set(repo.records.keys());
				for (const write of writes) {
					const path = `${write.collection as string}/${write.rkey as string}`;
					const action = String(write.$type).split('#')[1];
					if (action === 'create' && present.has(path)) return failure('RecordAlreadyExists');
					if (action !== 'create' && !present.has(path)) return failure('RecordNotFound');
					if (action === 'delete') present.delete(path);
					else {
						present.add(path);
						for (const link of blobLinks(write.value)) {
							const stored = this.blobs.get(link.cid);
							if (!stored) return failure('BlobNotFound');
							if (stored.mimeType !== link.mimeType) return failure('InvalidMimeType');
						}
					}
				}
				const results: unknown[] = [];
				const clock = this.#clock;
				for (const write of writes) {
					const collection = write.collection as string,
						rkey = write.rkey as string;
					const action = String(write.$type).split('#')[1];
					if (action === 'delete') {
						this.remove(uri!, did, collection, rkey);
						results.push({ $type: 'com.atproto.space.applyWrites#deleteResult' });
					} else {
						const cid = await this.put(uri!, did, collection, rkey, write.value as never);
						results.push({
							$type: `com.atproto.space.applyWrites#${action}Result`,
							uri: `${uri}/${did}/${collection}/${rkey}`,
							cid
						});
					}
				}
				// One commit, one revision.
				this.#clock = clock + 1;
				repo.revision = this.#clock;
				return json({ results });
			}
			case 'com.atproto.space.deleteRecord':
				if (!space) return failure('SpaceNotFound');
				this.remove(uri!, did, input.collection as string, input.rkey as string);
				return json({});
			case 'com.atproto.repo.uploadBlob': {
				if (!blob) return failure('InvalidRequest');
				const bytes = new Uint8Array(await blob.arrayBuffer());
				const cid = cidString(await createCid(0x55, bytes));
				if (this.uploadLimit <= 0)
					return failure('RateLimitExceeded', 429, { 'retry-after': '3600' });
				this.uploadLimit--;
				const mimeType = this.detectMimeType?.(blob.type) ?? blob.type;
				this.blobs.set(cid, { bytes, mimeType });
				return json({
					blob: { $type: 'blob', ref: { $link: cid }, mimeType, size: bytes.length }
				});
			}
			case 'com.atproto.space.getBlob': {
				if (!space) return failure('SpaceNotFound');
				const repo = space.repos.get(params.repo!);
				if (params.repo !== did || !repo) return failure('RepoNotFound');
				const referenced = [...repo.records.values()].some((record) =>
					blobLinks(record.value).some((link) => link.cid === params.cid)
				);
				const stored = this.blobs.get(params.cid!);
				if (!referenced || !stored) return failure('BlobNotFound');
				return new Response(new Blob([stored.bytes as BlobPart]), {
					headers: { 'content-type': stored.mimeType }
				});
			}
			case 'com.atproto.memberspace.listMembers':
				if (!space) return failure('SpaceNotFound');
				if (owner !== did) return failure('NotAuthorized');
				return json({
					members: [...space.members].map(([member, access]) => ({ did: member, ...access }))
				});
			case 'com.atproto.memberspace.putMembers':
				if (!space) return failure('SpaceNotFound');
				if (owner !== did) return failure('NotAuthorized');
				for (const member of input.members as Array<{ did: string; read: boolean; write: boolean }>)
					space.members.set(member.did, { read: member.read, write: member.write });
				return new Response(null, { status: 200 });
			case 'com.atproto.memberspace.removeMembers':
				if (!space) return failure('SpaceNotFound');
				if (owner !== did) return failure('NotAuthorized');
				for (const member of input.dids as string[]) space.members.delete(member);
				return new Response(null, { status: 200 });
		}
		return failure('MethodNotImplemented', 501);
	}
}
export type { Did, Nsid };
