import { IDBFactory } from 'fake-indexeddb';
import type { Did, Nsid } from '@atcute/lexicons';
import { openSpaces } from '../src/index.js';
import type { Spaces } from '../src/spaces.js';
import { MockPds } from '../src/testing.js';
import { ComExampleNote } from './fixtures/generated/index.js';

export const SPACE_TYPE = 'com.example.page' as Nsid;
export const NOTE = 'com.example.note' as Nsid;
export const ALICE = 'did:plc:alice' as Did;
export const BOB = 'did:plc:bob' as Did;
export const schema = ComExampleNote.mainSchema;
export const note = (text: string) => ({ title: text, text });

const devices = new Map<string, IDBFactory>();
/** Separate browser/device storage without a production database-name escape hatch. */
export function useDevice(name: string = crypto.randomUUID()) {
	if (!devices.has(name)) devices.set(name, new IDBFactory());
	globalThis.indexedDB = devices.get(name)!;
	return name;
}
const opened: Spaces[] = [];
/** Open a dataset on a device. Automatic passes are pushed far out so tests drive `sync()`. */
export async function open(
	device: string,
	options: { did?: Did; syncDelay?: number; syncInterval?: number } = {}
) {
	useDevice(device);
	const data = await openSpaces({
		did: options.did ?? ALICE,
		spaceType: SPACE_TYPE,
		syncDelay: options.syncDelay ?? 3_600_000,
		syncInterval: options.syncInterval ?? 3_600_000
	});
	opened.push(data);
	return data;
}
/** Open, connect and wait for the first pass. */
export async function connected(device: string, pds: MockPds, did: Did = ALICE) {
	const data = await open(device, { did });
	await data.connect({ did, client: pds.client(did) });
	await data.sync();
	return data;
}
export async function closeAll() {
	await Promise.all(opened.splice(0).map((data) => data.close()));
	devices.clear();
}
export const uri = (key: string, did: Did = ALICE) => `at:space/${did}/${SPACE_TYPE}/${key}`;
export const ref = (key: string, did: Did = ALICE) => ({ uri: uri(key, did), authority: did, key });
export async function until(check: () => boolean | Promise<boolean>, timeout = 3000) {
	const start = Date.now();
	while (!(await check())) {
		if (Date.now() - start > timeout) throw new Error('Timed out waiting for a condition.');
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}
export { MockPds };
