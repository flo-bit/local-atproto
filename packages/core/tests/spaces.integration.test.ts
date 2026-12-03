import 'fake-indexeddb/auto';
import { Client, simpleFetchHandler } from '@atcute/client';
import type { Did, Nsid } from '@atcute/lexicons';
import { expect, it } from 'vitest';
import { openPersonalData, type PersonalData } from '../src/index.js';
import { ComExampleNote } from './fixtures/generated/index.js';
import { useDevice } from './helpers.js';

// This session-token protocol smoke test is NOT live browser OAuth verification.
const enabled = process.env.PERSONAL_SPACES_TEST === 'dedicated-test-account';
it.skipIf(!enabled)(
	'dedicated live PDS: fresh personalspace, private blobs, offline LWW, deletes and cleanup',
	async () => {
		const service = process.env.PERSONAL_TEST_PDS,
			did = process.env.PERSONAL_TEST_DID as Did | undefined,
			token = process.env.PERSONAL_TEST_ACCESS_JWT;
		if (!service || !did || !token || new URL(service).protocol !== 'https:')
			throw new Error(
				'Provide an HTTPS PERSONAL_TEST_PDS, PERSONAL_TEST_DID and PERSONAL_TEST_ACCESS_JWT for a dedicated test account.'
			);
		const origin = new URL(service).origin;
		const client = new Client({
			handler: simpleFetchHandler({
				service,
				fetch: (input, init) => {
					if (
						new URL(
							typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
						).origin !== origin
					)
						throw new Error('Refusing credentials outside the selected PDS.');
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
		const identity = await client.get('com.atproto.server.getSession', {});
		if (!identity.ok || identity.data.did !== did)
			throw new Error('Credentials do not match the dedicated test DID.');
		const rpc = client as unknown as Client<Record<string, unknown>, Record<string, unknown>>;
		const spaceType = `com.example.smoke.t${crypto.randomUUID().replaceAll('-', '')}` as Nsid;
		const options = { did, spaceType },
			space = `at://${did}/space/${spaceType}/main`,
			auth = { did, client };
		const before = await rpc.get('com.atproto.space.getSpace', { params: { space }, as: 'json' });
		if (before.ok || before.data.error !== 'SpaceNotFound')
			throw new Error('Test space was not confirmed absent; refusing mutation/cleanup.');
		const devices = [crypto.randomUUID(), crypto.randomUUID()];
		let a: PersonalData | undefined, b: PersonalData | undefined;
		try {
			useDevice(devices[0]);
			a = await openPersonalData(options);
			const document = await a.blobs.add(new Blob(['private body'], { type: 'application/json' }));
			await a
				.collection(ComExampleNote.mainSchema)
				.put('one', { title: '', text: 'private', document });
			await a.connect(auth);
			await a.sync();
			useDevice(devices[1]);
			b = await openPersonalData(options);
			await b.connect(auth);
			await b.sync();
			const entry = await b.collection(ComExampleNote.mainSchema).get('one');
			if (!entry?.valid || !entry.value.document || !('ref' in entry.value.document))
				throw new Error('Verified snapshot omitted the uploaded document.');
			expect(await (await b.blobs.get(entry.value.document))!.text()).toBe('private body');
			for (const [method, params] of [
				['com.atproto.sync.getBlob', { did, cid: entry.value.document.ref.$link }],
				['com.atproto.repo.getRecord', { repo: did, collection: 'com.example.note', rkey: 'one' }]
			] as const) {
				const publicRead = await fetch(
					new URL(`/xrpc/${method}?${new URLSearchParams(params)}`, service),
					{ signal: AbortSignal.timeout(20_000) }
				);
				expect(publicRead.ok).toBe(false);
				await publicRead.body?.cancel();
			}
			await a.close();
			await b.close();
			useDevice(devices[0]);
			a = await openPersonalData(options);
			useDevice(devices[1]);
			b = await openPersonalData(options);
			expect(await (await b.blobs.get(entry.value.document, { cachedOnly: true }))!.text()).toBe(
				'private body'
			);
			await a.collection(ComExampleNote.mainSchema).put('one', { title: '', text: 'laptop' });
			await b.collection(ComExampleNote.mainSchema).put('one', { title: '', text: 'phone' });
			await a.connect(auth);
			await a.sync();
			await b.connect(auth);
			await b.sync();
			await a.sync();
			expect(await a.collection(ComExampleNote.mainSchema).get('one')).toMatchObject({
				pending: false,
				value: { text: 'phone' }
			});
			await b.collection(ComExampleNote.mainSchema).delete('one');
			await b.sync();
			await a.sync();
			expect(await a.collection(ComExampleNote.mainSchema).list()).toEqual([]);
		} finally {
			await Promise.all([a?.close(), b?.close()]);
			const cleanup = await rpc.post('com.atproto.space.deleteSpace', {
				input: { space },
				as: null
			});
			if (!cleanup.ok && cleanup.data.error !== 'SpaceNotFound')
				throw new Error('Could not clean up the generated test space.');
		}
	},
	120_000
);
