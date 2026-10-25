import { defineConfig } from 'tsdown';

export default defineConfig({
	entry: ['src/index.ts', 'src/atcute.ts', 'src/spaces.ts'],
	format: ['esm'],
	dts: true,
	deps: { neverBundle: true },
	sourcemap: true,
	clean: true
});
