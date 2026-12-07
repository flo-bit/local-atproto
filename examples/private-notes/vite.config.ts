import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [sveltekit()],
	// Everything the app and its tests import is listed, so the dev server never discovers a
	// dependency late and reloads the page in the middle of a sign-in redirect.
	optimizeDeps: {
		include: [
			'@atmo-dev/local-atproto',
			'@atmo-dev/local-atproto/testing',
			'@svelte-atproto/local',
			'@svelte-atproto/oauth/browser',
			'@atcute/client',
			'@atcute/lexicons/validations',
			'svelte/store'
		]
	},
	// Browser OAuth uses this exact loopback origin in development. Do not let
	// Vite silently select another port or origin; IndexedDB is origin-scoped.
	server: { host: '127.0.0.1', port: 5173, strictPort: true }
});
