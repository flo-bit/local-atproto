import { describe, expect, it } from 'vitest';
import { encode, toBytes } from '@atcute/cbor';
import { createSync, toString as cidString } from '@atcute/cid';
import { encode as encodeReference } from '@atproto/lex-cbor';
import { readStar, STAR_MAGIC, writeStar } from '@atproto/space';
import { sha256 } from '@noble/hashes/sha2.js';
import { decodeSpaceRepo, parseSpaceCommit, readBoundedStream } from '../src/space-star.js';
import { note } from './personal-helpers.js';
import { archive, rawArchive, expected, REV, concat, frame } from './space-fixtures.js';

// Offsets of canonical, valid test fixtures; no production framing parser is duplicated.
async function fixtureLayout(bytes: Uint8Array) {
	const star = await readStar([bytes]);
	try {
		const metadata = encodeReference(star.meta);
		const dataStart = STAR_MAGIC.length + frame(metadata).length - metadata.length;
		const entryStart = dataStart + metadata.length;
		const { key, value } = (await star.pairs.next()).value!;
		const keyStart = entryStart + frame(key).length - key.length;
		const keyEnd = keyStart + key.length;
		const valueStart = keyEnd + frame(value).length - value.length;
		return {
			meta: star.meta,
			dataStart,
			keyStart,
			keyEnd,
			valueStart,
			valueEnd: valueStart + value.length
		};
	} finally {
		await star[Symbol.asyncDispose]();
	}
}

const invalidSnapshot = expect.objectContaining({ code: 'invalid-snapshot' });

describe('owner OAuth STAR snapshots', () => {
	it('decodes a complete repo and normalizes CBOR CID/bytes wrappers', async () => {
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
		expect(await decodeSpaceRepo(bytes, expected)).toMatchObject({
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
	it('reads reference writer output with multi-byte key and value lengths', async () => {
		const rkey = 'a'.repeat(128);
		const path = `com.example.note/${rkey}`;
		const record = note('x'.repeat(256));
		// The independent fixture builder supplies the expected repo digest.
		const { meta } = await fixtureLayout(archive([[path, record]]));
		const chunks: Uint8Array[] = [];
		for await (const chunk of writeStar(meta, [
			{ key: new TextEncoder().encode(path), value: encode(record) }
		]))
			chunks.push(chunk);
		expect(await decodeSpaceRepo(concat(...chunks), expected)).toEqual({
			revision: REV,
			records: [{ collection: 'com.example.note', rkey, record }]
		});
	});
	it('accepts the empty set digest fixed by the upstream test vector', async () => {
		expect(Buffer.from(sha256(new Uint8Array(2048))).toString('hex')).toBe(
			'e5a00aa9991ac8a5ee3109844d84a55583bd20572ad3ffcd42792f3c36b183ad'
		);
		expect((await decodeSpaceRepo(archive(), expected)).records).toEqual([]);
	});
	it('rejects truncation at a complete pair boundary by verifying the final set hash', async () => {
		const one = archive([['com.example.note/one', note('one')]]);
		const two = archive([
			['com.example.note/one', note('one')],
			['com.example.note/two', note('two')]
		]);
		await expect(decodeSpaceRepo(two.subarray(0, one.length), expected)).rejects.toMatchObject(
			invalidSnapshot
		);
	});
	it('rejects corrupted data, wrong identity, wrong profile and out-of-order or duplicate paths', async () => {
		for (const bytes of [
			archive([], { repo: 'did:plc:bob' }),
			archive([], { space: 'at://elsewhere' }),
			archive([], { $type: 'wrong' }),
			archive([], { ver: 2 }),
			archive([], { rev: 'not-a-tid' }),
			archive([], { data: toBytes(new Uint8Array(31)) }),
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
			await expect(decodeSpaceRepo(bytes, expected)).rejects.toMatchObject(invalidSnapshot);
	});
	it('rejects malformed framing, noncanonical lengths, oversized records and bounded repo sizes', async () => {
		const valid = archive();
		for (const bytes of [
			valid.subarray(0, valid.length - 1),
			concat(STAR_MAGIC, Uint8Array.of(0x80, 0)),
			archive([['com.example.note/huge', note('x'.repeat(1024 * 1024))]])
		])
			await expect(decodeSpaceRepo(bytes, expected)).rejects.toMatchObject(invalidSnapshot);
		await expect(decodeSpaceRepo(valid, expected, 5)).rejects.toMatchObject(invalidSnapshot);
	});
	it.each(['metadata', 'key', 'value'] as const)(
		'rejects a nonminimal %s length even with an otherwise valid archive',
		async (part) => {
			const valid = archive([['com.example.note/one', note('one')]]);
			const offsets = await fixtureLayout(valid);
			const end =
				part === 'metadata'
					? offsets.dataStart
					: part === 'key'
						? offsets.keyStart
						: offsets.valueStart;
			const padded = concat(
				valid.subarray(0, end - 1),
				Uint8Array.of(valid[end - 1]! | 0x80, 0),
				valid.subarray(end)
			);
			await expect(decodeSpaceRepo(padded, expected)).rejects.toMatchObject(invalidSnapshot);
		}
	);
	it('keeps the tighter metadata cap and rejects oversized record paths', async () => {
		for (const bytes of [
			archive([], { padding: 'x'.repeat(64 * 1024) }),
			archive([['x'.repeat(2049), note('one')]])
		])
			await expect(decodeSpaceRepo(bytes, expected)).rejects.toMatchObject(invalidSnapshot);
	});
	it('rejects invalid magic, overlong varints, truncated pairs and trailing garbage', async () => {
		const valid = archive([['com.example.note/one', note('one')]]);
		const offsets = await fixtureLayout(valid);
		for (const bytes of [
			new Uint8Array(),
			concat(Uint8Array.of(0), valid.subarray(1)),
			concat(STAR_MAGIC, new Uint8Array(6).fill(0x80)),
			valid.subarray(0, offsets.dataStart - 1),
			valid.subarray(0, offsets.keyEnd),
			valid.subarray(0, offsets.valueEnd - 1),
			concat(valid, Uint8Array.of(0x80))
		])
			await expect(decodeSpaceRepo(bytes, expected)).rejects.toMatchObject(invalidSnapshot);
	});
	it('rejects noncanonical CBOR metadata', async () => {
		const bytes = concat(STAR_MAGIC, frame(Uint8Array.of(0xbf, 0xff)));
		await expect(decodeSpaceRepo(bytes, expected)).rejects.toMatchObject(invalidSnapshot);
	});
	it('rejects noncanonical records even when their raw-byte LtHash matches', async () => {
		// { b: 1, a: 2 }, with map keys in noncanonical order.
		const bytes = rawArchive([
			['com.example.note/one', Uint8Array.of(0xa2, 0x61, 0x62, 0x01, 0x61, 0x61, 0x02)]
		]);
		await expect(decodeSpaceRepo(bytes, expected)).rejects.toMatchObject({
			code: 'invalid-snapshot',
			message: 'Invalid or noncanonical record encoding.'
		});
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
		await expect(readBoundedStream(stream, 7, new AbortController().signal)).rejects.toMatchObject(
			invalidSnapshot
		);
		expect(cancelled).toBe(true);
		const controller = new AbortController();
		const pending = readBoundedStream(new ReadableStream(), 10, controller.signal);
		controller.abort();
		await expect(pending).rejects.toThrow();
	});
});
