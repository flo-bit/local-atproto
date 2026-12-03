import { encode, toBytes } from '@atcute/cbor';
import { createSync, toString as cidString } from '@atcute/cid';
import { blake3 } from '@noble/hashes/blake3.js';
import { sha256 } from '@noble/hashes/sha2.js';
const ALICE = 'did:plc:alice';
const SPACE_TYPE = 'com.example.personal';

export const expected = { did: ALICE, space: `at://${ALICE}/space/${SPACE_TYPE}/main` };
export const REV = '3jzfcijpj2z2a';
export function frame(value: Uint8Array) {
	const length: number[] = [];
	let n = value.length;
	do {
		const byte = n % 128;
		n = Math.floor(n / 128);
		length.push(byte + (n ? 128 : 0));
	} while (n);
	return concat(new Uint8Array(length), value);
}
export function concat(...values: Uint8Array[]) {
	const bytes = new Uint8Array(values.reduce((sum, v) => sum + v.length, 0));
	let offset = 0;
	for (const value of values) {
		bytes.set(value, offset);
		offset += value.length;
	}
	return bytes;
}
/** STAR-lite and LtHash fixture builder, directly following the branch's wire profile. */
export function archive(
	rows: Array<[string, Record<string, unknown>]> = [],
	overrides: Record<string, unknown> = {}
) {
	return rawArchive(
		rows.map(([path, record]) => [path, encode(record)]),
		overrides
	);
}
/** Raw-byte variant for archives whose digest is valid but record encoding is not canonical. */
export function rawArchive(
	rows: Array<[string, Uint8Array]>,
	overrides: Record<string, unknown> = {}
) {
	const state = new Uint8Array(2048);
	const lanes = new DataView(state.buffer);
	const pairs: Uint8Array[] = [];
	for (const [path, value] of rows) {
		const cid = cidString(createSync(0x71, value));
		const contribution = blake3(new TextEncoder().encode(`${path}/${cid}`), { dkLen: 2048 });
		const add = new DataView(contribution.buffer, contribution.byteOffset, contribution.byteLength);
		for (let i = 0; i < 2048; i += 2)
			lanes.setUint16(i, (lanes.getUint16(i, true) + add.getUint16(i, true)) & 0xffff, true);
		pairs.push(frame(new TextEncoder().encode(path)), frame(value));
	}
	const metadata = {
		$type: 'atproto-space-repo',
		ver: 1,
		repo: expected.did,
		space: expected.space,
		rev: REV,
		data: toBytes(sha256(state)),
		...overrides
	};
	return concat(new Uint8Array([0x2a, 0x6c, 1, 0]), frame(encode(metadata)), ...pairs);
}
