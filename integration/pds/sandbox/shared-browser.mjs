// Production client bundle on Terrarium's virtual HTTPS network. No Node session or fake IDB.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import { build } from 'vite';
import { chromium } from 'playwright-core';
import { route, signIn } from '@saeris/terrarium/playwright';
import { createTerrarium, engine } from './network.mjs';
import { collection, metadata, origin, scope, pageScope } from './shared-config.mjs';

assert.equal(engine, 'cirrus');
const { output } = await build({
	root: import.meta.dirname,
	configFile: false,
	logLevel: 'error',
	build: {
		write: false,
		rolldownOptions: { input: join(import.meta.dirname, 'shared-client.mjs') }
	}
});
const assets = new Map();
let bytes = 0;
for (const chunk of output) {
	if (chunk.type !== 'chunk') continue;
	if (chunk.isEntry)
		assert.doesNotMatch(chunk.code, /authorizeSpaceSync/, 'Shared protocol must stay lazy');
	bytes += gzipSync(chunk.code, { level: 9 }).length;
	assets.set('/' + chunk.fileName, { contentType: 'text/javascript', body: chunk.code });
	if (chunk.isEntry)
		assets.set('/', {
			contentType: 'text/html',
			body: `<script type="module" src="/${chunk.fileName}"></script>`
		});
}
console.log(`Built shared browser client: ${bytes} gzip bytes including lazy chunks`);
assert.ok(bytes > 0 && bytes < 150000, 'Unexpected unified client size');
await using net = await createTerrarium();
using mount = net.mount(new URL(origin).host, async (request) =>
	request.url === metadata.client_id ? Response.json(metadata) : new Response(null, { status: 404 })
);
const browser = await chromium.launch({
	args: [
		'--disable-background-networking',
		'--host-resolver-rules=MAP * ~NOTFOUND',
		'--disable-quic'
	]
});
const call = (page, method, ...args) =>
	page.evaluate(([name, ...args]) => window.notebook[name](...args), [method, ...args]);
const requests = [];
async function login(account, owner, resources, grant = scope(owner)) {
	const context = await browser.newContext({ serviceWorkers: 'block' });
	resources.defer(() => context.close());
	context.setDefaultTimeout(15000);
	context.on('request', (request) => {
		const { origin, pathname } = new URL(request.url());
		requests.push({ did: account.did, origin, pathname, method: request.method() });
	});
	resources.use(await route(context, net, { unowned: 'refuse' }));
	await context.route(origin + '/**', (r) => {
		const asset = assets.get(new URL(r.request().url()).pathname);
		return asset ? r.fulfill(asset) : r.abort();
	});
	const page = await context.newPage();
	await page.goto(origin);
	await call(page, 'login', account.did, grant);
	await page.waitForURL(account.endpoint + '/**');
	await signIn(page, account);
	await page.waitForURL(origin + '/#**');
	assert.deepEqual(await call(page, 'finish'), {
		did: account.did,
		origin: account.endpoint,
		type: 'dpop',
		scope: grant.replace('?collection=', `?authority=${account.did}&collection=`)
	});
	return page;
}
const sync = async (page, expected = 'ok', resume = false) =>
	assert.equal(await call(page, 'sync', resume), expected);
