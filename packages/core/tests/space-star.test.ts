import { describe, expect, it } from 'vitest';
import { encode, toBytes } from '@atcute/cbor';
import { createSync, toString as cidString } from '@atcute/cid';
import { sha256 } from '@noble/hashes/sha2.js';
import { decodeSpaceRepo, parseSpaceCommit, readBoundedStream } from '../src/space-star.js';
import { note } from './personal-helpers.js';
import { archive, expected, REV, concat, frame } from './space-fixtures.js';

describe('owner OAuth STAR snapshots', () => {
	it('decodes a complete repo and normalizes CBOR CID/bytes wrappers', () => {
		const blob = {
			$type: 'blob',
			ref: { $link: cidString(createSync(0x55, new Uint8Array([1]))) },
			mimeType: 'image/png',
			size: 1
		};
		const bytes = archive([
			[
				'com.example.note/one',
				{ ...note('one'), image: blob, bytes: toBytes(new Uint8Array([1, 2])) }
			],
			['com.example.note/two', note('two')]
		]);
		expect(decodeSpaceRepo(bytes, expected)).toMatchObject({
			revision: REV,
			records: [
				{
					collection: 'com.example.note',
					rkey: 'one',
					record: { image: blob, bytes: { $bytes: 'AQI' } }
				},
				{ rkey: 'two' }
			]
		});
	});
	it('accepts the empty set digest fixed by the upstream test vector', () => {
		expect(Buffer.from(sha256(new Uint8Array(2048))).toString('hex')).toBe(
			'e5a00aa9991ac8a5ee3109844d84a55583bd20572ad3ffcd42792f3c36b183ad'
		);
		expect(decodeSpaceRepo(archive(), expected).records).toEqual([]);
	});
	it('rejects truncation at a complete pair boundary by verifying the final set hash', () => {
		const one = archive([['com.example.note/one', note('one')]]);
		const two = archive([
			['com.example.note/one', note('one')],
			['com.example.note/two', note('two')]
		]);
		expect(() => decodeSpaceRepo(two.subarray(0, one.length), expected)).toThrow(/digest/);
	});
	it('rejects corrupted data, wrong identity, wrong profile and out-of-order or duplicate paths', () => {
		for (const bytes of [
			archive([], { repo: 'did:plc:bob' }),
			archive([], { space: 'at://elsewhere' }),
			archive([], { $type: 'wrong' }),
			archive([], { ver: 2 }),
			archive([], { data: toBytes(new Uint8Array(32)) }),
			archive([
				['com.example.note/z', note('z')],
				['com.example.note/a', note('a')]
			]),
			archive([
				['com.example.note/a', note('a')],
				['com.example.note/a', note('a')]
			]),
			archive([['bad/path/extra', note('bad')]])
		])
			expect(() => decodeSpaceRepo(bytes, expected)).toThrow();
	});
	it('rejects malformed framing, noncanonical lengths, oversized records and bounded repo sizes', () => {
		const valid = archive();
		expect(() => decodeSpaceRepo(valid.subarray(0, valid.length - 1), expected)).toThrow();
		expect(() =>
			decodeSpaceRepo(
				concat(new Uint8Array([0x2a, 0x6c, 1, 0, 0x80, 0]), new Uint8Array()),
				expected
			)
		).toThrow(/Noncanonical/);
		expect(() =>
			decodeSpaceRepo(archive([['com.example.note/huge', note('x'.repeat(1024 * 1024))]]), expected)
		).toThrow(/Oversized/);
		expect(() => decodeSpaceRepo(valid, expected, 5)).toThrow();
	});
	it('rejects noncanonical CBOR metadata', () => {
		// An indefinite-length CBOR map is not canonical DRISL, regardless of its contents.
		const bytes = concat(new Uint8Array([0x2a, 0x6c, 1, 0]), frame(new Uint8Array([0xbf, 0xff])));
		expect(() => decodeSpaceRepo(bytes, expected)).toThrow();
	});
	it('validates JSON commit bytes and identity', () => {
		const commit = {
			ver: 1,
			repo: expected.did,
			space: expected.space,
			rev: REV,
			data: { $bytes: Buffer.from(new Uint8Array(32)).toString('base64') }
		};
		expect(parseSpaceCommit(commit, expected).rev).toBe(REV);
		expect(() => parseSpaceCommit({ ...commit, rev: 'nope' }, expected)).toThrow();
	});
	it('bounds streams and cancels failed or aborted reads', async () => {
		let cancelled = false;
		const stream = new ReadableStream<Uint8Array>({
			pull(c) {
				c.enqueue(new Uint8Array(8));
			},
			cancel() {
				cancelled = true;
			}
		});
		await expect(readBoundedStream(stream, 7, new AbortController().signal)).rejects.toMatchObject({
			code: 'invalid-snapshot'
		});
		expect(cancelled).toBe(true);
		const controller = new AbortController();
		const pending = readBoundedStream(new ReadableStream(), 10, controller.signal);
		controller.abort();
		await expect(pending).rejects.toThrow();
	});
});
