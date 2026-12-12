import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const [, , engine, suite = 'run'] = process.argv;
if (!['cirrus', 'reference'].includes(engine) || !['run', 'grants'].includes(suite))
	throw new Error('Expected cirrus|reference [grants]');

// Resolve the installed browser before isolating HOME. Do not inherit credentials,
// proxy settings, Node preloads, or a persistent sandbox directory.
const cache =
	process.platform === 'darwin'
		? join(homedir(), 'Library/Caches')
		: (process.env.XDG_CACHE_HOME ?? join(homedir(), '.cache'));
const dir = mkdtempSync(join(tmpdir(), 'local-atproto-'));
try {
	console.log(`${engine}: ${suite === 'run' ? 'Spaces' : 'browser grants'}`);
	const result = spawnSync(
		process.execPath,
		[
			'--import',
			join(import.meta.dirname, 'loopback.mjs'),
			join(import.meta.dirname, `${suite}.mjs`)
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
	if (result.error) throw result.error;
	process.exitCode = result.status ?? 1;
} finally {
	rmSync(dir, { recursive: true, force: true });
}
