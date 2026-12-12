import { defineConfig } from 'tsdown';

export default defineConfig({
	entry: {
		index: 'src/index.ts',
		testing: 'src/testing.ts',
		shared: 'src/shared-entry.ts',
		'shared-testing': 'src/shared-testing.ts'
	},
	format: ['esm'],
	dts: true,
	// Keep the released Groups adapter in a lazy chunk with its own lexicons 3 syntax.
	// Otherwise consumers with the owner API's lexicons 2 resolve an incompatible peer
	// for @atcute/space and cannot even import the adapter (missing isSpaceRef).
	deps: {
		neverBundle: true,
		alwaysBundle: (id, importer) =>
			/^@atmo-dev\/groups(\/|$)/.test(id) ||
			/^@atcute\/space(\/|$)/.test(id) ||
			(id === '@atcute/lexicons/syntax' && !!importer?.includes('node_modules'))
	},
	sourcemap: true,
	clean: true
});
