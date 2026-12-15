// Two disposable Cirrus hosts, the built package, real credential exchanges and verified reads.
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { deviceCopy } from './shared-device.mjs';
import {
	createSpace,
	deleteSpace,
	putSpaceMember,
	removeSpaceMember,
	formatSpacePermissionScope
} from '@atmo-dev/contrail-spaces/consumer';
import { createTerrarium, engine } from './sandbox/network.mjs';
import { consent } from './sandbox/consent.mjs';
import { SPACE_TYPE as spaceType, NOTE as collection, schema, note } from './fixture.mjs';

await using net = await createTerrarium();
await using resources = new AsyncDisposableStack();
const requests = [];
let largestPage = 0;
async function record(url, response) {
	const { origin, pathname } = new URL(url);
	if (response.ok && pathname.endsWith('.getRepo'))
		largestPage = Math.max(largestPage, (await response.clone().arrayBuffer()).byteLength);
	const code = response.ok
		? 'ok'
		: (
				await response
					.clone()
					.json()
					.catch(() => ({}))
			).error;
	requests.push([origin, pathname.split('.').at(-1), response.status, code]);
	return response;
}
const databases = [];
async function device(name) {
	const user = await net.createAccount({ name, engine });
	const { did, endpoint } = user;
	const scopes = [
		'atproto',
		formatSpacePermissionScope({
			type: spaceType,
			collections: [collection],
			actions: [], // All four record actions, in the provider's canonical form.
			manage: name === 'alice' ? ['create', 'update', 'delete'] : []
		})
	];
	const { handler } = await consent(net, user, scopes, resources);
	let dropNextCreate = false,
		hold,
		corrupt;
	const auth = {
		did,
		async handle(path, init) {
			const response = await record(new URL(path, endpoint), await handler(path, init));
			if (dropNextCreate && path.endsWith('.createRecord') && response.ok) {
				dropNextCreate = false;
				await response.arrayBuffer();
				throw new TypeError('Simulated lost create response');
			}
			return response;
		}
	};
	const options = {
		session: auth,
		async fetch(url, init) {
			assert(net.owns(url));
			assert.equal(init.redirect, 'error');
			assert.equal(init.cache, 'no-store');
			assert(!new Headers(init.headers).get('authorization')?.startsWith('Bearer '));
			const response = await record(url, await net.fetch(new Request(url, init)));
			if (
				corrupt &&
				response.ok &&
				new URL(url).pathname.endsWith('.getRepo') &&
				new URL(url).searchParams.get('repo') === corrupt.did
			) {
				const headers = new Headers(response.headers);
				const bytes = await response.arrayBuffer();
				if (corrupt.mac) headers.delete('signature');
				const result = new Response(corrupt.mac ? bytes : bytes.slice(0, -20), { headers });
				corrupt = undefined;
				return result;
			}
			if (hold && response.ok && new URL(url).pathname.endsWith('.' + hold.method)) {
				const gate = hold;
				hold = undefined;
				gate.started.resolve();
				await gate.release.promise;
			}
			return response;
		}
	};
	async function open(space) {
		const shared = await deviceCopy(options, spaceType, space, schema);
		databases.push(shared.data);
		return { data: shared.data, shared, sync: shared.sync };
	}
	return {
		did,
		endpoint,
		auth,
		open,
		corrupt(did, mac) {
			corrupt = { did, mac };
		},
		pause(method) {
			hold = { method, started: Promise.withResolvers(), release: Promise.withResolvers() };
			return hold;
		},
		dropReply: () => {
			dropNextCreate = true;
		}
	};
}
try {
	const a = await device('alice'),
		b = await device('bob');
	assert.notEqual(a.endpoint, b.endpoint);
	const { space } = await createSpace(a.auth, {
		spaceType,
		skey: crypto.randomUUID(),
		policy: {
			$type: 'com.atproto.memberspace.policy',
			publishPolicy: true,
			publishMembers: true
		}
	});
	const grant = () => putSpaceMember(a.auth, space, b.did, { read: true, write: true });
	const alice = await a.open(space);
	let bob = await b.open(space);
	await alice.sync();
	await assert.rejects(bob.sync(), { code: 'access-unconfirmed' });
	await grant();
	await bob.sync();
	async function converge(total) {
		for (let i = 0; i < 8; i++) {
			await alice.sync();
			await bob.sync();
			const av = await alice.shared.view(),
				bv = await bob.shared.view();
			if (
				av.entries.length === total &&
				av.entries.every((e) => !e.pending) &&
				JSON.stringify(av) === JSON.stringify(bv)
			)
				return av.entries;
			await delay(200);
		}
		throw Error('Did not converge');
	}
	await alice.shared.append(note('first'));
	await bob.shared.append(note('second'));
	a.dropReply();
	await assert.rejects(alice.sync(), { code: 'network' });
	assert.equal((await alice.shared.view()).entries[0].pending, true);
	await converge(2);
	for (const { data } of [alice, bob])
		assert.deepEqual(await data.writers(space), [a.did, b.did].sort());
	console.log('ok two writers, verified reads on both devices');
	const count = requests.length;
	await alice.shared.append(note('third'));
	await bob.shared.append(note('fourth'));
	await bob.data.close();
	bob = await b.open(space);
	assert.equal((await bob.shared.view()).entries.length, 3);
	assert.equal(requests.length, count);
	const all = await converge(4);
	assert.deepEqual(all.map((e) => e.value.text).sort(), ['first', 'fourth', 'second', 'third']);
	console.log('ok offline reopen and convergence');
	for (const user of [a, b]) {
		const params = { repo: user.did, collection };
		const own = await user.auth.handle(
			'/xrpc/com.atproto.space.listRecords?' + new URLSearchParams({ ...params, space }),
			{ method: 'GET' }
		);
		assert.equal(own.status, 200);
		const rows = (await own.json()).records;
		assert.equal(rows.length, 2);
		assert.deepEqual(
			rows.map((e) => e.rkey).sort(),
			all
				.filter((e) => e.author === user.did)
				.map((e) => e.rkey)
				.sort()
		);
		const res = await net.fetch(
			new Request(
				user.endpoint + '/xrpc/com.atproto.repo.listRecords?' + new URLSearchParams(params),
				{ redirect: 'error' }
			)
		);
		assert.equal(res.status, 200);
		assert.deepEqual((await res.json()).records, []);
	}
	console.log('ok separate private repositories and empty public listings');
	a.corrupt(b.did, false);
	await assert.rejects(alice.sync(), { code: 'invalid-snapshot' });
	assert.deepEqual((await alice.shared.view()).entries, all);
	b.corrupt(a.did, true);
	await assert.rejects(bob.sync(), { code: 'access-unconfirmed' });
	assert.deepEqual((await bob.shared.view()).entries, []);
	await bob.sync();
	assert.deepEqual((await bob.shared.view()).entries, all);
	console.log(
		'ok truncated writer archive retained previous snapshot; missing policy MAC hid the cache'
	);
	// Groups can wrap a failed generation guard inside a network error. Exercise the
	// actual SDK between successful HTTP responses, not just its mocked methods.
	for (const method of ['authorizeSpaceSync', 'getRepo']) {
		if (method === 'authorizeSpaceSync') await bob.shared.append(note('obsolete'));
		const start = requests.length;
		const gate = b.pause(method);
		const late = bob.sync();
		try {
			await Promise.race([
				gate.started.promise,
				late.then(() => assert.fail('Missing delayed response'))
			]);
			const second = await b.open(space);
			await second.shared.forget();
			bob = await b.open(space);
		} finally {
			gate.release.resolve();
		}
		await assert.rejects(late, { code: 'closed' });
		await bob.sync();
		assert.deepEqual((await bob.shared.view()).entries, all);
		assert(
			!requests
				.slice(start)
				.some((e) => ['createRecord', 'putRecord', 'applyWrites'].includes(e[1]))
		);
	}
	console.log('ok late authorization and list report closed after purge/rejoin, no stale writes');
	await bob.shared.append(note('queued'));
	const otherTab = await b.open(space);
	await removeSpaceMember(a.auth, space, b.did);
	await alice.shared.append(note('after removal'));
	await alice.sync();
	const before = requests.length;
	await assert.rejects(bob.sync(), { code: 'access-unconfirmed' });
	assert.deepEqual(
		requests
			.slice(before)
			.filter((e) => ['getDelegationToken', 'authorizeSpaceSync'].includes(e[1])),
		[
			[b.endpoint, 'getDelegationToken', 200, 'ok'],
			[a.endpoint, 'authorizeSpaceSync', 404, 'SpaceNotFound']
		]
	);
	assert.deepEqual(await otherTab.shared.view(), { status: 'blocked', entries: [] });
	await assert.rejects(otherTab.shared.append(note('blocked')), { code: 'access-unconfirmed' });
	await bob.shared.forget();
	await grant();
	bob = await b.open(space);
	await bob.sync();
	await assert.rejects(otherTab.shared.forget(), { code: 'closed' });
	assert(
		!requests.slice(before).some((e) => ['createRecord', 'putRecord', 'applyWrites'].includes(e[1]))
	);
	const fresh = (await bob.shared.view()).entries;
	assert(fresh.some((e) => e.value.text === 'after removal'));
	assert(!fresh.some((e) => e.value.text === 'queued'));
	// Regrant alone may not re-register Bob's repo in the authority's writer set.
	await bob.shared.append(note('fresh'));
	const rejoined = await converge(6);
	assert(!rejoined.some((e) => e.value.text === 'queued'));
	console.log('ok removal, quarantine, explicit purge and fresh rejoin without stale sends');

	// Fill Alice's repo in batches, leaving the 100th record for the real
	// create and verified read-back. The STAR transfer avoids JSON escaping.
	assert.equal(rejoined.filter((e) => e.author === a.did).length, 3);
	const escaped = '\u0001'.repeat(16_000);
	for (let batch = 0; batch < 12; batch++) {
		const writes = Array.from({ length: 8 }, (_, i) => ({
			$type: 'com.atproto.space.applyWrites#create',
			collection,
			rkey: `large-${batch}-${i}`,
			value: { $type: collection, title: 'escaped', text: escaped }
		}));
		const res = await a.auth.handle('/xrpc/com.atproto.space.applyWrites', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ space, repo: a.did, writes })
		});
		assert.equal(res.status, 200);
		assert.equal((await res.json()).results.length, writes.length);
	}
	const text = '文'.repeat(5400);
	const key = await alice.shared.append({ title: 'multibyte', text });
	await alice.sync();
	const page = (await alice.shared.view()).entries.filter((e) => e.author === a.did);
	assert.equal(page.length, 100);
	assert.equal(page.filter((e) => e.value.text === escaped).length, 96);
	assert.equal(page.find((e) => e.rkey === key).value.text, text);
	assert(page.every((e) => !e.pending && e.cid));
	assert(largestPage > 1_500_000);
	console.log(`ok 100 records, ${largestPage} STAR bytes, verified multibyte read-back`);

	await putSpaceMember(a.auth, space, b.did, { read: true, write: false });
	await bob.shared.append(note('read only'));
	await assert.rejects(bob.sync(), { code: 'permission-required' });
	assert.equal((await bob.shared.view()).status, 'paused');
	await grant();
	const sent = requests.length;
	await assert.rejects(bob.sync(), { code: 'permission-required' });
	assert(!requests.slice(sent).some((e) => e[1] === 'createRecord'));
	await bob.sync(true);
	console.log('ok real read-only downgrade, regrant waits for consent');
	await bob.shared.append(note('offline before deletion'));
	await deleteSpace(a.auth, space);
	await assert.rejects(bob.sync(), { code: 'access-lost' });
	assert.deepEqual(requests.at(-1), [a.endpoint, 'authorizeSpaceSync', 400, 'SpaceDeleted']);
	await assert.rejects(bob.shared.view(), { code: 'closed' });
	assert.deepEqual(await bob.data.writers(space), []);
	console.log('ok confirmed deletion purges pending work');
} finally {
	await Promise.all(databases.map((data) => data.close()));
}
