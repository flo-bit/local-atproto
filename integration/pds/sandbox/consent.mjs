import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
import { route, signIn } from '@saeris/terrarium/playwright';
import {
	LocalActorResolver,
	WellKnownHandleResolver,
	PlcDidDocumentResolver
} from '@atcute/identity-resolver';
import { OAuthClient, MemoryStore } from '@atcute/oauth-node-client';

export async function consent(sandbox, account, scopes, resources) {
	const fetch = (input, init) => {
		const request = new Request(input, init);
		assert.ok(sandbox.owns(new URL(request.url)));
		return sandbox.fetch(request);
	};
	const actorResolver = new LocalActorResolver({
		handleResolver: new WellKnownHandleResolver({ fetch }),
		didDocumentResolver: new PlcDidDocumentResolver({ fetch })
	});
	const host = `${account.name}.internal`;
	const app = `https://${host}`;
	const scope = scopes.join(' ');
	const stores = Object.fromEntries(
		['sessions', 'states', 'prMetadata', 'asMetadata', 'dpopNonces'].map((name) => [
			name,
			resources.use(new MemoryStore())
		])
	);
	const oauth = new OAuthClient({
		actorResolver,
		fetch,
		stores,
		metadata: {
			client_id: `${app}/metadata.json`,
			client_name: 'Local pages',
			redirect_uris: [`${app}/callback`],
			scope
		}
	});
	let callback,
		metadataRead = false;
	using mounted = sandbox.mount(host, async (request) => {
		const url = new URL(request.url);
		if (url.pathname === '/metadata.json') {
			metadataRead = true;
			return Response.json(oauth.metadata);
		}
		if (url.pathname === '/callback') {
			callback = url.searchParams;
			return new Response('Done');
		}
		return new Response('', { status: 404 });
	});
	const { url } = await oauth.authorize({
		target: { type: 'account', identifier: account.handle }
	});
	const browser = await chromium.launch({
		args: [
			'--disable-background-networking',
			'--host-resolver-rules=MAP * ~NOTFOUND',
			'--disable-quic'
		]
	});
	try {
		const context = await browser.newContext({ serviceWorkers: 'block' });
		await using routing = await route(context, sandbox, { unowned: 'refuse' });
		const page = await context.newPage();
		await page.goto(url.href);
		await signIn(page, account);
		await page.waitForURL(`${app}/callback**`);
		assert.ok(metadataRead && callback?.has('code'));
	} finally {
		await browser.close();
	}
	const { session } = await oauth.callback(callback);
	assert.equal(session.did, account.did);
	const info = await session.getTokenInfo();
	assert.equal(new URL(info.aud).origin, account.endpoint);
	// The server resolves self to the signer and omitted collections from the declaration.
	const expected = scope.includes('?authority=')
		? scope
		: scope
				.replace('?action=read_self', '?collection=com.example.note&action=read_self')
				.replace('?', `?authority=${account.did}&`);
	assert.equal(info.scope, expected);
	const events = [];
	const handler = async (path, init) => {
		const url = new URL(path, info.aud);
		assert.equal(url.origin, account.endpoint);
		const response = await session.handle(path, init);
		const event = { method: url.pathname.slice('/xrpc/'.length), status: response.status };
		if (response.status === 403) event.error = (await response.clone().json()).error;
		events.push(event);
		return response;
	};
	return { handler, events };
}
