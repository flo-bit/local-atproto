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
async function measure(label, run) {
	const start = requests.length;
	await run();
	const rows = requests.slice(start);
	const methods = rows.map((r) => r[1]);
	console.log(
		label,
		rows.length,
		'responses',
		rows.reduce((n, r) => n + r[4], 0),
		'bytes',
		methods.filter((m) => m === 'getRepo').length,
		'STAR',
		methods.filter((m) => m === 'listRepoOps').length,
		'ops'
	);
	return methods;
}
let largestPage = 0;
const directory = new Map();
async function record(url, response) {
	const { origin, pathname } = new URL(url);
	if (response.ok && pathname.endsWith('.getRepo'))
		largestPage = Math.max(largestPage, (await response.clone().arrayBuffer()).byteLength);
	if (response.ok && pathname.endsWith('.listWriters')) {
		const { repos } = await response.clone().json();
		const params = new URL(url).searchParams,
			prefix = params.get('space') + '/';
		if (!params.has('cursor'))
			for (const key of directory.keys()) if (key.startsWith(prefix)) directory.delete(key);
		for (const row of repos)
			directory.set(
				prefix + row.repo,
				row.$type === 'com.atproto.space.defs#repoRemoved' ? null : row.repoRev
			);
	}
	const code = response.ok
		? 'ok'
		: (
				await response
					.clone()
					.json()
					.catch(() => ({}))
			).error;
	requests.push([
		origin,
		pathname.split('.').at(-1),
		response.status,
		code,
		(await response.clone().arrayBuffer()).byteLength
	]);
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
		corrupt,
		gap;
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
				gap &&
				new URL(url).pathname.endsWith('.listRepoOps') &&
				new URL(url).searchParams.get('repo') === gap
			) {
				gap = undefined;
				const body = await response.json();
				body.ops = [];
				return Response.json(body, { headers: response.headers });
			}
			if (
				corrupt &&
				!corrupt.mac &&
				new URL(url).pathname.endsWith('.listRepoOps') &&
				new URL(url).searchParams.get('repo') === corrupt.did
			)
				return new Response(null, { status: 501 });
			if (
				corrupt &&
				response.ok &&
				new URL(url).pathname.endsWith(corrupt.mac ? '.getRecord' : '.getRepo') &&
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
		gap(did) {
			gap = did;
		},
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
	let alice = await a.open(space);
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
	await bob.shared.append(note('delta'));
	await bob.sync();
	await measure('single', alice.sync);
	await bob.shared.append(note('fallback'));
	await bob.sync();
	a.corrupt(b.did, false);
	await assert.rejects(alice.sync(), { code: 'invalid-snapshot' });
	assert.equal((await alice.shared.view()).entries.length, 5);
	all.splice(0, all.length, ...(await bob.shared.view()).entries);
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
	for (const method of ['authorizeSpaceSync', 'listRepoOps']) {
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
	const withdrawal = directory.get(`${space}/${b.did}`);
	console.log(
		'After removal, writer directory:',
		withdrawal === null ? 'repoRemoved' : withdrawal === undefined ? 'omitted' : 'listed'
	);
	assert.equal(withdrawal, null);
	assert.equal((await alice.data.getSpace(space)).state, 'synced');
	assert.equal(alice.data.getSyncState().unconfirmedSpaces, 0);
	assert.equal(
		(await alice.shared.view()).entries.some((e) => e.author === b.did),
		withdrawal !== null
	);
	const before = requests.length;
	await assert.rejects(bob.sync(), { code: 'access-unconfirmed' });
	assert.deepEqual(
		requests
			.slice(before)
			.filter((e) => ['getDelegationToken', 'authorizeSpaceSync'].includes(e[1]))
			.map((r) => r.slice(0, 4)),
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
	await bob.sync(true);
	const rejoined = await converge(8);
	assert(!rejoined.some((e) => e.value.text === 'queued'));
	console.log('ok removal, quarantine, explicit purge and fresh rejoin without stale sends');

	// Fill a real large repo, then measure one fresh copy, unchanged,
	// a single change and a simulated log gap on otherwise real responses.
	assert.equal(rejoined.filter((e) => e.author === a.did).length, 3);
	const escaped = '\u0001'.repeat(16_000);
	for (let batch = 0; batch < 43; batch++) {
		const writes = Array.from({ length: batch < 33 ? 8 : 80 }, (_, i) => ({
			$type: 'com.atproto.space.applyWrites#create',
			collection,
			rkey: `large-${batch}-${i}`,
			value: { $type: collection, title: 'escaped', text: batch < 33 ? escaped : 'small' }
		}));
		const res = await a.auth.handle('/xrpc/com.atproto.space.applyWrites', {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ space, repo: a.did, writes })
		});
		assert.equal(res.status, 200);
		assert.equal((await res.json()).results.length, writes.length);
	}
	await alice.shared.forget();
	alice = await a.open(space);
	assert((await measure('initial', alice.sync)).includes('getRepo'));
	assert(!(await measure('unchanged', alice.sync)).includes('getRepo'));
	const text = '文'.repeat(5400);
	const key = await alice.shared.append({ title: 'multibyte', text });
	await alice.sync();
	const page = (await alice.shared.view()).entries.filter((e) => e.author === a.did);
	assert.equal(page.length, 1068);
	assert.equal(page.filter((e) => e.value.text === escaped).length, 264);
	assert.equal(page.find((e) => e.rkey === key).value.text, text);
	assert(page.every((e) => !e.pending && e.cid));
	assert(largestPage > 4 * 1024 * 1024);
	console.log(`ok 1068 records, ${largestPage} STAR bytes, verified multibyte read-back`);
	await bob.shared.append(note('single'));
	await bob.sync();
	assert(!(await measure('one change', alice.sync)).includes('getRepo'));
	await bob.shared.append(note('gap'));
	await bob.sync();
	a.gap(b.did);
	assert((await measure('gap recovery', alice.sync)).includes('getRepo'));
	assert((await alice.shared.view()).entries.some((e) => e.value.text === 'gap'));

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
	assert.deepEqual(requests.at(-1).slice(0, 4), [
		a.endpoint,
		'authorizeSpaceSync',
		400,
		'SpaceDeleted'
	]);
	await assert.rejects(bob.shared.view(), { code: 'closed' });
	assert.deepEqual(await bob.data.writers(space), []);
	assert.deepEqual(
		(await bob.data.drafts.list()).map((d) => d.value.text),
		['offline before deletion']
	);
	console.log('ok confirmed deletion removes the outbox, recovers only unsent text');
	const { space: hidden } = await createSpace(a.auth, {
		spaceType,
		skey: crypto.randomUUID(),
		policy: { $type: 'com.atproto.memberspace.policy', publishPolicy: true }
	});
	const member = (write) => putSpaceMember(a.auth, hidden, b.did, { read: true, write });
	await member(true);
	const owner = await a.open(hidden);
	const contributor = await b.open(hidden);
	await contributor.sync();
	const raw = async (text, resume = false) => {
		await contributor.shared.notes.put(hidden, 'probe', note(text));
		await contributor.sync(resume);
		const latest = await b.auth.handle(
			'/xrpc/com.atproto.space.getLatestCommit?' +
				new URLSearchParams({ space: hidden, repo: b.did }),
			{ method: 'GET' }
		);
		return (await latest.json()).commit.rev;
	};
	const listed = () => directory.get(`${hidden}/${b.did}`);
	const accepted = await raw('accepted');
	await owner.sync();
	assert.equal(listed(), accepted);
	await member(false);
	await contributor.shared.notes.put(hidden, 'probe', note('refused'));
	await assert.rejects(contributor.sync(), { code: 'permission-required' });
	const refused = await raw('refused', true);
	assert.notEqual(accepted, refused);
	await owner.sync();
	assert.equal(listed(), null);
	console.log(
		'ok own PDS persisted a downgraded write, authority did not list its revision; previous hint retained:',
		listed() === accepted
	);
	await member(true);
	await owner.sync();
	assert.notEqual(listed(), refused);
	assert.deepEqual((await contributor.data.getSpace(hidden)).unconfirmedWriters, [b.did]);
	assert.deepEqual(
		(await owner.shared.view()).entries.map((e) => e.value.text),
		[]
	);
	await contributor.shared.notes.put(hidden, 'probe', note('restored'));
	await assert.rejects(contributor.sync(), { code: 'permission-required' });
	const restored = await raw('restored', true);
	await owner.sync();
	assert.equal(listed(), restored);
	assert.equal((await contributor.data.getSpace(hidden)).unconfirmedWriters, undefined);
	assert.deepEqual(
		(await owner.shared.view()).entries.map((e) => e.value.text),
		['restored']
	);
	console.log(
		'ok regrant alone did not publish the refused revision; a newer authorized write recovered discovery'
	);
} finally {
	await Promise.all(databases.map((data) => data.close()));
}
