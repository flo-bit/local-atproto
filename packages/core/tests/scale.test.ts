import 'fake-indexeddb/auto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ALICE, MockPds, NOTE, closeAll, connected, note, schema, uri } from './helpers.js';

afterEach(closeAll);
const LIST = 'com.atproto.space.listSpaces';

/** Request counts against the mock server. The same numbers are measured against the reference PDS in integration/pds. */
describe.each([1, 50, 500])('%i spaces', (n) => {
	it('costs one listing per idle pass and one fetch per changed space', async () => {
		const pds = new MockPds();
		const a = await connected('a', pds);
		const notes = a.collection(schema);
		const keys = Array.from({ length: n }, (_, i) => `p${String(i).padStart(4, '0')}`);
		await a.batch(
			keys.flatMap((key) => [
				{ type: 'create-space' as const, key },
				notes.putOp(key, 'self', note(key))
			])
		);
		pds.reset();
		// Network counts alone miss quadratic work cloning every dirty value for each space.
		const reads = vi.spyOn(IDBIndex.prototype, 'getAll');
		try {
			await a.sync();
			expect(
				reads.mock.contexts.filter((index) => index instanceof IDBIndex && index.name === 'dirty')
					.length
			).toBeLessThanOrEqual(1);
		} finally {
			reads.mockRestore();
		}
		expect(pds.requests).toEqual({
			[LIST]: 1,
			'com.atproto.space.createSpace': n,
			'com.atproto.space.putRecord': n
		});
		const pages = Math.floor(n / 100) + 1;

		pds.reset();
		await a.sync();
		expect(pds.requests).toEqual({ [LIST]: pages });

		pds.reset();
		const b = await connected('b', pds);
		// A new device checks each space's policy once, then downloads it.
		expect(pds.requests).toEqual({
			[LIST]: pages,
			'com.atproto.space.getSpace': n,
			'com.atproto.space.getRepo': n
		});
		expect(b.getSyncState()).toMatchObject({ spaceCount: n, loadingSpaces: 0 });
		const started = performance.now();
		expect((await b.collection(schema).list()).length).toBe(n);
		expect(performance.now() - started).toBeLessThan(500);

		await pds.put(uri(keys[0]!), ALICE, NOTE, 'self', { $type: NOTE, title: 'x', text: 'changed' });
		pds.reset();
		await b.sync();
		// A changed space has its policy read along with its content.
		expect(pds.requests).toEqual({
			[LIST]: pages,
			'com.atproto.space.getSpace': 1,
			'com.atproto.space.getRepo': 1
		});

		await b.collection(schema).put(keys.at(-1)!, 'self', note('edited'));
		pds.reset();
		await b.sync();
		// Before a write the space's state is asked again, not taken from the listing.
		// ... with its policy read alongside.
		expect(pds.requests).toEqual({
			[LIST]: pages,
			'com.atproto.space.getLatestCommit': 1,
			'com.atproto.space.getSpace': 1,
			'com.atproto.space.putRecord': 1
		});
	}, 60_000);
});
