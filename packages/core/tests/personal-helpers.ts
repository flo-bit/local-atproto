import { create as createCid, toString as cidString } from '@atcute/cid';
import type { Blob as AtprotoBlob, Did } from '@atcute/lexicons';
import { vi } from 'vitest';
import type { PersonalConnection, SpaceSnapshot } from '../src/personal-types.js';
import { PersonalDataError } from '../src/personal-types.js';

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
export class PersonalServer {
	readonly records = new Map<string, SpaceSnapshot['records'][number]>();
	readonly blobs = new Map<string, Blob>();
	revision = 0;
	exists = true;
	available = true;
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
	connect(did = ALICE): PersonalConnection {
		const check = (signal: AbortSignal) => {
			signal.throwIfAborted();
			if (!this.available) throw new PersonalDataError('network', 'Offline');
		};
		return {
			did,
			space: `at://${did}/space/${SPACE_TYPE}/main`,
			ensureSpace: vi.fn(async ({ create, signal }) => {
				check(signal);
				if (!this.exists && !create) throw new PersonalDataError('space-missing', 'Missing space');
				this.exists = true;
			}),
			getRevision: vi.fn(async (signal) => {
				check(signal);
				return this.revision ? String(this.revision) : null;
			}),
			getRepo: vi.fn(async (signal) => {
				check(signal);
				return {
					revision: String(this.revision),
					records: structuredClone([...this.records.values()])
				};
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
