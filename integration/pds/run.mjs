// Runs local-atproto against the released reference PDS (@atproto/pds via @atproto/dev-env),
// in this process, on free local ports, with throwaway accounts. Nothing leaves the machine.
//
// Evidence this gives: the real server's com.atproto.space.* handlers, STAR archives, commit
// digests, blob attachment and member lists; and, in the "grants" steps, the server's own
// permission checks against the scopes `spaceScopes()` builds.
// Evidence it does NOT give: a real OAuth flow. Most steps use the test accounts' session
// tokens, which carry no scopes. The "grants" steps replace only the server's token
// verification (as the PDS's own test suite does) and say which scopes the token carries:
// no consent screen, no token issuance, no DPoP, no lexicon resolution.
import assert from 'node:assert/strict';
import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { Client } from '@atcute/client';
import * as v from '@atcute/lexicons/validations';
import { TestNetworkNoAppView } from '@atproto/dev-env';
import { SpacePermission } from '@atproto/oauth-scopes';
import { openSpaces, spaceScopes } from 'local-atproto';

const SPACE_TYPE = 'com.example.page';
const NOTE = 'com.example.note';
// What `@atcute/lex-cli` generates for a record lexicon with `title`, `text` and an optional image blob.
const schema = v.record(
	v.string(),
	v.object({
		$type: v.literal(NOTE),
		title: v.string(),
		text: v.string(),
		image: v.optional(v.blob())
	})
);
const results = [];
const step = async (name, run) => {
	try {
		await run();
		results.push(['ok', name]);
		console.log(`ok   ${name}`);
	} catch (error) {
		results.push(['FAIL', name]);
		console.log(`FAIL ${name}\n     ${error?.stack ?? error}`);
	}
};

const network = await TestNetworkNoAppView.create({ dbPostgresSchema: 'local_atproto' });
const pds = network.pds;
const counts = {};
let log = [];
async function account(name) {
	const res = await fetch(`${pds.url}/xrpc/com.atproto.server.createAccount`, {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({
			handle: `${name}.test`,
			email: `${name}@test.com`,
			password: 'local-only'
		})
	});
	assert.equal(res.status, 200, await res.clone().text());
	const { did, accessJwt } = await res.json();
	const client = new Client({
		handler: async (pathname, init) => {
			const method = pathname.split('?')[0].replace('/xrpc/', '');
			counts[method] = (counts[method] ?? 0) + 1;
			log.push(method);
			const headers = new Headers(init.headers);
			headers.set('authorization', `Bearer ${accessJwt}`);
			return fetch(new URL(pathname, pds.url), { ...init, headers });
		}
	});
	return { did, client, accessJwt };
}
const devices = new Map();
async function open(device, user) {
	if (!devices.has(device)) devices.set(device, new IDBFactory());
	globalThis.indexedDB = devices.get(device);
	const data = await openSpaces({
		did: user.did,
		spaceType: SPACE_TYPE,
		syncDelay: 3_600_000,
		syncInterval: 3_600_000
	});
	await data.connect(user);
	await data.sync();
	return data;
}
const note = (text) => ({ title: text, text });
const reset = () => {
	log = [];
	for (const key of Object.keys(counts)) delete counts[key];
};
const xrpc = async (user, method, params) => {
	const res = await user.client.get(method, { params, as: 'json' });
	return res;
};

