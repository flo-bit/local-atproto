import 'fake-indexeddb/auto';
import { Buffer } from 'node:buffer';
import { Client, simpleFetchHandler } from '@atcute/client';
import type { Did } from '@atcute/lexicons';
import { expect, it } from 'vitest';
import { openPersonalData, type PersonalData } from '../src/index.js';
import { createAtcutePersonalConnection } from '../src/spaces.js';
import { ComExampleNote } from './fixtures/generated/index.js';
import { databaseName } from './helpers.js';

// Requires explicit consent. Only a fresh random private space is created/deleted.
const enabled = process.env.PERSONAL_SPACES_TEST === 'dedicated-test-account';
it.skipIf(!enabled)(
	'real Spaces PDS: private blobs, verified snapshots, cold offline edits, LWW, deletions and cleanup',
	async () => {
		const service = process.env.PERSONAL_TEST_PDS;
		const did = process.env.PERSONAL_TEST_DID as Did | undefined;
		const token = process.env.PERSONAL_TEST_ACCESS_JWT;
		if (!service || !did || !token)
			throw new Error(
				'Provide PERSONAL_TEST_PDS, PERSONAL_TEST_DID and PERSONAL_TEST_ACCESS_JWT for a dedicated test account.'
			);
		const origin = new URL(service).origin;
		if (new URL(service).protocol !== 'https:') throw new Error('Live test requires an HTTPS PDS.');
		const client = new Client({
			handler: simpleFetchHandler({
				service,
				fetch: (input, init) => {
					if (
						new URL(
							typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
						).origin !== origin
					)
						throw new Error('Refusing to send test credentials outside the selected PDS.');
					const headers = new Headers(init?.headers);
					headers.set('authorization', `Bearer ${token}`);
					return fetch(input, {
						...init,
						headers,
						signal: AbortSignal.any([
							...(init?.signal ? [init.signal] : []),
							AbortSignal.timeout(20_000)
						])
					});
				}
			})
		});
		const session = await client.get('com.atproto.server.getSession', {});
		if (!session.ok || session.data.did !== did)
			throw new Error('Live credentials do not match PERSONAL_TEST_DID.');
		const rpc = client as unknown as Client<Record<string, unknown>, Record<string, unknown>>;
		const spaceType = 'com.example.personal' as const;
		const skey = `local-atproto-smoke-${crypto.randomUUID()}`;
		const connection = createAtcutePersonalConnection({ did, client, spaceType, skey });
		const key = `note-${crypto.randomUUID()}`;
		const before = await rpc.get('com.atproto.simplespace.getSpace', {
			params: { space: connection.space },
			as: 'json'
		});
		if (before.ok || before.data.error !== 'SpaceNotFound')
			throw new Error(
				'Generated test space was not confirmed absent; refusing to mutate or clean it.'
			);
		const options = {
			namespace: 'test.personal.live',
			spaceType,
			skey,
			syncIntervalMs: 0,
			broadcast: false
		};
		const databaseA = databaseName('live-device-a');
		const databaseB = databaseName('live-device-b');
		let a: PersonalData | undefined;
		let b: PersonalData | undefined;
		try {
			a = await openPersonalData({ ...options, databaseName: databaseA });
			const bodyText = JSON.stringify({
				format: 'atmo.tiptap',
				version: 1,
				text: `private-${crypto.randomUUID()}`
			});
			const png = new Blob(
				[
					Buffer.from(
						'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
						'base64'
					)
				],
				{ type: 'image/png' }
			);
			const document = await a.blobs.add(new Blob([bodyText], { type: 'application/json' }));
			const image = await a.blobs.add(png);
			await a
				.collection(ComExampleNote.mainSchema)
				.create(
					{ title: 'Live Spaces smoke test', text: 'anonymous draft', document, image },
					{ id: key }
				);
			await a.connect(connection, { adoptAnonymous: true });
			await a.sync();
			expect(a.getSyncState().status).toBe('idle');

			b = await openPersonalData({ ...options, databaseName: databaseB });
			await b.connect(connection);
			await b.sync();
			const downloaded = await b.collection(ComExampleNote.mainSchema).get(key);
			if (!downloaded?.valid || !downloaded.value.document || !downloaded.value.image)
				throw new Error('Verified full snapshot omitted the test record or blob references.');
			expect(downloaded.pending).toBe(false);
			expect(downloaded.value.text).toBe('anonymous draft');
			expect(await (await b.blobs.get(downloaded.value.document))!.text()).toBe(bodyText);
			expect(
				new Uint8Array(await (await b.blobs.get(downloaded.value.image))!.arrayBuffer())
			).toEqual(new Uint8Array(await png.arrayBuffer()));
			if (!('ref' in downloaded.value.document))
				throw new Error('Snapshot still contains a local placeholder.');
			const publicBlob = await fetch(
				new URL(
					'/xrpc/com.atproto.sync.getBlob?' +
						new URLSearchParams({ did, cid: downloaded.value.document.ref.$link }),
					service
				),
				{ signal: AbortSignal.timeout(20_000) }
			);
			expect(publicBlob.ok).toBe(false);
			await publicBlob.body?.cancel();
			const publicRecord = await fetch(
				new URL(
					'/xrpc/com.atproto.repo.getRecord?' +
						new URLSearchParams({ repo: did, collection: 'com.example.note', rkey: key }),
					service
				),
				{ signal: AbortSignal.timeout(20_000) }
			);
			expect(publicRecord.ok).toBe(false);
			await publicRecord.body?.cancel();

			// Cold reload without credentials: both devices can edit their cached account data.
			await a.close();
			await b.close();
			a = await openPersonalData({ ...options, databaseName: databaseA });
			b = await openPersonalData({ ...options, databaseName: databaseB });
			const laptop = await a.collection(ComExampleNote.mainSchema).get(key);
			const phone = await b.collection(ComExampleNote.mainSchema).get(key);
			if (!laptop?.valid || !phone?.valid)
				throw new Error('Cold offline reload lost the selected account data.');
			expect(a.getSyncState().status).toBe('local-only');
			expect(
				await (await b.blobs.get(downloaded.value.document, { cachedOnly: true }))!.text()
			).toBe(bodyText);
			await a
				.collection(ComExampleNote.mainSchema)
				.put(
					key,
					{ ...laptop.value, text: 'laptop offline edit' },
					{ expectedRevision: laptop.revision }
				);
			await b
				.collection(ComExampleNote.mainSchema)
				.put(
					key,
					{ ...phone.value, text: 'phone offline edit' },
					{ expectedRevision: phone.revision }
				);
			// Keep B disconnected until A finishes, so B is deliberately the last server write.
			await a.connect(connection);
			await a.sync();
			await b.connect(connection);
			await b.sync();
			await a.sync();
			expect(await a.collection(ComExampleNote.mainSchema).get(key)).toMatchObject({
				pending: false,
				value: { text: 'phone offline edit' }
			});
			expect(await b.collection(ComExampleNote.mainSchema).get(key)).toMatchObject({
				pending: false,
				value: { text: 'phone offline edit' }
			});
			await b.collection(ComExampleNote.mainSchema).delete(key);
			await b.sync();
			await a.sync();
			expect(await a.collection(ComExampleNote.mainSchema).get(key)).toBeUndefined();
			expect(await b.collection(ComExampleNote.mainSchema).get(key)).toBeUndefined();
		} finally {
			await Promise.all([a?.close(), b?.close()]);
			// Never delete any pre-existing space or enumerate/mutate unrelated account data.
			const cleanup = await rpc.post('com.atproto.simplespace.deleteSpace', {
				input: { space: connection.space },
				as: null
			});
			if (!cleanup.ok && cleanup.data.error !== 'SpaceNotFound')
				throw new Error('Could not clean up the generated private test space.');
			const after = await rpc.get('com.atproto.simplespace.getSpace', {
				params: { space: connection.space },
				as: 'json'
			});
			expect(after.ok).toBe(false);
			if (!after.ok) expect(after.data.error).toBe('SpaceNotFound');
		}
	},
	120_000
);
