import { IDBFactory } from 'fake-indexeddb';
const devices = new Map<string, IDBFactory>();
/** Separate browser/device storage without a production database-name escape hatch. */
export function useDevice(name: string = crypto.randomUUID()) {
	if (!devices.has(name)) devices.set(name, new IDBFactory());
	globalThis.indexedDB = devices.get(name)!;
	return name;
}
