import '@atcute/atproto';
import { createAtprotoBrowserAuth } from '@svelte-atproto/oauth/browser';
import { NOTEBOOK_COLLECTION, NOTE_COLLECTION } from './model.js';

const configuredOrigin = import.meta.env.VITE_PUBLIC_ORIGIN as string | undefined;
const signupPDS = import.meta.env.VITE_SIGNUP_PDS as string | undefined;

export const atproto = createAtprotoBrowserAuth({
	origin: configuredOrigin || 'https://field-notes.example',
	redirectPath: '/',
	scope: `atproto repo:${NOTEBOOK_COLLECTION} repo:${NOTE_COLLECTION}`,
	signupPDS: signupPDS || 'https://bsky.social'
});
