import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [sveltekit()],
	// The personal-data browser entry is loaded on demand in cross-browser tests.
	// Prebundle its adapter so first use does not trigger a dev-server page reload.
	optimizeDeps: { include: ['local-atproto/spaces'] },
	// Browser OAuth uses this exact loopback origin in development. Do not let
	// Vite silently select another port or origin; IndexedDB is origin-scoped.
	server: { host: '127.0.0.1', port: 5173, strictPort: true },
	test: {
		include: ['src/**/*.test.ts']
	}
});
