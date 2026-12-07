// Runs @atmo-dev/local-atproto against the released reference PDS (@atproto/pds via @atproto/dev-env),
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
import { openSpaces, spaceScopes } from '@atmo-dev/local-atproto';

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
/** The request log with the two reads that go out together before a write in one order. */
const ordered = (entries) => {
	const out = [...entries];
	for (let i = 0; i + 1 < out.length; i++)
		if (
			out[i] === 'com.atproto.space.getSpace' &&
			out[i + 1] === 'com.atproto.space.getLatestCommit'
		)
			[out[i], out[i + 1]] = [out[i + 1], out[i]];
	return out;
};
const BEFORE_WRITE = ['com.atproto.space.getLatestCommit', 'com.atproto.space.getSpace'];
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
		// The space and its policy are read again right before the write, not taken from the listing.
		assert.deepEqual(ordered(log), [
			'com.atproto.space.listSpaces',
			...BEFORE_WRITE,
			'com.atproto.space.putRecord'
		]);
		reset();
		await b.sync();
		// The changed space's policy is read along with its content.
		assert.equal(log[0], 'com.atproto.space.listSpaces');
		assert.deepEqual(log.slice(1).sort(), [
			'com.atproto.space.getRepo',
			'com.atproto.space.getSpace'
		]);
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
		// Every refusal is checked by status and error name, next to the same request answered
		// for whoever may read it: a wrong URL or parameter cannot make a check pass.
		const get = async (method, params, token) => {
			const url = new URL(`/xrpc/${method}`, pds.url);
			for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
			const res = await fetch(url, {
				headers: token ? { authorization: `Bearer ${token}` } : {}
			});
			const bytes = new Uint8Array(await res.arrayBuffer());
			let body = {};
			try {
				body = JSON.parse(new TextDecoder().decode(bytes));
			} catch {
				// Not JSON: an archive or a blob.
			}
			return { status: res.status, body, bytes };
		};
		// A public record with a blob of the same account: the public endpoints do answer.
		const marker = await alice.client.post('com.atproto.repo.uploadBlob', {
			input: new Blob([new Uint8Array([1, 2, 3])], { type: 'image/png' }),
			headers: { 'content-type': 'image/png' },
			as: 'json'
		});
		assert.equal(marker.ok, true);
		const putPublic = await alice.client.post('com.atproto.repo.putRecord', {
			input: {
				repo: alice.did,
				collection: 'com.example.marker',
				rkey: 'self',
				record: { $type: 'com.example.marker', image: marker.data.blob }
			},
			as: 'json'
		});
		assert.equal(putPublic.ok, true);
		const markerRecords = await get('com.atproto.repo.listRecords', {
			repo: alice.did,
			collection: 'com.example.marker'
		});
		assert.equal(markerRecords.status, 200);
		assert.equal(markerRecords.body.records.length, 1);
		const publicRecords = await get('com.atproto.repo.listRecords', {
			repo: alice.did,
			collection: NOTE
		});
		assert.equal(publicRecords.status, 200);
		assert.deepEqual(publicRecords.body.records, []);
		const markerBlob = await get('com.atproto.sync.getBlob', {
			did: alice.did,
			cid: marker.data.blob.ref.$link
		});
		assert.equal(markerBlob.status, 200);
		const publicBlob = await get('com.atproto.sync.getBlob', {
			did: alice.did,
			cid: image.ref.$link
		});
		assert.equal(publicBlob.status, 400);
		assert.equal(publicBlob.body.error, 'BlobNotFound');
		// The private endpoints answer the owner.
		const repo = { space: uri('page-1'), repo: alice.did };
		const owned = await get('com.atproto.space.getRepo', repo, alice.accessJwt);
		assert.equal(owned.status, 200);
		assert.ok(owned.bytes.length > 0);
		const ownBlob = await get(
			'com.atproto.space.getBlob',
			{ ...repo, cid: image.ref.$link },
			alice.accessJwt
		);
		assert.equal(ownBlob.status, 200);
		assert.deepEqual(ownBlob.bytes, new Uint8Array(await png.arrayBuffer()));
		// ... and nobody else.
		const anonymous = await get('com.atproto.space.getRepo', repo);
		assert.equal(anonymous.status, 401);
		assert.equal(anonymous.body.error, 'AuthMissing');
		const other = await get('com.atproto.space.getRepo', repo, bob.accessJwt);
		assert.equal(other.status, 400);
		assert.equal(other.body.error, 'RepoNotFound');
		const otherBlob = await get(
			'com.atproto.space.getBlob',
			{ ...repo, cid: image.ref.$link },
			bob.accessJwt
		);
		assert.equal(otherBlob.status, 400);
		assert.equal(otherBlob.body.error, 'RepoNotFound');
		const listed = await get(
			'com.atproto.space.listSpaces',
			{ spaceDid: alice.did, spaceType: SPACE_TYPE },
			bob.accessJwt
		);
		assert.equal(listed.status, 200);
		assert.deepEqual(listed.body.spaces, []);
		const own = await get(
			'com.atproto.space.listSpaces',
			{ spaceDid: alice.did, spaceType: SPACE_TYPE },
			alice.accessJwt
		);
		assert.equal(own.status, 200);
		assert.ok(own.body.spaces.length >= 3);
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
		// Every write: the space's state and its policy, read together, then the write.
		assert.deepEqual(ordered(log), [...BEFORE_WRITE, 'com.atproto.space.putRecord']);
		reset();
		await notes.put('page-4', 'self', note('second version'));
		await settled();
		assert.deepEqual(ordered(log), [...BEFORE_WRITE, 'com.atproto.space.putRecord']);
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
		assert.deepEqual(ordered(log), [
			'com.atproto.space.listSpaces',
			...BEFORE_WRITE,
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

	const MEMBER = 'com.atproto.memberspace.policy';
	const post = (user, method, input) =>
		user.client.post(method, { input, as: method.endsWith('Space') ? null : 'json' });
	const serverTexts = async (user, space) => {
		const res = await user.client.get('com.atproto.space.listRecords', {
			params: { space, repo: user.did },
			as: 'json'
		});
		assert.equal(res.ok, true);
		return res.data.records.map((r) => r.value.text).sort();
	};
	await step(
		'a space deleted and made again in public under the same key gets no private writes',
		async () => {
			const user = await account('recreated');
			const one = await open('recreated-a', user);
			opened.push(one);
			const notes = one.collection(schema);
			await one.batch([
				{ type: 'create-space', key: 'r' },
				notes.putOp('r', 'self', note('private'))
			]);
			await one.sync();
			const space = one.spaceUri('r');
			// Other software holding the account's grant for this space type.
			assert.equal((await post(user, 'com.atproto.space.deleteSpace', { space })).ok, true);
			const made = await post(user, 'com.atproto.space.createSpace', {
				spaceType: SPACE_TYPE,
				skey: 'r',
				policy: { $type: MEMBER, publicRead: true }
			});
			assert.equal(made.ok, true);
			const put = await post(user, 'com.atproto.space.putRecord', {
				space,
				repo: user.did,
				collection: NOTE,
				rkey: 'other',
				record: { $type: NOTE, title: 'x', text: 'public' }
			});
			assert.equal(put.ok, true);
			await notes.put('r', 'new', note('SECRET-NEW'));
			reset();
			await one.sync();
			assert.equal(counts['com.atproto.space.getSpace'], 1);
			assert.equal(counts['com.atproto.space.putRecord'] ?? 0, 0);
			assert.equal(counts['com.atproto.space.applyWrites'] ?? 0, 0);
			assert.deepEqual(await serverTexts(user, space), ['public']);
			assert.equal((await one.getSpace('r')).error?.code, 'unsafe-space');
			assert.equal((await notes.get('r', 'new')).pending, true);
		}
	);

	await step('a policy made public with updateSpace is seen by the next write', async () => {
		const user = await account('updated');
		const one = await open('updated-a', user);
		opened.push(one);
		const notes = one.collection(schema);
		await one.batch([{ type: 'create-space', key: 'u' }, notes.putOp('u', 'self', note('v1'))]);
		await one.sync();
		const space = one.spaceUri('u');
		const updated = await post(user, 'com.atproto.space.updateSpace', {
			space,
			policy: { $type: MEMBER, publicRead: true }
		});
		assert.equal(updated.ok, true);
		// No record changes: the listing shows nothing, only reading the policy can tell.
		reset();
		await one.sync();
		assert.deepEqual(log, ['com.atproto.space.listSpaces']);
		// The next write, in the same session and right away.
		await notes.put('u', 'self', note('SECRET'));
		reset();
		await one.sync();
		assert.equal(counts['com.atproto.space.getSpace'], 1);
		assert.equal(counts['com.atproto.space.putRecord'] ?? 0, 0);
		assert.deepEqual(await serverTexts(user, space), ['v1']);
		assert.equal((await one.getSpace('u')).error?.code, 'unsafe-space');
	});

	await step('a space made again in public while an image uploads gets nothing', async () => {
		const user = await account('uploading');
		let during;
		const watched = {
			did: user.did,
			client: new Client({
				handler: async (pathname, init) => {
					const method = pathname.split('?')[0].replace('/xrpc/', '');
					counts[method] = (counts[method] ?? 0) + 1;
					log.push(method);
					const headers = new Headers(init.headers);
					headers.set('authorization', `Bearer ${user.accessJwt}`);
					const res = await fetch(new URL(pathname, pds.url), { ...init, headers });
					if (method === 'com.atproto.repo.uploadBlob' && during) {
						const run = during;
						during = undefined;
						await run();
					}
					return res;
				}
			})
		};
		const one = await open('uploading-a', watched);
		opened.push(one);
		const notes = one.collection(schema);
		const picture = await one.blobs.add(png);
		await one.batch([
			{ type: 'create-space', key: 'w' },
			notes.putOp('w', 'self', { ...note('private with image'), image: picture })
		]);
		const space = one.spaceUri('w');
		// Other software deletes the new space and makes it again, public, during the upload.
		during = async () => {
			assert.equal((await post(user, 'com.atproto.space.deleteSpace', { space })).ok, true);
			const made = await post(user, 'com.atproto.space.createSpace', {
				spaceType: SPACE_TYPE,
				skey: 'w',
				policy: { $type: MEMBER, publicRead: true }
			});
			assert.equal(made.ok, true);
		};
		reset();
		await one.sync();
		assert.equal(counts['com.atproto.space.putRecord'] ?? 0, 0);
		assert.deepEqual(await serverTexts(user, space), []);
		assert.equal((await one.getSpace('w')).error?.code, 'unsafe-space');
	});

	await step(
		'a synced space deleted and made again empty, with an edit waiting, is not stuck',
		async () => {
			const user = await account('remade');
			const one = await open('remade-a', user);
			opened.push(one);
			const notes = one.collection(schema);
			for (const key of ['e-private', 'e-public'])
				await one.batch([{ type: 'create-space', key }, notes.putOp(key, 'self', note('v1'))]);
			await one.sync();
			for (const [key, policy] of [
				['e-private', { $type: MEMBER }],
				['e-public', { $type: MEMBER, publicRead: true }]
			]) {
				const space = one.spaceUri(key);
				assert.equal((await post(user, 'com.atproto.space.deleteSpace', { space })).ok, true);
				const made = await post(user, 'com.atproto.space.createSpace', {
					spaceType: SPACE_TYPE,
					skey: key,
					policy
				});
				assert.equal(made.ok, true);
				await notes.put(key, 'self', note('v2 edited here'));
			}
			await one.sync();
			await one.sync();
			assert.equal((await one.getSpace('e-private')).state, 'synced');
			assert.equal((await one.getSpace('e-public')).error?.code, 'unsafe-space');
			const copies = await one.conflicts.list();
			assert.deepEqual(
				copies.map((c) => [c.key, c.kind, c.local?.text, c.remote]),
				[['e-private', 'update', 'v2 edited here', null]]
			);
			assert.deepEqual(await serverTexts(user, one.spaceUri('e-public')), []);
		}
	);

	await step(
		'a write whose answer was lost, edited again meanwhile, is not a conflict (local CIDs equal the server’s)',
		async () => {
			const user = await account('lossy');
			let lose;
			const lossy = {
				did: user.did,
				client: new Client({
					handler: async (pathname, init) => {
						const method = pathname.split('?')[0].replace('/xrpc/', '');
						counts[method] = (counts[method] ?? 0) + 1;
						log.push(method);
						const headers = new Headers(init.headers);
						headers.set('authorization', `Bearer ${user.accessJwt}`);
						const res = await fetch(new URL(pathname, pds.url), { ...init, headers });
						if (!lose || !pathname.startsWith(`/xrpc/${lose.method}`)) return res;
						// The server applied it; the answer does not arrive.
						assert.equal(res.status, 200);
						await res.arrayBuffer();
						const meanwhile = lose.meanwhile;
						lose = undefined;
						await meanwhile();
						return new Response(JSON.stringify({ error: 'BadGateway' }), { status: 502 });
					}
				})
			};
			const one = await open('lossy-a', lossy);
			opened.push(one);
			const notes = one.collection(schema);
			const space = one.spaceUri('l');
			// An edit of a synced record, a first version, and a delete followed by a new version.
			await one.batch([{ type: 'create-space', key: 'l' }, notes.putOp('l', 'self', note('v0'))]);
			await one.sync();
			await notes.put('l', 'self', note('v1'));
			lose = {
				method: 'com.atproto.space.putRecord',
				meanwhile: () => notes.put('l', 'self', note('v2'))
			};
			await assert.rejects(one.sync(), (error) => error.code === 'network');
			assert.deepEqual(await serverTexts(user, space), ['v1']);
			await one.sync();
			assert.deepEqual(await serverTexts(user, space), ['v2']);
			await notes.put('l', 'first', note('first'));
			lose = {
				method: 'com.atproto.space.putRecord',
				meanwhile: () => notes.put('l', 'first', note('first, edited'))
			};
			await assert.rejects(one.sync(), (error) => error.code === 'network');
			await one.sync();
			await notes.delete('l', 'self');
			lose = {
				method: 'com.atproto.space.deleteRecord',
				meanwhile: () => notes.put('l', 'self', note('again'))
			};
			await assert.rejects(one.sync(), (error) => error.code === 'network');
			await one.sync();
			assert.deepEqual(await serverTexts(user, space), ['again', 'first, edited']);
			assert.deepEqual(await one.conflicts.list(), []);
			assert.equal(one.getSyncState().pendingCount, 0);
			reset();
			await one.sync();
			assert.deepEqual(log, ['com.atproto.space.listSpaces']);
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
