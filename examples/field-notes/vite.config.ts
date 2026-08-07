import { sveltekit } from '@sveltejs/kit/vite';
import { defineConfig } from 'vitest/config';

export default defineConfig({
	plugins: [sveltekit()],
	// Browser OAuth uses this exact loopback origin in development. Do not let
	// Vite silently select another port or origin; IndexedDB is origin-scoped.
	server: { host: '127.0.0.1', port: 5173, strictPort: true },
	test: {
		include: ['src/**/*.test.ts']
	}
});
