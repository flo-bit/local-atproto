import { browser } from '$app/environment';
import { createAtprotoBrowserAuth } from '@svelte-atproto/oauth/browser';
import { createSpacesSession } from '@svelte-atproto/local';
import { spaceScopes } from '@atmo-dev/local-atproto';

export const SPACE_TYPE = 'com.example.notes.page';
export const SCOPES = spaceScopes({
	spaceType: SPACE_TYPE,
	collections: ['com.example.note'],
	blobs: ['image/*']
});
export const atproto = createAtprotoBrowserAuth({
	origin: import.meta.env.VITE_PUBLIC_ORIGIN || 'https://private-notes.example',
	redirectPath: '/',
	devPort: browser ? Number(window.location.port) || 5173 : 5173,
	scope: SCOPES,
	// For a private test network (integration/snowglobe): its own PLC directory.
	...(import.meta.env.VITE_PLC_URL ? { plc: import.meta.env.VITE_PLC_URL } : {})
});
export const session = createSpacesSession({ auth: atproto, spaceType: SPACE_TYPE });
