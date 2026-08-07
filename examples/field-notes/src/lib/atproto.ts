import '@atcute/atproto';
import { createAtprotoBrowserAuth } from '@svelte-atproto/oauth/browser';
import { NOTEBOOK_COLLECTION, NOTE_COLLECTION } from './model.js';

const configuredOrigin = import.meta.env.VITE_PUBLIC_ORIGIN as string | undefined;
const signupPDS = import.meta.env.VITE_SIGNUP_PDS as string | undefined;

export const FIELD_NOTES_IMAGE_MIME_TYPES = [
	'image/png',
	'image/jpeg',
	'image/webp',
	'image/gif'
] as const;

export const FIELD_NOTES_SCOPES = [
	'atproto',
	`repo:${NOTEBOOK_COLLECTION}`,
	`repo:${NOTE_COLLECTION}`,
	...FIELD_NOTES_IMAGE_MIME_TYPES.map((mimeType) => `blob:${mimeType}`)
] as const;

export const atproto = createAtprotoBrowserAuth({
	origin: configuredOrigin || 'https://field-notes.example',
	redirectPath: '/',
	scope: FIELD_NOTES_SCOPES,
	signupPDS: signupPDS || 'https://bsky.social'
});