const opened = [];
try {
	const alice = await account('alice');
	const bob = await account('bob');
	const a = await open('a', alice);
	opened.push(a);
	const an = a.collection(schema);
	const uri = (key) => a.spaceUri(key);
	const png = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])], {
		type: 'image/png'
	});
	let image;

	await step(
		'creates member-list spaces with records and a blob on the reference PDS',
		async () => {
			image = await a.blobs.add(png);
			await a.batch([
				{ type: 'create-space', key: 'page-1' },
				an.putOp('page-1', 'self', { ...note('First'), image }),
				{ type: 'create-space', key: 'page-2' },
				an.putOp('page-2', 'self', note('Second')),
				{ type: 'create-space', key: 'page-3' }
			]);
			await a.sync();
			assert.deepEqual(a.getSyncState().pendingCount, 0);
			assert.deepEqual(
				(await a.spaces()).map((s) => [s.key, s.state]),
				[
					['page-1', 'synced'],
					['page-2', 'synced'],
					['page-3', 'synced']
				]
			);
			const space = await xrpc(alice, 'com.atproto.space.getSpace', { space: uri('page-1') });
			assert.equal(space.ok, true);
			assert.equal(space.data.policy.$type, 'com.atproto.memberspace.policy');
			const members = await xrpc(alice, 'com.atproto.memberspace.listMembers', {
				space: uri('page-1')
			});
			assert.deepEqual(members.data.members, []);
			const record = await xrpc(alice, 'com.atproto.space.getRecord', {
				space: uri('page-1'),
				repo: alice.did,
				collection: NOTE,
				rkey: 'self'
			});
			assert.equal(record.data.value.text, 'First');
			assert.equal(record.data.cid, (await an.get('page-1', 'self')).cid);
		}
	);

	await step(
		'an idle pass is one listSpaces request: locally computed digests match the server',
		async () => {
			reset();
			await a.sync();
			assert.deepEqual(log, ['com.atproto.space.listSpaces']);
		}
	);

	let b, bn;
	await step(
		'a second device downloads only through listSpaces + getRepo, and verifies the archives',
		async () => {
			reset();
			b = await open('b', alice);
			opened.push(b);
			bn = b.collection(schema);
			// A new device checks each space's policy once; page-3 has nothing to download.
			assert.deepEqual(counts, {
				'com.atproto.space.listSpaces': 1,
				'com.atproto.space.getSpace': 3,
				'com.atproto.space.getRepo': 2
			});
			assert.deepEqual(
				(await bn.list()).map((e) => [e.key, e.value.text, e.pending]),
				[
					['page-1', 'First', false],
					['page-2', 'Second', false]
				]
			);
			reset();
			await b.sync();
			assert.deepEqual(log, ['com.atproto.space.listSpaces']);
		}
	);

	await step('a blob comes back byte-identical through com.atproto.space.getBlob', async () => {
		const ref = (await bn.get('page-1', 'self')).value.image;
		const blob = await b.blobs.get(ref, { space: 'page-1' });
		assert.deepEqual(
			new Uint8Array(await blob.arrayBuffer()),
			new Uint8Array(await png.arrayBuffer())
		);
	});

	await step('only the changed space is fetched', async () => {
		await an.put('page-2', 'self', note('Second, edited'));
		reset();
		await a.sync();
		// The space is asked again right before the write, not taken from the listing.
		assert.deepEqual(log, [
			'com.atproto.space.listSpaces',
			'com.atproto.space.getLatestCommit',
			'com.atproto.space.putRecord'
		]);
		reset();
		await b.sync();
		assert.deepEqual(log, ['com.atproto.space.listSpaces', 'com.atproto.space.getRepo']);
		assert.equal((await bn.get('page-2', 'self')).value.text, 'Second, edited');
	});

	await step(
		'two devices editing one record: server version wins, local version is a conflict copy',
		async () => {
			await an.put('page-1', 'self', { ...note('From A'), image });
			await bn.put('page-1', 'self', { ...note('From B'), image });
			await a.sync();
			await b.sync();
			assert.equal((await bn.get('page-1', 'self')).value.text, 'From A');
			const copies = await b.conflicts.list();
			assert.equal(copies.length, 1);
			assert.equal(copies[0].kind, 'update');
			assert.equal(copies[0].local.text, 'From B');
			assert.equal(copies[0].remote.text, 'From A');
			await b.conflicts.resolve(copies[0].id);
		}
	);

	await step('record delete and space delete reach the server and the other device', async () => {
		await an.put('page-2', 'extra', note('extra'));
		await a.sync();
		await an.delete('page-2', 'extra');
		await a.deleteSpace('page-3');
		await a.sync();
		const gone = await xrpc(alice, 'com.atproto.space.getSpace', { space: uri('page-3') });
		assert.equal(gone.ok, false);
		assert.equal(gone.data.error, 'SpaceNotFound');
		await b.sync();
		assert.deepEqual(
			(await b.spaces()).map((s) => s.key),
			['page-1', 'page-2']
		);
		assert.deepEqual(
			(await bn.list({ space: 'page-2' })).map((e) => e.rkey),
			['self']
		);
		reset();
		await a.sync();
		await b.sync();
		assert.deepEqual(log, ['com.atproto.space.listSpaces', 'com.atproto.space.listSpaces']);
	});

	await step('a deleted key can be created again', async () => {
		await a.batch([
			{ type: 'create-space', key: 'page-3' },
			an.putOp('page-3', 'self', note('Reborn'))
		]);
		await a.sync();
		assert.equal((await a.getSpace('page-3')).state, 'synced');
		await b.sync();
		assert.equal((await bn.get('page-3', 'self')).value.text, 'Reborn');
	});

	await step('nothing is readable from public endpoints or by another account', async () => {
		const publicRecords = await fetch(
			`${pds.url}/xrpc/com.atproto.repo.listRecords?repo=${alice.did}&collection=${NOTE}`
		).then((r) => r.json());
		assert.deepEqual(publicRecords.records ?? [], []);
		const publicBlob = await fetch(
			`${pds.url}/xrpc/com.atproto.sync.getBlob?did=${alice.did}&cid=${image.ref.$link}`
		);
		assert.notEqual(publicBlob.status, 200);
		const anonymous = await fetch(
			`${pds.url}/xrpc/com.atproto.space.getRepo?space=${encodeURIComponent(uri('page-1'))}&repo=${alice.did}`
		);
		assert.notEqual(anonymous.status, 200);
		const other = await bob.client.get('com.atproto.space.getRepo', {
			params: { space: uri('page-1'), repo: alice.did },
			as: 'bytes'
		});
		assert.equal(other.ok, false);
		const listed = await xrpc(bob, 'com.atproto.space.listSpaces', { spaceDid: alice.did });
		assert.deepEqual(listed.data.spaces, []);
	});

	await step('members: list, add and remove on a space that already has content', async () => {
		const members = a.members('page-1');
		assert.deepEqual(await members.list(), []);
		await members.put([{ did: bob.did, read: true, write: false }]);
		assert.deepEqual(await members.list(), [{ did: bob.did, read: true, write: false }]);
		// Adding a member did not disturb the owner's records or their digest.
		reset();
		await a.sync();
		assert.deepEqual(log, ['com.atproto.space.listSpaces']);
		await members.remove([bob.did]);
		assert.deepEqual(await members.list(), []);
	});

	await step('a write goes out on its own, touching only its space (push pass)', async () => {
		globalThis.indexedDB = devices.get('a');
		const live = await openSpaces({
			did: alice.did,
			spaceType: SPACE_TYPE,
			syncDelay: 20,
			syncInterval: 3_600_000
		});
		opened.push(live);
		await live.connect(alice);
		const settled = async () => {
			const start = Date.now();
			while (live.getSyncState().pendingCount || live.getSyncState().status !== 'idle') {
				assert.ok(Date.now() - start < 10_000, JSON.stringify(live.getSyncState()));
				await new Promise((resolve) => setTimeout(resolve, 10));
			}
		};
		await new Promise((resolve) => setTimeout(resolve, 200));
		await settled();
		const notes = live.collection(schema);
		// A space with no record yet: the account has no repo in it.
		await live.createSpace({ key: 'page-4' });
		await settled();
		reset();
		await notes.put('page-4', 'self', note('first record'));
		await settled();
		assert.deepEqual(log, ['com.atproto.space.getLatestCommit', 'com.atproto.space.putRecord']);
		reset();
		await notes.put('page-4', 'self', note('second version'));
		await settled();
		assert.deepEqual(log, ['com.atproto.space.getLatestCommit', 'com.atproto.space.putRecord']);
		assert.equal(live.getSyncState().errorSpaces, 0);
		reset();
		await live.sync();
		assert.deepEqual(log, ['com.atproto.space.listSpaces']);
		await live.close();
	});

	await step('several pending writes in one space are one applyWrites commit', async () => {
		await a.batch([
			an.putOp('page-2', 'b1', note('batch 1')),
			an.putOp('page-2', 'b2', note('batch 2')),
			an.putOp('page-2', 'self', note('Second, edited again'))
		]);
		reset();
		await a.sync();
		assert.deepEqual(log, [
			'com.atproto.space.listSpaces',
			'com.atproto.space.getLatestCommit',
			'com.atproto.space.applyWrites'
		]);
		await a.batch([an.deleteOp('page-2', 'b1'), an.deleteOp('page-2', 'b2')]);
		await a.sync();
		// The digest computed for the batch equals the server's.
		reset();
		await a.sync();
		assert.deepEqual(log, ['com.atproto.space.listSpaces']);
		await b.sync();
		assert.deepEqual(
			(await bn.list({ space: 'page-2' })).map((e) => [e.rkey, e.value.text]),
			[['self', 'Second, edited again']]
		);
	});

	await step(
		'a public or non-member-list space of the type is refused, never written to',
		async () => {
			const user = await account('careful');
			const create = (skey, policy) =>
				user.client.post('com.atproto.space.createSpace', {
					input: { spaceType: SPACE_TYPE, skey, policy },
					as: 'json'
				});
			for (const [key, policy] of [
				['public-read', { $type: 'com.atproto.memberspace.policy', publicRead: true }],
				['public-write', { $type: 'com.atproto.memberspace.policy', publicWrite: true }],
				['personal', { $type: 'com.atproto.personalspace.policy' }],
				['private', { $type: 'com.atproto.memberspace.policy', publishPolicy: true }]
			])
				assert.equal((await create(key, policy)).ok, true, key);
			globalThis.indexedDB = new IDBFactory();
			const one = await openSpaces({
				did: user.did,
				spaceType: SPACE_TYPE,
				syncDelay: 3_600_000,
				syncInterval: 3_600_000
			});
			opened.push(one);
			const notes = one.collection(schema);
			// Created offline with the same keys, each with a private note.
			await one.batch(
				['public-read', 'public-write', 'personal', 'private'].flatMap((key) => [
					{ type: 'create-space', key },
					notes.putOp(key, 'self', note(`private in ${key}`))
				])
			);
			await one.connect(user);
			await one.sync();
			assert.deepEqual(
				(await one.spaces()).map((s) => [s.key, s.state, s.error?.code]),
				[
					['personal', 'error', 'unsafe-space'],
					['private', 'synced', undefined],
					['public-read', 'error', 'unsafe-space'],
					['public-write', 'error', 'unsafe-space']
				]
			);
			for (const key of ['public-read', 'public-write', 'personal']) {
				const records = await user.client.get('com.atproto.space.listRecords', {
					params: { space: one.spaceUri(key), repo: user.did },
					as: 'json'
				});
				assert.deepEqual(records.ok ? records.data.records : [], [], key);
			}
			assert.equal(one.getSyncState().pendingCount, 3);
		}
	);

	// ---- grants ----
	const verifier = pds.ctx.authVerifier.oauthVerifier;
	const verify = verifier.authenticateRequest;
	/** A client whose requests the server treats as an OAuth token with these scopes. */
	const granted = (user, scopes) => {
		// At token issuance the server resolves `authority=self` to the account.
		const scope = scopes
			.map(
				(value) =>
					SpacePermission.fromString(value)?.withResolvedAuthority(user.did).toString() ?? value
			)
			.join(' ');
		verifier.authenticateRequest = async () => ({ sub: user.did, scope });
		return {
			did: user.did,
			client: new Client({
				handler: async (pathname, init) => {
					const headers = new Headers(init.headers);
					headers.set('authorization', 'DPoP local-test-token');
					return fetch(new URL(pathname, pds.url), { ...init, headers });
				}
			})
		};
	};
	const options = { spaceType: SPACE_TYPE, collections: [NOTE], blobs: ['image/*'] };
	try {
		await step(
			'grants: the scopes from spaceScopes() cover everything owner-only sync does',
			async () => {
				const user = granted(await account('scoped'), spaceScopes(options));
				const one = await open('scoped-a', user);
				opened.push(one);
				const notes = one.collection(schema);
				const picture = await one.blobs.add(png);
				await one.batch([
					{ type: 'create-space', key: 'g1' },
					notes.putOp('g1', 'self', { ...note('granted'), image: picture }),
					{ type: 'create-space', key: 'g2' },
					notes.putOp('g2', 'self', note('second'))
				]);
				await one.sync();
				assert.equal(one.getSyncState().pendingCount, 0);
				assert.equal(one.getSyncState().errorSpaces, 0);
				const two = await open('scoped-b', user);
				opened.push(two);
				assert.equal((await two.collection(schema).list()).length, 2);
				const ref = (await two.collection(schema).get('g1', 'self')).value.image;
				assert.equal((await two.blobs.get(ref, { space: 'g1' })).size, png.size);
				await notes.put('g1', 'self', note('updated'));
				await notes.put('g2', 'extra', note('extra'));
				await one.sync();
				await notes.delete('g2', 'extra');
				await one.deleteSpace('g1');
				await one.sync();
				assert.equal(one.getSyncState().pendingCount, 0);
				await two.sync();
				assert.deepEqual(
					(await two.spaces()).map((s) => s.key),
					['g2']
				);
				// Listing members is a read; changing them needs manage=update, which was not asked for.
				assert.deepEqual(await one.members('g2').list(), []);
				await assert.rejects(
					one.members('g2').put([{ did: bob.did, read: true, write: false }]),
					(error) => error.code === 'permission-required'
				);
			}
		);
		await step('grants: manage=update allows member changes', async () => {
			const user = granted(
				await account('sharer'),
				spaceScopes({ ...options, manage: ['create', 'update', 'delete'] })
			);
			const one = await open('sharer-a', user);
			opened.push(one);
			await one.createSpace({ key: 's1' });
			await one.sync();
			await one.members('s1').put([{ did: bob.did, read: true, write: true }]);
			assert.deepEqual(await one.members('s1').list(), [{ did: bob.did, read: true, write: true }]);
		});
		await step(
			'grants: a missing permission stops sync with permission-required and keeps the work',
			async () => {
				const user = granted(await account('narrow'), [
					'atproto',
					`space:${SPACE_TYPE}?action=read_self`
				]);
				const one = await open('narrow-a', user);
				opened.push(one);
				await one.batch([
					{ type: 'create-space', key: 'n1' },
					one.collection(schema).putOp('n1', 'self', note('kept'))
				]);
				await assert.rejects(one.sync(), (error) => error.code === 'permission-required');
				assert.equal(one.getSyncState().error.code, 'permission-required');
				assert.equal(one.getSyncState().pendingCount, 2);
				assert.equal((await one.collection(schema).get('n1', 'self')).value.text, 'kept');
			}
		);
		await step('grants: a blob type that was not granted is refused', async () => {
			const user = granted(
				await account('noblob'),
				spaceScopes({ ...options, blobs: ['application/pdf'] })
			);
			const one = await open('noblob-a', user);
			opened.push(one);
			const picture = await one.blobs.add(png);
			await one.batch([
				{ type: 'create-space', key: 'b1' },
				one.collection(schema).putOp('b1', 'self', { ...note('image'), image: picture })
			]);
			await assert.rejects(one.sync(), (error) => error.code === 'permission-required');
			assert.equal(one.getSyncState().pendingCount, 1); // the space exists now; the record waits
		});
	} finally {
		verifier.authenticateRequest = verify;
	}

	for (const n of [1, 50, 500]) {
		await step(`${n} spaces: request counts`, async () => {
			const user = await account(`many${n}`);
			const one = await open(`many${n}-a`, user);
			opened.push(one);
			const notes = one.collection(schema);
			const operations = [];
			for (let i = 0; i < n; i++) {
				const key = `p${String(i).padStart(4, '0')}`;
				operations.push({ type: 'create-space', key }, notes.putOp(key, 'self', note(`Page ${i}`)));
			}
			await one.batch(operations);
			reset();
			let started = Date.now();
			await one.sync();
			const upload = { ...counts, ms: Date.now() - started };
			assert.equal(one.getSyncState().pendingCount, 0);
			assert.equal(one.getSyncState().errorSpaces, 0);
			reset();
			started = Date.now();
			await one.sync();
			const idle = { ...counts, ms: Date.now() - started };
			reset();
			started = Date.now();
			const two = await open(`many${n}-b`, user);
			opened.push(two);
			const download = { ...counts, ms: Date.now() - started };
			assert.equal((await two.collection(schema).list()).length, n);
			await notes.put('p0000', 'self', note('changed'));
			await one.sync();
			reset();
			await two.sync();
			const oneChanged = { ...counts };
			console.log(`     ${n} spaces`, JSON.stringify({ upload, idle, download, oneChanged }));
			// A full page always carries a cursor, so an exact multiple of 100 costs one more request.
			assert.equal(idle['com.atproto.space.listSpaces'], Math.floor(n / 100) + 1);
			assert.deepEqual(Object.keys(idle), ['com.atproto.space.listSpaces', 'ms']);
			assert.equal(oneChanged['com.atproto.space.getRepo'], 1);
		});
	}
} finally {
	await Promise.all(opened.map((data) => data.close().catch(() => {})));
	await network.close();
}
const failed = results.filter(([status]) => status !== 'ok').length;
console.log(`\n${results.length - failed}/${results.length} passed`);
process.exit(failed ? 1 : 0);
