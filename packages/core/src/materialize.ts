import type { Blob as AtprotoBlob, Did } from '@atcute/lexicons';
import { OutboxError } from './errors.js';
import {
	isLocalBlobRef,
	isLocalDidRef,
	isLocalPlaceholder,
	isLocalUriRef,
	isReservedLocalValue
} from './references.js';

export interface MaterializeOptions {
	targetDid: Did;
	blobs?: ReadonlyMap<string, AtprotoBlob> | Record<string, AtprotoBlob>;
}

/** Materializes a copy; it never mutates the staged record. */
export function materializeRecord(
	record: Record<string, unknown>,
	options: MaterializeOptions
): Record<string, unknown> {
	const blobs = asMap(options.blobs);
	return materialize(record, options.targetDid, blobs, '$') as Record<string, unknown>;
}

function materialize(
	value: unknown,
	targetDid: Did,
	blobs: ReadonlyMap<string, AtprotoBlob>,
	path: string
): unknown {
	if (isLocalDidRef(value)) return targetDid;
	if (isLocalUriRef(value)) return `at://${targetDid}/${value.collection}/${value.rkey}`;
	if (isLocalBlobRef(value)) {
		const blob = blobs.get(value.key);
		if (!blob) {
			throw new OutboxError('missing-asset', `No uploaded blob for ${value.key} at ${path}`, {
				assetKey: value.key,
				retryable: false
			});
		}
		return structuredClone(blob);
	}
	if (isReservedLocalValue(value) && !isLocalPlaceholder(value)) {
		throw new OutboxError('invalid-record', `Malformed local placeholder at ${path}`);
	}
	if (Array.isArray(value)) {
		return value.map((item, index) => materialize(item, targetDid, blobs, `${path}[${index}]`));
	}
	if (typeof value === 'object' && value !== null) {
		const output: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			Object.defineProperty(output, key, {
				value: materialize(item, targetDid, blobs, `${path}.${key}`),
				enumerable: true,
				writable: true,
				configurable: true
			});
		}
		return output;
	}
	return value;
}

function asMap(value: MaterializeOptions['blobs']): ReadonlyMap<string, AtprotoBlob> {
	if (!value) return new Map();
	return value instanceof Map ? value : new Map(Object.entries(value));
}
