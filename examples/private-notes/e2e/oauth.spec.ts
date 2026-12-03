import { test, expect, type BrowserContext } from '@playwright/test';

const did = 'did:web:alice.oauth.test';
const pds = 'https://pds.oauth.test';
const issuer = 'https://auth.oauth.test';

/** Real OAuth SDK/IndexedDB/DPoP and page redirects; only identity/AS/PDS HTTP is scripted. */
async function oauth(
	context: BrowserContext,
	outcome: 'success' | 'denied' | 'token-error' | 'invalid-scope' = 'success'
) {
	let state = '',
		scope = '',
		redirect = '';
	let exchanges = 0;
	await context.route('https://**/*', async (route) => {
		const request = route.request(),
			url = new URL(request.url());
		const headers = {
			'access-control-allow-origin': '*',
			'access-control-allow-headers': '*',
			'access-control-allow-methods': 'GET, POST, OPTIONS'
		};
		const json = (body: unknown, status = 200) => route.fulfill({ status, headers, json: body });
		if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers });
		if (url.origin === 'https://mozilla.cloudflare-dns.com' && url.pathname === '/dns-query')
			return json({
				Status: 0,
				Answer: [{ name: '_atproto.alice.oauth.test', type: 16, TTL: 300, data: `"did=${did}"` }]
			});
		if (url.origin === 'https://alice.oauth.test' && url.pathname === '/.well-known/atproto-did')
			return route.fulfill({ headers, contentType: 'text/plain', body: did });
		if (url.origin === 'https://alice.oauth.test' && url.pathname === '/.well-known/did.json')
			return json({
				'@context': ['https://www.w3.org/ns/did/v1'],
				id: did,
				alsoKnownAs: ['at://alice.oauth.test'],
				service: [{ id: '#atproto_pds', type: 'AtprotoPersonalDataServer', serviceEndpoint: pds }]
			});
		if (url.origin === pds && url.pathname === '/.well-known/oauth-protected-resource')
			return json({
				resource: pds,
				authorization_servers: [issuer],
				bearer_methods_supported: ['header']
			});
		if (url.origin === issuer && url.pathname === '/.well-known/oauth-authorization-server')
			return json({
				issuer,
				authorization_endpoint: `${issuer}/authorize`,
				token_endpoint: `${issuer}/token`,
				pushed_authorization_request_endpoint: `${issuer}/par`,
				revocation_endpoint: `${issuer}/revoke`,
				response_types_supported: ['code'],
				grant_types_supported: ['authorization_code', 'refresh_token'],
				token_endpoint_auth_methods_supported: ['none'],
				code_challenge_methods_supported: ['S256'],
				dpop_signing_alg_values_supported: ['ES256'],
				require_pushed_authorization_requests: true,
				authorization_response_iss_parameter_supported: true,
				client_id_metadata_document_supported: true
			});
		if (url.origin === issuer && url.pathname === '/par') {
			const input = new URLSearchParams(request.postData()!);
			state = input.get('state')!;
			scope = input.get('scope')!;
			redirect = input.get('redirect_uri')!;
			return json({ request_uri: 'urn:test:notes-login', expires_in: 600 }, 201);
		}
		if (url.origin === issuer && url.pathname === '/authorize') {
			const target = new URL(redirect);
			target.hash = new URLSearchParams({
				state,
				iss: issuer,
				...(outcome === 'denied'
					? { error: 'access_denied' }
					: outcome === 'invalid-scope'
						? { error: 'invalid_scope', error_description: 'Unable to retrieve space declarations' }
						: { code: 'test-only-code' })
			}).toString();
			// WebKit cannot fulfill intercepted requests with 302; navigate from an AS document instead.
			return route.fulfill({
				headers,
				contentType: 'text/html',
				body: `<!doctype html><script>location.replace(${JSON.stringify(target.href)})</script>`
			});
		}
		if (url.origin === issuer && url.pathname === '/token') {
			exchanges++;
			if (outcome === 'token-error')
				return json(
					{ error: 'invalid_grant', error_description: 'test-only-private-server-detail' },
					400
				);
			return json({
				sub: did,
				scope: scope.replace('authority=self', `authority=${encodeURIComponent(did)}`),
				access_token: 'test-only-access',
				refresh_token: 'test-only-refresh',
				token_type: 'DPoP',
				expires_in: 3600
			});
		}
		if (url.origin === issuer && url.pathname === '/revoke')
			return route.fulfill({ status: 200, headers });
		if (url.origin === pds && url.pathname.startsWith('/xrpc/'))
			return json({ error: 'XRPCNotSupported' }, 501);
		throw new Error(`Unexpected scripted OAuth request: ${url.origin}${url.pathname}`);
	});
	return { exchanges: () => exchanges, redirect: () => redirect };
}

test('sign-in waits for OAuth initialization', async ({ page }) => {
	await page.addInitScript(() => {
		void navigator.locks.request(
			'svelte-atproto:lifecycle',
			() => new Promise<void>((resolve) => Object.assign(window, { releaseOAuth: resolve }))
		);
	});
	await page.goto('/');
	await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeDisabled();
	await page.evaluate(() => (window as Window & { releaseOAuth: () => void }).releaseOAuth());
	await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
});

test('real OAuth redirect opens notes, restores on reload, and allows signing in after logout', async ({
	page,
	context,
	baseURL
}) => {
	const server = await oauth(context);
	await page.goto('/');
	await page.getByLabel('Handle or DID').fill(did);
	await page.getByRole('button', { name: 'Sign in', exact: true }).click();
	await expect(page.getByRole('button', { name: 'New note' })).toBeVisible();
	expect(server.redirect()).toBe(`${baseURL}/`);
	expect(server.exchanges()).toBe(1);
	await page.getByRole('button', { name: 'New note' }).click();
	await page.getByRole('textbox', { name: 'Note', exact: true }).fill('Real SDK session');
	await page.reload();
	await expect(page.getByRole('textbox', { name: 'Note', exact: true })).toHaveValue(
		'Real SDK session'
	);
	await page.getByRole('button', { name: 'Sign out' }).click();
	await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
	await page.getByLabel('Handle or DID').fill(did);
	await page.getByRole('button', { name: 'Sign in', exact: true }).click();
	await expect(page.getByRole('textbox', { name: 'Note', exact: true })).toHaveValue(
		'Real SDK session'
	);
	expect(server.exchanges()).toBe(2);
});

for (const outcome of ['denied', 'token-error', 'invalid-scope'] as const)
	test(`OAuth ${outcome} is visible rather than silently returning to sign-in`, async ({
		page,
		context
	}) => {
		await oauth(context, outcome);
		await page.goto('/');
		await page.getByLabel('Handle or DID').fill(did);
		await page.getByRole('button', { name: 'Sign in', exact: true }).click();
		await expect(page.getByRole('alert')).toContainText(
			outcome === 'denied'
				? 'cancelled'
				: outcome === 'invalid-scope'
					? 'space Lexicon must be published and resolvable'
					: 'could not be completed'
		);
		await expect(page.getByRole('button', { name: 'New note' })).toHaveCount(0);
		await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeEnabled();
		await expect(page.getByText('test-only-private-server-detail')).toHaveCount(0);
	});
