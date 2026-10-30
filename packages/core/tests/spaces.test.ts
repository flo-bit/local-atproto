import 'fake-indexeddb/auto';
import { Client } from '@atcute/client';
import { toBytes } from '@atcute/cbor';
import { createSync, toString as cidString } from '@atcute/cid';
import { sha256 } from '@noble/hashes/sha2.js';
import { afterEach, describe, expect, it } from 'vitest';
import { createAtcutePersonalConnection } from '../src/spaces.js';
import { openPersonalData, type PersonalData } from '../src/index.js';
import { ComExampleNote } from './fixtures/generated/index.js';
import { ALICE, SPACE_TYPE, note } from './personal-helpers.js';
import { databaseName } from './helpers.js';
import { archive, expected, REV } from './space-fixtures.js';

function pds() {
	const calls: Array<{ method: string; input?: Record<string, unknown>; params: URLSearchParams }> =
		[];
	const state = {
		exists: true,
		policy: { $type: 'com.atproto.personalspace.policy' } as Record<string, unknown>,
		members: [] as unknown[],
		memberCursor: undefined as string | undefined,
		unsupported: false,
		createRace: false,
		wrongSpace: false,
		wrongRepo: false,
		corrupt: false,
		creates: 0
	};
	const client = new Client({
		handler: async (path, init) => {
			const url = new URL(path, 'https://pds.example');
			const method = url.pathname.split('/').pop()!;
			const input =
				typeof init.body === 'string'
					? (JSON.parse(init.body) as Record<string, unknown>)
					: undefined;
			calls.push({ method, ...(input ? { input } : {}), params: url.searchParams });
			const json = (value: unknown, status = 200) =>
				new Response(JSON.stringify(value), {
					status,
					headers: { 'content-type': 'application/json' }
				});
			if (state.unsupported) return json({ error: 'XRPCNotSupported' }, 400);
			if (method === 'com.atproto.space.getSpace') {
				if (!state.exists) return json({ error: 'SpaceNotFound' }, 400);
				return json({
					uri: state.wrongSpace ? `${expected.space}-other` : expected.space,
					policy: state.policy
				});
			}
			if (method === 'com.atproto.space.createSpace') {
				state.exists = true;
				state.creates++;
				if (state.createRace) return json({ error: 'SpaceAlreadyExists' }, 400);
				state.policy = input!.policy as Record<string, unknown>;
				return json({ uri: expected.space });
			}
			if (method === 'com.atproto.memberspace.listMembers')
				return json({ members: state.members, cursor: state.memberCursor });
			if (method === 'com.atproto.space.getLatestCommit')
				return json({
					commit: {
						ver: 1,
						repo: state.wrongRepo ? 'did:plc:bob' : ALICE,
						space: expected.space,
						rev: REV,
						data: toBytes(sha256(new Uint8Array(2048)))
					}
				});
			if (method === 'com.atproto.space.getRepo') {
				const bytes = archive(
					[['com.example.note/one', note('from PDS')]],
					state.corrupt ? { data: toBytes(new Uint8Array(32)) } : {}
				);
				return new Response(bytes, { headers: { 'content-type': 'application/octet-stream' } });
			}
			if (method === 'com.atproto.space.putRecord')
				return json({
					uri: `${expected.space}/${ALICE}/${input?.collection}/${input?.rkey}`,
					cid: cidString(createSync(0x71, new Uint8Array([1])))
				});
			if (method === 'com.atproto.space.deleteRecord') return new Response(null, { status: 200 });
			return json({ error: 'UnknownMethod' }, 400);
		}
	});
	return {
		state,
		calls,
		client,
		connection: createAtcutePersonalConnection({ did: ALICE, client, spaceType: SPACE_TYPE })
	};
}
const instances: PersonalData[] = [];
afterEach(async () => {
	await Promise.all(instances.splice(0).map((d) => d.close()));
});
async function data() {
	const d = await openPersonalData({
		namespace: 'com.example.notes',
		spaceType: SPACE_TYPE,
		databaseName: databaseName('spaces'),
		broadcast: false,
		syncIntervalMs: 0
	});
	instances.push(d);
	return d;
}

