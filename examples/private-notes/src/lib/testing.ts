// Browser-test entry: the same public packages and generated schema the editor uses.
export { openSpaces, spaceScopes } from '@atmo-dev/local-atproto';
export {
	createSpacesSession,
	collectionStore,
	conflictsStore,
	recordStore,
	spacesStore,
	syncStore
} from '@svelte-atproto/local';
export { Client } from '@atcute/client';
export { writable, get } from 'svelte/store';
export { ComExampleNote } from './lexicons/index.js';
export { MockPds } from '@atmo-dev/local-atproto/testing';
