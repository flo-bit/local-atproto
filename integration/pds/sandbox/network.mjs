import assert from 'node:assert/strict';
export { createTerrarium } from '@saeris/terrarium';

export const engine = process.env.ENGINE;
assert.ok(
	['cirrus', 'reference'].includes(engine) && process.env.TERRARIUM_UNOWNED === 'refuse',
	'Use pnpm test or a documented variant'
);
export const missing = engine === 'cirrus' ? 404 : 400;

// A session belongs to one PDS. Never send a reader's bearer to a different host.
export async function session(sandbox, name) {
	const { did, handle, password, endpoint } = await sandbox.createAccount({ name, engine });
	const connection =
		(jwt) =>
		(path, init = {}) => {
			const url = new URL(path, endpoint);
			assert.equal(url.origin, endpoint);
			assert.ok(sandbox.owns(url));
			const headers = new Headers(init.headers);
			headers.delete('authorization');
			if (jwt) headers.set('authorization', `Bearer ${jwt}`);
			return sandbox.fetch(
				new Request(url, { ...init, headers, duplex: 'half', redirect: 'error' })
			);
		};
	const anonymous = connection();
	const response = await anonymous('/xrpc/com.atproto.server.createSession', {
		method: 'POST',
		headers: { 'content-type': 'application/json' },
		body: JSON.stringify({ identifier: handle, password })
	});
	assert.equal(response.status, 200);
	const data = await response.json();
	assert.equal(data.did, did);
	assert.ok(data.accessJwt);
	return { did, endpoint, anonymous, fetch: connection(data.accessJwt) };
}
