import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vite';

export default defineConfig({
	plugins: [sveltekit()],
	optimizeDeps: {
		include: [
			'local-atproto',
			'local-atproto/testing',
			'@svelte-atproto/local',
			'@atcute/client',
			'@atcute/lexicons/validations',
			'svelte/store'
		]
	},
	// Browser OAuth uses this exact loopback origin in development. Do not let
	// Vite silently select another port or origin; IndexedDB is origin-scoped.
	server: { host: '127.0.0.1', port: 5173, strictPort: true }
});
