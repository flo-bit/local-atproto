import assert from 'node:assert/strict';
import { Client } from '@atcute/client';
import { createTerrarium, engine } from './sandbox/network.mjs';
import { SPACE_TYPE, NOTE, schema, open, note, png, step, finish } from './fixture.mjs';
import { spaceScopes } from '@atmo-dev/local-atproto';
import { consent } from './sandbox/consent.mjs';
await using sandbox = await createTerrarium();
await using resources = new AsyncDisposableStack();
const opened = [];
function checkGrant(user, denied, allowed) {
	const code = engine === 'cirrus' ? 'InsufficientScope' : 'ScopeMissingError';
	assert.deepEqual(
		user.events.filter((e) => e.status === 403),
		denied ? [{ method: denied, status: 403, error: code }] : []
	);
	if (allowed)
		assert.ok(
			user.events.some((e) => e.method === allowed && e.status === 200),
			allowed
		);
}
try {
	const bob = await sandbox.createAccount({ name: 'bob', engine });
	await sandbox.publishLexicons('bob', [
		{
			lexicon: 1,
			id: SPACE_TYPE,
			defs: { main: { type: 'space', key: 'any', title: 'Private pages', collections: [NOTE] } }
		}
	]);
	async function granted(name, scopes) {
		const account = await sandbox.createAccount({ name, engine });
		const { handler, events } = await consent(sandbox, account, scopes, resources);
		return { did: account.did, client: new Client({ handler }), events };
	}
	const options = { spaceType: SPACE_TYPE, collections: [NOTE], blobs: ['image/*'] };
	await step(
		'grants: the scopes from spaceScopes() cover everything owner-only sync does',
		async () => {
			const user = await granted('scoped', spaceScopes(options));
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
			const recovered = two.collection(schema);
			const rows = async () =>
				(await recovered.list()).map(({ key, rkey, value }) => [key, rkey, value.text]).sort();
			assert.deepEqual(await rows(), [
				['g1', 'self', 'granted'],
				['g2', 'self', 'second']
			]);
			const ref = (await recovered.get('g1', 'self')).value.image;
			const blob = await two.blobs.get(ref, { space: 'g1' });
			assert.deepEqual(await blob.arrayBuffer(), await png.arrayBuffer());
			await notes.put('g1', 'self', note('updated'));
			await notes.put('g2', 'extra', note('extra'));
			await one.sync();
			await two.sync();
			assert.deepEqual(await rows(), [
				['g1', 'self', 'updated'],
				['g2', 'extra', 'extra'],
				['g2', 'self', 'second']
			]);
			await notes.delete('g2', 'extra');
			await one.deleteSpace('g1');
			await one.sync();
			assert.equal(one.getSyncState().pendingCount, 0);
			await two.sync();
			assert.deepEqual(
				(await two.spaces()).map((s) => s.key),
				['g2']
			);
			assert.deepEqual(await rows(), [['g2', 'self', 'second']]);
			// Listing members is a read; changing them needs manage=update, which was not asked for.
			assert.deepEqual(await one.members('g2').list(), []);
			await assert.rejects(
				one.members('g2').put([{ did: bob.did, read: true, write: false }]),
				(error) => error.code === 'permission-required'
			);
			checkGrant(user, 'com.atproto.memberspace.putMembers', 'com.atproto.repo.uploadBlob');
		}
	);
	await step('grants: manage=update allows member changes', async () => {
		const user = await granted(
			'sharer',
			spaceScopes({ ...options, manage: ['create', 'update', 'delete'] })
		);
		const one = await open('sharer-a', user);
		opened.push(one);
		await one.createSpace({ key: 's1' });
		await one.sync();
		await one.members('s1').put([{ did: bob.did, read: true, write: true }]);
		assert.deepEqual(await one.members('s1').list(), [{ did: bob.did, read: true, write: true }]);
		checkGrant(user, null, 'com.atproto.memberspace.putMembers');
	});
	await step(
		'grants: a missing permission stops sync with permission-required and keeps the work',
		async () => {
			const user = await granted('narrow', ['atproto', `space:${SPACE_TYPE}?action=read_self`]);
			const one = await open('narrow-a', user);
			opened.push(one);
			await one.batch([
				{ type: 'create-space', key: 'n1' },
				one.collection(schema).putOp('n1', 'self', note('kept'))
			]);
			await assert.rejects(one.sync(), (error) => error.code === 'permission-required');
			assert.equal(one.getSyncState().error.code, 'permission-required');
			assert.equal(one.getSyncState().pendingCount, 2);
			checkGrant(user, 'com.atproto.space.createSpace');
			assert.equal((await one.collection(schema).get('n1', 'self')).value.text, 'kept');
		}
	);
	await step('grants: a blob type that was not granted is refused', async () => {
		const user = await granted('noblob', spaceScopes({ ...options, blobs: ['application/pdf'] }));
		const one = await open('noblob-a', user);
		opened.push(one);
		const picture = await one.blobs.add(png);
		await one.batch([
			{ type: 'create-space', key: 'b1' },
			one.collection(schema).putOp('b1', 'self', { ...note('image'), image: picture })
		]);
		await assert.rejects(one.sync(), (error) => error.code === 'permission-required');
		assert.equal(one.getSyncState().pendingCount, 1); // the space exists now; the record waits
		checkGrant(user, 'com.atproto.repo.uploadBlob', 'com.atproto.space.createSpace');
	});
} finally {
	await Promise.all(opened.map((data) => data.close()));
}
finish();