describe('experimental atcute Spaces adapter', () => {
	it('uses owner OAuth methods and decodes a complete STAR snapshot', async () => {
		const mock = pds();
		const d = await data();
		await d.connect(mock.connection);
		await d.sync();
		expect(await d.collection(ComExampleNote.mainSchema).get('one')).toMatchObject({
			valid: true,
			pending: false,
			value: { text: 'from PDS' }
		});
		expect(mock.calls.map((c) => c.method)).toEqual([
			'com.atproto.space.getSpace',
			'com.atproto.space.getLatestCommit',
			'com.atproto.space.getRepo'
		]);
		for (const c of mock.calls.filter((c) => c.method !== 'com.atproto.space.getSpace')) {
			expect(c.params.get('repo')).toBe(ALICE);
			expect(c.params.get('space')).toBe(expected.space);
		}
	});
	it('creates the deterministic owner-only space, then verifies its policy before writing', async () => {
		const mock = pds();
		mock.state.exists = false;
		await mock.connection.ensureSpace({ create: true, signal: new AbortController().signal });
		expect(mock.state.creates).toBe(1);
		expect(mock.calls.find((c) => c.method.endsWith('.createSpace'))?.input).toEqual({
			spaceType: SPACE_TYPE,
			skey: 'main',
			policy: { $type: 'com.atproto.personalspace.policy' }
		});
		mock.state.exists = false;
		await expect(
			mock.connection.ensureSpace({ create: false, signal: new AbortController().signal })
		).rejects.toMatchObject({ code: 'space-missing' });
		expect(mock.state.creates).toBe(1);
	});
	it.each([
		{ $type: 'com.atproto.memberspace.policy', publicRead: true },
		{ $type: 'com.atproto.memberspace.policy', publicWrite: true },
		{ $type: 'com.atproto.memberspace.policy', publicRead: 'false' },
		{ $type: 'com.atproto.memberspace.policy', publicWrite: null },
		{ $type: 'com.atproto.managedspace.policy', managingApp: 'did:web:app.example' },
		{ $type: 'com.example.unknownPolicy' }
	])('refuses unsafe policy %j before any record or blob writes', async (policy) => {
		const mock = pds();
		mock.state.policy = policy;
		const d = await data();
		await d.connect(mock.connection);
		await d.collection(ComExampleNote.mainSchema).create({ title: '', text: 'private' });
		await expect(d.sync()).rejects.toMatchObject({ code: 'unsafe-space' });
		expect(
			mock.calls.some((c) => c.method.endsWith('.putRecord') || c.method.endsWith('.uploadBlob'))
		).toBe(false);
	});
	it.each([{}, { publicRead: false, publicWrite: false }])(
		'accepts a migrated private memberspace with an empty member list: %j',
		async (flags) => {
			const mock = pds();
			mock.state.policy = { $type: 'com.atproto.memberspace.policy', ...flags };
			await mock.connection.ensureSpace({ create: false, signal: new AbortController().signal });
			expect(mock.calls.map((c) => c.method)).toEqual([
				'com.atproto.space.getSpace',
				'com.atproto.memberspace.listMembers'
			]);
			expect(mock.calls[1]?.params.get('space')).toBe(expected.space);
			expect(mock.calls[1]?.params.get('limit')).toBe('1');
		}
	);
	it.each(['member', 'cursor'] as const)('refuses a shared memberspace (%s)', async (mode) => {
		const mock = pds();
		mock.state.policy = { $type: 'com.atproto.memberspace.policy' };
		if (mode === 'member') mock.state.members = [{ did: 'did:plc:bob', read: true, write: false }];
		else mock.state.memberCursor = 'more';
		const d = await data();
		await d.connect(mock.connection);
		await d.collection(ComExampleNote.mainSchema).create({ title: '', text: 'private' });
		await expect(d.sync()).rejects.toMatchObject({ code: 'unsafe-space' });
		expect(
			mock.calls.every((c) => c.method.endsWith('.getSpace') || c.method.endsWith('.listMembers'))
		).toBe(true);
	});
	it('rechecks the winning policy after a concurrent create', async () => {
		const mock = pds();
		mock.state.exists = false;
		mock.state.createRace = true;
		mock.state.policy = { $type: 'com.atproto.memberspace.policy', publicRead: true };
		await expect(
			mock.connection.ensureSpace({ create: true, signal: new AbortController().signal })
		).rejects.toMatchObject({ code: 'unsafe-space' });
		expect(mock.calls.map((c) => c.method)).toEqual([
			'com.atproto.space.getSpace',
			'com.atproto.space.createSpace',
			'com.atproto.space.getSpace'
		]);
	});
	it('refuses a policy describing another space', async () => {
		const mock = pds();
		mock.state.wrongSpace = true;
		await expect(
			mock.connection.ensureSpace({ create: false, signal: new AbortController().signal })
		).rejects.toMatchObject({ code: 'unsafe-space' });
	});
	it('keeps data pending on an unsupported PDS and never falls back to public writes', async () => {
		const mock = pds();
		mock.state.unsupported = true;
		const d = await data();
		const notes = d.collection(ComExampleNote.mainSchema);
		await notes.create({ title: '', text: 'private' }, { id: 'private' });
		await d.connect(mock.connection, { adoptAnonymous: true });
		await expect(d.sync()).rejects.toMatchObject({ code: 'unsupported' });
		expect(await notes.get('private')).toMatchObject({ pending: true });
		expect(mock.calls.map((c) => c.method)).toEqual(['com.atproto.space.getSpace']);
	});
	it('rejects wrong-account commits and corrupted archive digests without changing local data', async () => {
		for (const mode of ['wrongRepo', 'corrupt'] as const) {
			const mock = pds();
			mock.state[mode] = true;
			const d = await data();
			await d.connect(mock.connection);
			await expect(d.sync()).rejects.toMatchObject({ code: 'invalid-snapshot' });
			expect(await d.collection(ComExampleNote.mainSchema).list()).toEqual([]);
		}
	});
	it('enforces request-byte limits before dispatch and validates returned permissioned URIs', async () => {
		const mock = pds();
		await expect(
			mock.connection.putRecord({
				collection: 'com.example.note',
				rkey: 'one',
				record: note('x'.repeat(1_000_000)),
				signal: new AbortController().signal
			})
		).rejects.toMatchObject({ code: 'invalid-record' });
		expect(mock.calls).toHaveLength(0);
		await mock.connection.putRecord({
			collection: 'com.example.note',
			rkey: 'one',
			record: note('small'),
			signal: new AbortController().signal
		});
		expect(mock.calls[0]?.input).toMatchObject({
			repo: ALICE,
			space: expected.space,
			record: note('small')
		});
		expect(mock.calls[0]?.input).not.toHaveProperty('swapRecord');
	});
});
