import { json } from '@sveltejs/kit';
import { atproto } from '$lib/atproto.js';

export const prerender = true;

export const GET = () => json(atproto.metadata);
