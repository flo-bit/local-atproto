import { IDBFactory } from 'fake-indexeddb';
import type { Did, Nsid } from '@atcute/lexicons';
import { openSpaces, type Spaces } from '@atmo-dev/local-atproto';
import { ComExampleNote } from '../../core/tests/fixtures/generated/index.js';

export const SPACE_TYPE = 'com.example.page' as Nsid;
export const NOTE = 'com.example.note' as Nsid;
export const ALICE = 'did:plc:alice' as Did;
export const BOB = 'did:plc:bob' as Did;
export const schema = ComExampleNote.mainSchema;
export const note = (text: string) => ({ title: text, text });
export const uri = (key: string, did: Did = ALICE) => `at:space/${did}/${SPACE_TYPE}/${key}`;

const devices = new Map<string, IDBFactory>();
export function useDevice(name: string = crypto.randomUUID()) {
	if (!devices.has(name)) devices.set(name, new IDBFactory());
	globalThis.indexedDB = devices.get(name)!;
	return name;
}
const opened: Spaces[] = [];
/** Automatic passes are pushed far out so tests drive `sync()`. */
export async function open(device: string, did: Did = ALICE) {
	useDevice(device);
	const data = await openSpaces({
		did,
		spaceType: SPACE_TYPE,
		syncDelay: 3_600_000,
		syncInterval: 3_600_000
	});
	opened.push(data);
	return data;
}
export async function closeAll() {
	await Promise.all(opened.splice(0).map((data) => data.close()));
	devices.clear();
}
