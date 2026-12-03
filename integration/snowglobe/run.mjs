// Private Notes against a real PDS on this machine, with real sign-in through the PDS's own
// consent screen. One disposable Snowglobe network (a PDS and a private PLC directory in
// Docker), the example's dev server, and a Chromium driven by Playwright.
//
//   node run.mjs [--https-port <port>] [--screenshots <dir>]
//
// Nothing outside this machine is contacted, and nothing on it is changed: the network gets
// a random name, its own certificate authority and state under .runs/, takes free ports
// (never 443, so `tailscale serve` and other networks are left alone), and is removed at the
// end (`down -v` only ever targets the generated definition). Only processes this script
// started are stopped, by the PIDs it recorded.
import { execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parse, stringify } from 'yaml';

const root = fileURLToPath(new URL('./', import.meta.url));
const example = resolve(root, '../../examples/private-notes');
process.chdir(root);
process.umask(0o077);
const argument = (name) => {
	const index = process.argv.indexOf(name);
	return index > 0 ? process.argv[index + 1] : undefined;
};

function freePort() {
	return new Promise((done, fail) => {
		const probe = createServer();
		probe.once('error', fail);
		probe.listen(0, '127.0.0.1', () => {
			const { port } = probe.address();
			probe.close(() => done(port));
		});
	});
}
const env = { ...process.env };
// A caller's settings must never point startup or cleanup at another network.
for (const key of Object.keys(env))
	if (/^(SG_|DEVNET_|SNOWGLOBE_|NOTES_)/.test(key)) delete env[key];
if (process.platform === 'darwin') {
	env.SG_BIND = '127.0.0.1';
	env.SG_ROUTER = 'off';
}

let child;
let interrupted = false;
for (const signal of ['SIGINT', 'SIGTERM'])
	process.on(signal, () => {
		interrupted = true;
		if (child?.pid)
			try {
				process.kill(-child.pid, signal);
			} catch {
				// Already gone.
			}
	});
function run(command, args, { optional = false, cwd = root, extra = {} } = {}) {
	if (interrupted && !optional) return Promise.reject(new Error('Interrupted'));
	return new Promise((done, fail) => {
		child = spawn(command, args, {
			cwd,
			env: { ...env, ...extra },
			stdio: 'inherit',
			detached: true
		});
		child.once('error', fail);
		child.once('exit', (code, signal) => {
			child = undefined;
			if (code === 0 || optional) done(code ?? 1);
			else
				fail(new Error(`${[command, ...args].slice(0, 4).join(' ')} failed (${signal ?? code})`));
		});
	});
}

let directory;
let started = false;
let server;
try {
	try {
		execFileSync('docker', ['info'], { stdio: 'ignore' });
	} catch {
		throw new Error('Docker is not running. Start Docker Desktop and retry.');
	}
	const httpsPort = argument('--https-port') ?? String(await freePort());
	if (!/^\d{4,5}$/.test(httpsPort)) throw new Error('--https-port takes a port above 1023.');
	const appPort = await freePort();
	const screenshots = resolve(argument('--screenshots') ?? 'test-results/screenshots');

	await mkdir('.runs', { recursive: true, mode: 0o700 });
	directory = await mkdtemp(resolve('.runs/run-'));
	const definition = parse(await readFile('snowglobe.yml', 'utf8'));
	// Short names keep the PDS host names within the proxy's limits.
	definition.globe = `n${randomBytes(5).toString('hex')}`;
	definition.lexicons.publish = resolve(example, 'lexicons');
	const domain = `${definition.globe}.local.snowglobe.at`;
	env.SG_FILE = resolve(directory, 'snowglobe.yml');
	await writeFile(env.SG_FILE, stringify(definition), { mode: 0o600 });
	// Snowglobe's certificate authority, account secrets and rendered files: this run's own.
	env.XDG_DATA_HOME = resolve(directory, 'state');
	env.SG_HTTPS_PORT = httpsPort;
	for (const name of [
		'SG_PROXY_PORT',
		'SG_MAILDEV_WEB_PORT',
		'SG_MAILDEV_SMTP_PORT',
		'SG_PLC_PORT'
	])
		env[name] = String(await freePort());

	console.log(
		`Network ${definition.globe} on https port ${httpsPort}; app on http://127.0.0.1:${appPort}`
	);
	started = true;
	await run('pnpm', ['exec', 'snowglobe', 'up']);

	// The example's own dev server, told where this network's PLC directory is.
	const log = resolve(directory, 'app.log');
	server = spawn(
		'pnpm',
		[
			'exec',
			'vite',
			'dev',
			'--force',
			'--host',
			'127.0.0.1',
			'--port',
			String(appPort),
			'--strictPort'
		],
		{
			cwd: example,
			env: { ...process.env, VITE_PLC_URL: `https://plc.${domain}` },
			stdio: [
				'ignore',
				(await import('node:fs')).openSync(log, 'a'),
				(await import('node:fs')).openSync(log, 'a')
			],
			detached: true
		}
	);
	console.log(`App dev server PID ${server.pid} (log: ${log})`);
	for (let attempt = 0; ; attempt++) {
		if (interrupted) throw new Error('Interrupted');
		if (
			await fetch(`http://127.0.0.1:${appPort}/`).then(
				(r) => r.ok,
				() => false
			)
		)
			break;
		if (attempt > 120 || server.exitCode !== null) throw new Error('The app did not start.');
		await new Promise((done) => setTimeout(done, 500));
	}

	await run(
		'pnpm',
		['exec', 'snowglobe', 'run', '--app', 'tests', '--', 'pnpm', 'exec', 'playwright', 'test'],
		{
			extra: {
				NOTES_APP_URL: `http://127.0.0.1:${appPort}`,
				NOTES_HTTPS_PORT: httpsPort,
				NOTES_TLS_CERT: resolve(env.XDG_DATA_HOME, 'snowglobe', definition.globe, 'https/leaf.crt'),
				NOTES_SCREENSHOTS: screenshots
			}
		}
	);
	console.log(`\nPassed. Screenshots: ${screenshots}`);
} catch (error) {
	console.error(error instanceof Error ? error.message : 'Failed');
	process.exitCode = 1;
} finally {
	if (server?.pid && server.exitCode === null)
		try {
			// The dev server this script started, and nothing else.
			process.kill(-server.pid, 'SIGTERM');
		} catch {
			// Already gone.
		}
	if (started) {
		const code = await run('pnpm', ['exec', 'snowglobe', 'down', '-v'], { optional: true });
		if (code) {
			process.exitCode = 1;
			console.error(`Teardown failed. The run is kept for repair in ${directory}`);
		} else await rm(directory, { recursive: true, force: true });
	} else if (directory) await rm(directory, { recursive: true, force: true });
}
