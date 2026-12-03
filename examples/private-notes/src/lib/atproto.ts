import { browser } from '$app/environment';
import { createAtprotoBrowserAuth } from '@svelte-atproto/oauth/browser';
import { createPersonalDataSession } from '@svelte-atproto/local';

export const SPACE_TYPE = 'com.example.notes.personal';
export const SCOPES = [
	'atproto',
	`space:${SPACE_TYPE}?authority=self&skey=main&collection=com.example.note&action=read_self&action=create&action=update&action=delete&manage=create`
];
export const atproto = createAtprotoBrowserAuth({
	origin: import.meta.env.VITE_PUBLIC_ORIGIN || 'https://private-notes.example',
	redirectPath: '/',
	devPort: browser ? Number(window.location.port) || 5173 : 5173,
	scope: SCOPES
});
export const session = createPersonalDataSession({ auth: atproto, spaceType: SPACE_TYPE });