try {
	await using resources = new AsyncDisposableStack();
	const a = await net.createAccount({ name: 'alice', engine });
	const b = await net.createAccount({ name: 'bob', engine });
	assert.notEqual(a.endpoint, b.endpoint);
	const alice = await login(a, true, resources);
	const bob = await login(b, false, resources);
	console.log('ok real browser grants, DPoP, separate PDSes and no member management grant');
	const uri = await call(alice, 'create');
	await call(alice, 'open', uri);
	await call(bob, 'open', uri);
	await sync(alice);
	await sync(bob, 'access-unconfirmed');
	const member = (grant) => call(alice, 'member', uri, b.did, grant);
	await member(true);
	await sync(bob);
	async function converge(texts) {
		for (let i = 0; i < 6; i++) {
			await sync(alice);
			await sync(bob);
			const av = await call(alice, 'view');
			const bv = await call(bob, 'view');
			if (
				av.entries.length !== texts.length ||
				av.entries.some((e) => e.pending) ||
				JSON.stringify(av) !== JSON.stringify(bv)
			)
				continue;
			assert.deepEqual(av.entries.map((e) => e.value.text).sort(), texts.sort());
			return av.entries;
		}
		assert.fail('Private entries did not converge');
	}
	await call(alice, 'append', 'one');
	await call(bob, 'append', 'two');
	await converge(['one', 'two']);
	await bob.context().setOffline(true);
	const count = requests.length;
	await call(alice, 'append', 'three');
	await call(bob, 'append', 'four');
	await call(bob, 'open', uri);
	assert.equal(await bob.evaluate(() => navigator.onLine), false);
	const offline = await call(bob, 'view');
	assert.equal(offline.entries.length, 3);
	assert.deepEqual(
		offline.entries.filter((e) => e.pending).map((e) => e.value.text),
		['four']
	);
	assert.equal(requests.length, count);
	await bob.context().setOffline(false);
	const texts = ['one', 'two', 'three', 'four'];
	const entries = await converge(texts);
	for (const user of [a, b]) {
		assert.equal(entries.filter((e) => e.author === user.did && e.cid).length, 2);
		const result = await net.fetch(
			new Request(
				user.endpoint +
					'/xrpc/com.atproto.repo.listRecords?' +
					new URLSearchParams({ repo: user.did, collection })
			)
		);
		assert.equal(result.status, 200);
		assert.deepEqual((await result.json()).records, []);
	}
	console.log(
		'ok offline reopen in the loaded shell, four verified entries, empty public listings'
	);
	const key = entries.find((e) => e.value.text === 'two').rkey;
	await bob.context().setOffline(true);
	await call(bob, 'edit', uri, key, 'edited');
	// The fixture supplies only static build assets, no session or remote data.
	const cold = await bob.context().newPage();
	await cold.goto(origin);
	assert.equal(await cold.evaluate(() => navigator.onLine), false);
	const reopened = await call(cold, 'offline', b.did, uri);
	assert.ok(reopened.entries.some((e) => e.rkey === key && e.value.text === 'edited' && e.pending));
	await cold.close();
	await bob.context().setOffline(false);
	await converge(['one', 'edited', 'three', 'four']);
	await call(bob, 'edit', uri, key, null);
	await converge(['one', 'three', 'four']);
	await call(bob, 'edit', uri, key, 'two');
	await converge([...texts]);
	console.log(
		'ok fresh offline tab without an OAuth agent, edits, verified deletion and recreation'
	);
	const tab = await bob.context().newPage();
	await tab.goto(origin);
	assert.equal((await call(tab, 'restore', b.did)).did, b.did);
	await call(tab, 'open', uri);
	const sends = () =>
		requests.filter(
			(r) => r.did === b.did && /\.(createRecord|putRecord|applyWrites)$/.test(r.pathname)
		).length;
	const denied = async (code, status, error) => {
		const result = bob.waitForResponse(
			(r) =>
				r.url() === a.endpoint + '/xrpc/com.atproto.space.authorizeSpaceSync' &&
				r.status() === status
		);
		await sync(bob, code);
		assert.equal((await (await result).json()).error, error);
	};
	async function quarantine(text) {
		await call(bob, 'append', text);
		await tab.waitForFunction(
			(text) =>
				window.notebook
					.view()
					.then((v) => v.entries.some((e) => e.pending && e.value.text === text)),
			text
		);
		await member(false);
		const before = await tab.evaluate(() => window.notebook.invalidations);
		await denied('access-unconfirmed', 404, 'SpaceNotFound');
		await tab.waitForFunction((before) => window.notebook.invalidations > before, before);
		for (const page of [tab, bob])
			assert.deepEqual(await call(page, 'view'), { status: 'blocked', entries: [] });
	}
	const sent = sends();
	await quarantine('quarantined');
	await member(true);
	await sync(bob, 'permission-required');
	assert.equal(sends(), sent);
	await sync(bob, 'ok', true);
	assert.equal(sends(), sent + 1);
	await converge([...texts, 'quarantined']);
	console.log(
		'ok cross-tab denial, regrant alone sends nothing, explicit recovery sends one draft'
	);
	await quarantine('discarded');
	await call(tab, 'forget');
	await sync(bob, 'closed');
	await member(true);
	await call(bob, 'open', uri);
	await sync(bob);
	const fresh = await call(bob, 'view');
	assert.ok(fresh.entries.some((e) => e.value.text === 'one'));
	assert.ok(!fresh.entries.some((e) => e.value.text === 'discarded'));
	await call(bob, 'append', 'before deletion');
	await call(alice, 'delete', uri);
	await denied('access-lost', 400, 'SpaceDeleted');
	await sync(bob, 'closed');
	await call(bob, 'open', uri);
	assert.deepEqual(await call(bob, 'view'), { status: 'new', entries: [] });
	assert.equal(sends(), sent + 1);
	assert.ok(
		!requests.some((r) => r.method === 'POST' && r.pathname.startsWith('/xrpc/com.atproto.repo.'))
	);
	console.log('ok erase, fresh rejoin, deletion purge, no stale sends or public writes');
	const owner = await login(a, true, resources, pageScope(true));
	const reader = await login(b, false, resources, pageScope(false));
	await call(owner, 'page');
	const page = await call(owner, 'savePage', null, 'before sharing');
	await call(reader, 'page', page);
	await sync(reader, 'access-unconfirmed');
	assert.deepEqual(await call(owner, 'share', page, b.did, true), [
		{ did: b.did, read: true, write: false }
	]);
	await sync(reader);
	const image =
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
	assert.deepEqual(await call(reader, 'readPage', page, a.did), { text: 'before sharing', image });
	await assert.rejects(call(reader, 'edit', page, 'self', 'recipient edit'), /read-only/);
	await call(owner, 'savePage', page, 'personal edit');
	await sync(reader);
	await reader.context().setOffline(true);
	const freshTab = await reader.context().newPage();
	await freshTab.goto(origin);
	await call(freshTab, 'page', page, b.did);
	assert.deepEqual(await call(freshTab, 'readPage', page, a.did, true), {
		text: 'personal edit',
		image
	});
	await reader.context().setOffline(false);
	assert.deepEqual(await call(owner, 'share', page, b.did, false), []);
	await sync(reader, 'access-unconfirmed');
	assert.equal(await call(freshTab, 'readPage', page, a.did, true), null);
	await call(owner, 'share', page, b.did, true);
	const renewed = await login(b, false, resources, pageScope(false));
	await call(renewed, 'page', page);
	await sync(renewed);
	assert.deepEqual(await call(renewed, 'readPage', page, a.did), { text: 'personal edit', image });
	assert.ok(!requests.some((r) => r.pathname.endsWith('.updateSpace')));
	console.log(
		'ok narrow grants, old unpublished personal page, denial, read-only, PNG, personal edit, offline reopen, removal and fresh consent'
	);
} finally {
	await browser.close();
}
