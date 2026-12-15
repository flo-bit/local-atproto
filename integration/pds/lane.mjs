import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';

// Own a separate POSIX process group so cancellation also reaches workerd.
export async function runLane(args, options, timeout = 300_000) {
	const group = process.platform !== 'win32';
	const child = spawn(process.execPath, args, { ...options, detached: group });
	function signal(name) {
		if (!child.pid) return false;
		if (!group) return child.kill(name);
		try {
			return process.kill(-child.pid, name);
		} catch (error) {
			if (error.code !== 'ESRCH') throw error;
			return false;
		}
	}
	let stopped;
	let force;
	function stop(reason) {
		if (stopped) return;
		stopped = reason;
		signal('SIGTERM');
		force = setTimeout(() => signal('SIGKILL'), 3000);
	}
	const timer = setTimeout(() => stop('timeout'), timeout);
	process.on('SIGINT', stop);
	process.on('SIGTERM', stop);
	try {
		const [code, exitSignal] = await once(child, 'close');
		if (stopped || code !== 0) throw new Error(`PDS lane failed: ${stopped ?? exitSignal ?? code}`);
	} finally {
		clearTimeout(timer);
		clearTimeout(force);
		process.off('SIGINT', stop);
		process.off('SIGTERM', stop);
		// The leader may exit before a descendant that ignored SIGTERM.
		if (group && signal('SIGTERM')) {
			await delay(500);
			signal('SIGKILL');
		}
	}
}
