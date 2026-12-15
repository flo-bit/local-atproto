import assert from 'node:assert/strict';
import { engine } from './sandbox/network.mjs';

// Reference returns a cursor even after the last full page. Cirrus knows it's done.
export function checkPages(pages, expected, counts, downloads) {
	const n = expected.length;
	const total = engine === 'cirrus' ? Math.ceil(n / 100) : Math.floor(n / 100) + 1;
	assert.equal(pages.length, total);
	const seen = new Set();
	let cursor;
	for (const [i, page] of pages.entries()) {
		assert.equal(page.spaces.length, Math.min(100, n - i * 100));
		assert.equal(page.limit, '100');
		assert.equal(page.cursor, cursor);
		assert.ok(!seen.has(cursor));
		seen.add(cursor);
		cursor = page.next;
		if (cursor !== undefined) assert.ok(typeof cursor === 'string' && cursor.length > 0);
	}
	assert.equal(cursor, undefined);
	assert.deepEqual(pages.flatMap((page) => page.spaces).sort(), expected);
	const calls = { 'com.atproto.space.listSpaces': total };
	if (downloads) {
		calls['com.atproto.space.getSpace'] = downloads;
		calls['com.atproto.space.getRepo'] = downloads;
	}
	assert.deepEqual(counts, calls);
}
