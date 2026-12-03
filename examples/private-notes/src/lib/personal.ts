// Browser-test entry: the same public packages and generated schema used by the editor.
export { openPersonalData } from 'local-atproto';
export {
	createPersonalDataSession,
	collectionStore,
	recordStore,
	syncStore
} from '@svelte-atproto/local';
export { Client } from '@atcute/client';
export { writable, get } from 'svelte/store';
export { ComExampleNote } from './personal-lexicons/index.js';
