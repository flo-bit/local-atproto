import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import * as v from '@atcute/lexicons/validations';
import { openSpaces } from '@atmo-dev/local-atproto';
const SPACE_TYPE = 'com.example.page';
const NOTE = 'com.example.note';
// What `@atcute/lex-cli` generates for a record lexicon with `title`, `text` and an optional image blob.
const schema = v.record(
	v.string(),
	v.object({
		$type: v.literal(NOTE),
		title: v.string(),
		text: v.string(),
		image: v.optional(v.blob())
	})
);
const results = [];
const step = async (name, run) => {
	try {
		await run();
		results.push(['ok', name]);
		console.log(`ok   ${name}`);
	} catch (error) {
		results.push(['FAIL', name]);
		console.log(`FAIL ${name}\n     ${error?.stack ?? error}`);
	}
};

const devices = new Map();
async function open(device, user) {
	if (!devices.has(device)) devices.set(device, new IDBFactory());
	globalThis.indexedDB = devices.get(device);
	const data = await openSpaces({
		did: user.did,
		spaceType: SPACE_TYPE,
		syncDelay: 3_600_000,
		syncInterval: 3_600_000
	});
	try {
		await data.connect(user);
		await data.sync();
		return data;
	} catch (error) {
		await data.close();
		throw error;
	}
}
const note = (text) => ({ title: text, text });
const png = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10, 1, 2, 3, 4])], {
	type: 'image/png'
});

function finish() {
	const failed = results.filter(([status]) => status !== 'ok').length;
	console.log(`\n${results.length - failed}/${results.length} passed`);
	if (failed) process.exitCode = 1;
}
export { SPACE_TYPE, NOTE, schema, devices, open, note, png, step, finish };
