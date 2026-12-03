import 'fake-indexeddb/auto';
import { Client } from '@atcute/client';
import { toBytes } from '@atcute/cbor';
import { createSync, toString as cidString } from '@atcute/cid';
import { afterEach, describe, expect, it } from 'vitest';
import { createAtcutePersonalConnection } from '../src/spaces.js';
import { openPersonalData, type PersonalData } from '../src/index.js';
import { ComExampleNote } from './fixtures/generated/index.js';
import { ALICE, SPACE_TYPE, note } from './personal-helpers.js';
import { useDevice } from './helpers.js';
import { archive, expected, REV } from './space-fixtures.js';

function pds() {
	const calls: Array<{ method: string; input?: Record<string, unknown>; params: URLSearchParams }> =
		[];
	const state = {
		exists: true,
		policy: { $type: 'com.atproto.personalspace.policy' } as Record<string, unknown>,
		unsupported: false,
		createRace: false,
		wrongSpace: false,
		wrongRepo: false,
		corrupt: false,
		creates: 0,
		missingRepo: false,
		status: 200,
		rev: REV
	};
	const client = new Client({
		handler: async (path, init) => {
			const url = new URL(path, 'https://pds.example'),
				method = url.pathname.split('/').pop()!;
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
			if (state.status !== 200)
				return json({ error: 'Denied', message: 'secret server details' }, state.status);
			if (state.unsupported) return json({ error: 'XRPCNotSupported' }, 400);
			if (method === 'com.atproto.space.getSpace')
				return state.exists
					? json({
							uri: state.wrongSpace ? `${expected.space}-other` : expected.space,
							policy: state.policy
						})
					: json({ error: 'SpaceNotFound' }, 400);
			if (method === 'com.atproto.space.createSpace') {
				state.exists = true;
				state.creates++;
				if (state.createRace) return json({ error: 'SpaceAlreadyExists' }, 400);
				state.policy = input!.policy as Record<string, unknown>;
				return json({ uri: expected.space });
			}
			if (method === 'com.atproto.space.getLatestCommit')
				return state.missingRepo
					? json({ error: 'RepoNotFound' }, 400)
					: json({
							commit: {
								ver: 1,
								repo: state.wrongRepo ? 'did:plc:bob' : ALICE,
								space: expected.space,
								rev: state.rev,
								data: toBytes(new Uint8Array(32))
							}
						});
			if (method === 'com.atproto.space.getRepo')
				return new Response(
					archive([['com.example.note/one', note('from PDS')]], {
						rev: state.rev,
						...(state.corrupt ? { data: toBytes(new Uint8Array(32)) } : {})
					})
				);
			if (method === 'com.atproto.space.putRecord')
				return json({
					uri: `${expected.space}/${ALICE}/${input?.collection}/${input?.rkey}`,
					cid: cidString(createSync(0x71, new Uint8Array([1])))
				});
			if (method === 'com.atproto.space.deleteRecord') return new Response(null);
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
async function data(mock: ReturnType<typeof pds>) {
	useDevice();
	const d = await openPersonalData({ did: ALICE, spaceType: SPACE_TYPE });
	instances.push(d);
	await d.connect({ did: ALICE, client: mock.client });
	return d;
}
const signal = () => new AbortController().signal;

describe('internal personalspace transport', () => {
	it('uses only owner OAuth reads and verifies the full STAR repo', async () => {
		const mock = pds(),
			d = await data(mock);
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
		for (const c of mock.calls.slice(1)) {
			expect(c.params.get('repo')).toBe(ALICE);
			expect(c.params.get('space')).toBe(expected.space);
		}
	});
	it('creates only personalspace and verifies the resulting identity/policy', async () => {
		const mock = pds();
		mock.state.exists = false;
		await mock.connection.ensureSpace({ create: true, signal: signal() });
		expect(mock.calls.find((c) => c.method.endsWith('.createSpace'))?.input).toEqual({
			spaceType: SPACE_TYPE,
			skey: 'main',
			policy: { $type: 'com.atproto.personalspace.policy' }
		});
		mock.state.exists = false;
		await expect(
			mock.connection.ensureSpace({ create: false, signal: signal() })
		).rejects.toMatchObject({ code: 'space-missing' });
		expect(mock.state.creates).toBe(1);
	});
	it.each([
		{ $type: 'com.atproto.memberspace.policy' },
		{ $type: 'com.atproto.memberspace.policy', publicRead: false, publicWrite: false },
		{ $type: 'com.atproto.memberspace.policy', publicRead: true },
		{ $type: 'com.atproto.managedspace.policy', managingApp: 'did:web:app.example' },
		{ $type: 'com.example.unknownPolicy' }
	])('refuses every other policy without listing members or writing: %j', async (policy) => {
		const mock = pds();
		mock.state.policy = policy;
		const d = await data(mock);
		await d.collection(ComExampleNote.mainSchema).put('one', { title: '', text: 'private' });
		await expect(d.sync()).rejects.toMatchObject({ code: 'unsafe-space' });
		expect(mock.calls.map((c) => c.method)).toEqual(['com.atproto.space.getSpace']);
	});
	it('rechecks the winning policy after a concurrent create', async () => {
		const mock = pds();
		mock.state.exists = false;
		mock.state.createRace = true;
		mock.state.policy = { $type: 'com.atproto.memberspace.policy' };
		await expect(
			mock.connection.ensureSpace({ create: true, signal: signal() })
		).rejects.toMatchObject({ code: 'unsafe-space' });
		expect(mock.calls.map((c) => c.method)).toEqual([
			'com.atproto.space.getSpace',
			'com.atproto.space.createSpace',
			'com.atproto.space.getSpace'
		]);
	});
	it('rejects descriptions for another space', async () => {
		const mock = pds();
		mock.state.wrongSpace = true;
		await expect(
			mock.connection.ensureSpace({ create: false, signal: signal() })
		).rejects.toMatchObject({ code: 'unsafe-space' });
	});
	it('keeps pending work on unsupported PDSes and never falls back to public writes', async () => {
		const mock = pds();
		mock.state.unsupported = true;
		const d = await data(mock);
		await d.collection(ComExampleNote.mainSchema).put('one', { title: '', text: 'private' });
		await expect(d.sync()).rejects.toMatchObject({ code: 'unsupported' });
		expect(d.getSyncState().pendingCount).toBe(1);
		expect(mock.calls.map((c) => c.method)).toEqual(['com.atproto.space.getSpace']);
	});
	it.each(['wrongRepo', 'corrupt'] as const)(
		'rejects invalid snapshots without changing local data: %s',
		async (mode) => {
			const mock = pds();
			mock.state[mode] = true;
			const d = await data(mock);
			await expect(d.sync()).rejects.toMatchObject({ code: 'invalid-snapshot' });
			expect(await d.collection(ComExampleNote.mainSchema).list()).toEqual([]);
		}
	);
	it('retains the prior complete cache after a corrupt refresh', async () => {
		const mock = pds(),
			d = await data(mock);
		await d.sync();
		const before = await d.collection(ComExampleNote.mainSchema).get('one');
		mock.state.corrupt = true;
		mock.state.rev = '3jzfcijpj2z2b';
		await expect(d.sync()).rejects.toMatchObject({ code: 'invalid-snapshot' });
		expect(await d.collection(ComExampleNote.mainSchema).get('one')).toEqual(before);
	});
	it('distinguishes empty repos from missing spaces', async () => {
		const mock = pds();
		mock.state.missingRepo = true;
		expect(await mock.connection.getRevision(signal())).toBeNull();
		mock.state.exists = false;
		await expect(mock.connection.getRevision(signal())).rejects.toMatchObject({
			code: 'space-missing'
		});
	});
	it.each([401, 403])('maps missing permissions to safe auth errors (%s)', async (status) => {
		const mock = pds();
		mock.state.status = status;
		await expect(
			mock.connection.ensureSpace({ create: false, signal: signal() })
		).rejects.toMatchObject({ code: 'auth-required' });
	});
	it('enforces JSON byte limits before dispatch and checks permissioned write URIs', async () => {
		const mock = pds();
		await expect(
			mock.connection.putRecord({
				collection: 'com.example.note',
				rkey: 'one',
				record: note('x'.repeat(1_000_000)),
				signal: signal()
			})
		).rejects.toMatchObject({ code: 'invalid-record' });
		expect(mock.calls).toHaveLength(0);
		await mock.connection.putRecord({
			collection: 'com.example.note',
			rkey: 'one',
			record: note('small'),
			signal: signal()
		});
		expect(mock.calls[0]?.input).toMatchObject({ repo: ALICE, space: expected.space });
		expect(mock.calls[0]?.input).not.toHaveProperty('swapRecord');
	});
});
