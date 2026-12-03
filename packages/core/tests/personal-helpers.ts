import { Client } from '@atcute/client';
import { create as createCid, toString as cidString } from '@atcute/cid';
import { encode, toBytes } from '@atcute/cbor';
import * as TID from '@atcute/tid';
import type { Blob as AtprotoBlob, Did } from '@atcute/lexicons';
import { vi } from 'vitest';
import type { PersonalConnection, SpaceSnapshot } from '../src/personal-types.js';
import { PersonalDataError } from '../src/personal-types.js';
import { archive } from './space-fixtures.js';

export const SPACE_TYPE = 'com.example.personal' as const;
export const ALICE = 'did:plc:alice' as Did;
export const BOB = 'did:plc:bob' as Did;
export function gate() {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}
/** Controlled PDS with real atcute requests and reference-compatible STAR responses. */
export class PersonalServer {
	readonly records = new Map<string, SpaceSnapshot['records'][number]>();
	readonly blobs = new Map<string, Blob>();
	revision = 0;
	exists = true;
	available = true;
	get rev() {
		return TID.create(1_700_000_000_000 + this.revision, 0);
	}
	set(id: string, record: Record<string, unknown>, collection = 'com.example.note' as const) {
		this.records.set(JSON.stringify([collection, id]), {
			collection,
			rkey: id,
			record: structuredClone(record)
		});
		this.revision++;
	}
	remove(id: string) {
		this.records.delete(JSON.stringify(['com.example.note', id]));
		this.revision++;
	}
	connect(did = ALICE): PersonalConnection & { client: Client } {
		const check = (signal: AbortSignal) => {
			signal.throwIfAborted();
			if (!this.available) throw new PersonalDataError('network', 'Offline');
		};
		const transport: PersonalConnection = {
			did,
			space: `at://${did}/space/${SPACE_TYPE}/main`,
			ensureSpace: vi.fn(async ({ create, signal }) => {
				check(signal);
				if (!this.exists && !create) throw new PersonalDataError('space-missing', 'Missing space');
				if (create) this.exists = true;
			}),
			getRevision: vi.fn(async (signal) => {
				check(signal);
				return this.revision ? this.rev : null;
			}),
			getRepo: vi.fn(async (signal) => {
				check(signal);
				return { revision: this.rev, records: structuredClone([...this.records.values()]) };
			}),
			putRecord: vi.fn(async ({ collection, rkey, record, signal }) => {
				check(signal);
				this.set(rkey, record, collection as 'com.example.note');
			}),
			deleteRecord: vi.fn(async ({ rkey, signal }) => {
				check(signal);
				this.remove(rkey);
			}),
			uploadBlob: vi.fn(async (blob, signal) => {
				check(signal);
				const ref = await blobRef(blob);
				this.blobs.set(ref.ref.$link, blob);
				return ref;
			}),
			getBlob: vi.fn(async (ref, signal) => {
				check(signal);
				const blob = this.blobs.get(ref.ref.$link);
				if (!blob) throw new Error('Missing blob');
				return blob;
			})
		};
		const client = new Client({
			handler: async (path, init) => {
				const url = new URL(path, 'https://pds.example'),
					method = url.pathname.split('.').pop();
				const signal = init.signal ?? new AbortController().signal;
				const json = (data: unknown, status = 200) =>
					new Response(JSON.stringify(data), {
						status,
						headers: { 'content-type': 'application/json' }
					});
				const input = typeof init.body === 'string' ? JSON.parse(init.body) : {};
				if (method === 'getSpace') {
					await transport.ensureSpace({ create: false, signal });
					return json({
						uri: transport.space,
						policy: { $type: 'com.atproto.personalspace.policy' }
					});
				}
				if (method === 'createSpace') {
					await transport.ensureSpace({ create: true, signal });
					return json({ uri: transport.space });
				}
				if (method === 'getLatestCommit') {
					const rev = await transport.getRevision(signal);
					return rev === null
						? json({ error: 'RepoNotFound' }, 400)
						: json({
								commit: {
									ver: 1,
									repo: transport.did,
									space: transport.space,
									rev,
									data: toBytes(new Uint8Array(32))
								}
							});
				}
				if (method === 'getRepo') {
					const snapshot = await transport.getRepo(signal);
					return new Response(
						archive(
							snapshot.records
								.sort((a, b) =>
									`${a.collection}/${a.rkey}`.localeCompare(`${b.collection}/${b.rkey}`)
								)
								.map((r) => [`${r.collection}/${r.rkey}`, r.record]),
							{ repo: transport.did, space: transport.space, rev: snapshot.revision }
						)
					);
				}
				if (method === 'putRecord') {
					await transport.putRecord({ ...input, signal });
					return json({
						uri: `${transport.space}/${transport.did}/${input.collection}/${input.rkey}`,
						cid: cidString(await createCid(0x71, encode(input.record)))
					});
				}
				if (method === 'deleteRecord') {
					await transport.deleteRecord({ ...input, signal });
					return new Response(null);
				}
				if (method === 'uploadBlob')
					return json({ blob: await transport.uploadBlob(init.body as Blob, signal) });
				if (method === 'getBlob') {
					const blob = this.blobs.get(url.searchParams.get('cid')!) ?? new Blob(['unknown']);
					return new Response(await transport.getBlob(await blobRef(blob), signal));
				}
				throw new Error(`Unexpected method ${method}`);
			}
		});
		return Object.assign(transport, { client });
	}
}
export async function blobRef(blob: Blob): Promise<AtprotoBlob> {
	return {
		$type: 'blob',
		ref: { $link: cidString(await createCid(0x55, new Uint8Array(await blob.arrayBuffer()))) },
		mimeType: blob.type,
		size: blob.size
	};
}
export const note = (text: string) => ({ $type: 'com.example.note', title: text, text });
