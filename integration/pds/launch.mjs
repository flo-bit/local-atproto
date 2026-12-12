import { runLane } from './lane.mjs';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const [, , engine, suite = 'run'] = process.argv;
if (
	!['cirrus', 'reference'].includes(engine) ||
	!['run', 'grants', 'shared', 'shared-browser'].includes(suite)
)
	throw new Error('Expected cirrus|reference [grants|shared|shared-browser]');

// Resolve the installed browser before isolating HOME. Do not inherit credentials,
// proxy settings, Node preloads, or a persistent sandbox directory.
const cache =
	process.platform === 'darwin'
		? join(homedir(), 'Library/Caches')
		: (process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'));
const dir = mkdtempSync(join(tmpdir(), 'local-atproto-'));
try {
	console.log(`${engine}: ${suite === 'grants' ? 'browser grants' : suite}`);
	await runLane(
		[
			'--import',
			join(import.meta.dirname, 'loopback.mjs'),
			join(
				import.meta.dirname,
				suite === 'shared-browser' ? 'sandbox/shared-browser.mjs' : `${suite}.mjs`
			)
		],
		{
			cwd: dir,
			stdio: 'inherit',
			env: {
				PATH: process.env.PATH,
				HOME: dir,
				TMPDIR: dir,
				ENGINE: engine,
				MINIFLARE_CACHE_DIR: dir,
				CLOUDFLARE_CF_FETCH_ENABLED: 'false',
				TERRARIUM_UNOWNED: 'refuse',
				PLAYWRIGHT_BROWSERS_PATH:
					process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(cache, 'ms-playwright')
			}
		}
	);
} finally {
	rmSync(dir, { recursive: true, force: true });
}
