import assert from 'node:assert/strict';
import { P256Keypair } from '@atproto/crypto';
import { createSpaceSigHeaders } from '@atproto/space';
import { missing } from './sandbox/network.mjs';

export function refusal(result, status, error) {
	assert.equal(result.status, status);
	const body = result.body ?? result.data;
	assert.equal(body.error, error);
	assert.deepEqual(Object.keys(body).sort(), ['error', 'message']);
	assert.equal(typeof body.message, 'string');
	// Errors can echo the requested URI or CID, but not the private note values.
	assert.doesNotMatch(body.message, /From A|From B|Second, edited|Reborn/);
}

// Only the one-use delegation crosses hosts, never Bob's session. Always use a new key.
export async function exchange(sandbox, owner, reader, space, allowed, blob) {
	const delegation = await reader.client.get('com.atproto.space.getDelegationToken', {
		params: { space },
		as: 'json'
	});
	assert.equal(delegation.status, 200);
	assert.equal(typeof delegation.data.token, 'string');
	const key = await P256Keypair.create();
	const result = await owner.publicClient.post('com.atproto.space.authorizeSpaceSync', {
		input: { space, credentialKey: key.did(), delegationToken: delegation.data.token },
		as: 'json'
	});
	if (!allowed) return refusal(result, missing, 'SpaceNotFound');
	assert.equal(result.status, 200);
	assert.ok(typeof result.data.credential === 'string' && result.data.credential.length > 0);
	if (!blob) return;
	const { headers } = await createSpaceSigHeaders({
		authorization: `Atproto-Space-Credential ${result.data.credential}`,
		audience: owner.did,
		keypair: key
	});
	const url = new URL('/xrpc/com.atproto.space.getBlob', owner.endpoint);
	url.search = new URLSearchParams({ space, repo: owner.did, cid: blob.cid }).toString();
	assert.ok(sandbox.owns(url));
	const response = await sandbox.fetch(new Request(url, { headers, redirect: 'error' }));
	assert.equal(response.status, 200);
	assert.deepEqual(
		new Uint8Array(await response.arrayBuffer()),
		new Uint8Array(await blob.png.arrayBuffer())
	);
}
