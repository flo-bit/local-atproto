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
		shared: false,
		public: false,
		unsupported: false,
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
			if (method === 'com.atproto.simplespace.getSpace') {
				if (!state.exists) return json({ error: 'SpaceNotFound' }, 400);
				return json({
					uri: expected.space,
					readPolicy: {
						$type: `com.atproto.simplespace.defs#${state.public ? 'publicPolicy' : 'memberListPolicy'}`
					},
					writePolicy: { $type: 'com.atproto.simplespace.defs#memberListPolicy' },
					appAccess: { $type: 'com.atproto.simplespace.defs#open' }
				});
			}
			if (method === 'com.atproto.simplespace.createSpace') {
				state.exists = true;
				state.creates++;
				return json({ uri: expected.space });
			}
			if (method === 'com.atproto.simplespace.listMembers')
				return json({
					members: state.shared ? [{ did: 'did:plc:bob', read: true, write: true }] : []
				});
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
			'com.atproto.simplespace.getSpace',
			'com.atproto.simplespace.listMembers',
			'com.atproto.space.getLatestCommit',
			'com.atproto.space.getRepo'
		]);
		for (const c of mock.calls.filter((c) => c.method.startsWith('com.atproto.space.'))) {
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
			readPolicy: { $type: 'com.atproto.simplespace.defs#memberListPolicy' },
			writePolicy: { $type: 'com.atproto.simplespace.defs#memberListPolicy' },
			appAccess: { $type: 'com.atproto.simplespace.defs#open' }
		});
		mock.state.exists = false;
		await expect(
			mock.connection.ensureSpace({ create: false, signal: new AbortController().signal })
		).rejects.toMatchObject({ code: 'space-missing' });
		expect(mock.state.creates).toBe(1);
	});
	it('refuses public and shared spaces before any record or blob writes', async () => {
		for (const policy of ['public', 'shared'] as const) {
			const mock = pds();
			mock.state[policy] = true;
			const d = await data();
			await d.connect(mock.connection);
			await d.collection(ComExampleNote.mainSchema).create({ title: '', text: 'private' });
			await expect(d.sync()).rejects.toMatchObject({ code: 'unsafe-space' });
			expect(
				mock.calls.some((c) => c.method.endsWith('.putRecord') || c.method.endsWith('.uploadBlob'))
			).toBe(false);
		}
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
		expect(mock.calls.every((c) => c.method.startsWith('com.atproto.simplespace.'))).toBe(true);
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
