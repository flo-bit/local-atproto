// Test-process guard, not installed by the library. Fail on external network
// attempts even when dependencies catch the error or retry in the background.
import { Socket } from 'node:net';
import dns from 'node:dns';
import { syncBuiltinESMExports } from 'node:module';

function check(host) {
	if (host === '127.0.0.1' || host === '::1' || host === 'localhost') return;
	process.exitCode = 1;
	throw new Error(`Unexpected non-loopback destination: ${host}`);
}
const connect = Socket.prototype.connect;
Socket.prototype.connect = function (...args) {
	const [options, host] = Array.isArray(args[0]) ? args[0] : args;
	if (typeof options === 'object' && !options.path) check(options.host ?? 'localhost');
	// Node treats nonnegative numeric strings as ports, other strings as pipe paths.
	else if (typeof options === 'number' || (typeof options === 'string' && Number(options) >= 0))
		check(typeof host === 'string' ? host : 'localhost');
	return connect.apply(this, args);
};
for (const api of [dns, dns.promises, dns.Resolver.prototype, dns.promises.Resolver.prototype]) {
	for (const key of Object.getOwnPropertyNames(api)) {
		if (!/^(lookup|resolve|reverse)/.test(key)) continue;
		const original = api[key];
		api[key] = function (host, ...args) {
			check(host);
			return original.call(this, host, ...args);
		};
	}
}
syncBuiltinESMExports();
