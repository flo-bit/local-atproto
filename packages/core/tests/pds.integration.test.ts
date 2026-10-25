import 'fake-indexeddb/auto';
import process from 'node:process';
import { Buffer } from 'node:buffer';
import { Client, simpleFetchHandler } from '@atcute/client';
import type { Did } from '@atcute/lexicons';
import { expect, it } from 'vitest';
import { createOutbox } from '../src/index.js';
import { createAtcutePublisher } from '../src/atcute.js';
import { databaseName } from './helpers.js';

// Never runs in CI by default. Requires an explicit dedicated-account acknowledgement.
const enabled = process.env.OUTBOX_PDS_TEST === 'dedicated-test-account';
it.skipIf(!enabled)(
	'real PDS: blobs, atomic writes, CAS conflict and direct readback',
	async () => {
		const service = process.env.OUTBOX_TEST_PDS;
		const did = process.env.OUTBOX_TEST_DID as Did | undefined;
		const token = process.env.OUTBOX_TEST_ACCESS_JWT;
		if (!service || !did || !token)
			throw Error(
				'Provide OUTBOX_TEST_PDS, OUTBOX_TEST_DID, and OUTBOX_TEST_ACCESS_JWT for a dedicated disposable account'
			);
		const client = new Client({
			handler: simpleFetchHandler({
				service,
				fetch: (input, init) => {
					const headers = new Headers(init?.headers);
					headers.set('authorization', `Bearer ${token}`);
					return fetch(input, { ...init, headers });
				}
			})
		});
		const session = await client.get('com.atproto.server.getSession', {});
		if (!session.ok || session.data.did !== did)
			throw Error('Test credentials do not match OUTBOX_TEST_DID');
		const publisher = createAtcutePublisher({ did, client, validate: false });
		const outbox = await createOutbox({
			namespace: 'test.outbox.contract',
			databaseName: databaseName('pds'),
			broadcast: false
		});
		const collection = 'test.outbox.contract' as const;
		const rkey = `outbox-${crypto.randomUUID()}`;
		try {
			const workspace = await outbox.createWorkspace();
			const png = new Blob(
				[
					Buffer.from(
						'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
						'base64'
					)
				],
				{ type: 'image/png' }
			);
			const image = await outbox.addBlob(png);
			await outbox.stageWrites(workspace.id, [
				{ action: 'put', collection, rkey, record: { $type: collection, text: 'first', image } }
			]);
			const first = await outbox.createPublication(workspace.id, {
				targetDid: did,
				writes: [
					{
						action: 'put',
						collection,
						rkey,
						record: { $type: collection, text: 'first', image },
						swapRecord: null
					}
				]
			});
			const result = await outbox.publish(first.id, publisher);
			const firstCid = result.puts[0]!.cid;
			const remote = await publisher.getRecord!({ collection, rkey });
			expect(remote?.record.text).toBe('first');
			const uploaded = result.blobs[0]!.blob;
			expect(remote?.record.image).toEqual(uploaded);
			const blobUrl = new URL('/xrpc/com.atproto.sync.getBlob', service);
			blobUrl.searchParams.set('did', did);
			blobUrl.searchParams.set('cid', uploaded.ref.$link);
			const download = await fetch(blobUrl);
			expect(download.ok).toBe(true);
			expect(new Uint8Array(await download.arrayBuffer())).toEqual(
				new Uint8Array(await png.arrayBuffer())
			);
			const updated = await outbox.createPublication(workspace.id, {
				targetDid: did,
				writes: [
					{
						action: 'put',
						collection,
						rkey,
						record: { $type: collection, text: 'updated' },
						swapRecord: firstCid
					}
				]
			});
			await outbox.publish(updated.id, publisher);
			const conflict = await outbox.createPublication(workspace.id, {
				targetDid: did,
				writes: [
					{
						action: 'put',
						collection,
						rkey,
						record: { $type: collection, text: 'stale' },
						swapRecord: firstCid
					}
				]
			});
			await expect(outbox.publish(conflict.id, publisher)).rejects.toMatchObject({
				code: 'conflict'
			});
			expect((await publisher.getRecord!({ collection, rkey }))?.record.text).toBe('updated');
		} finally {
			// Only this generated key is ever cleaned up, guarded by its current CID.
			try {
				const remote = await publisher.getRecord!({ collection, rkey });
				if (remote) await publisher.deleteRecord({ collection, rkey, swapRecord: remote.cid });
				expect(await publisher.getRecord!({ collection, rkey })).toBeUndefined();
			} finally {
				outbox.close();
			}
		}
	},
	60_000
);
