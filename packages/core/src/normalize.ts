import { isCid } from '@atcute/lexicons/syntax';
import { OutboxError } from './errors.js';
import { assertRecordKey, isLocalPlaceholder, isReservedLocalValue } from './references.js';
import type { StagedDelete, StagedPut, StagedWrite } from './types.js';

export function normalizeWrite(write: StagedWrite): StagedWrite {
	assertRecordKey(write);
	if (write.swapRecord !== undefined && write.swapRecord !== null && !isCid(write.swapRecord)) {
		throw invalid(`Invalid swapRecord CID for ${write.collection}/${write.rkey}`);
	}
	if (write.action === 'delete') {
		if (write.swapRecord === null) throw invalid('A delete cannot use a null swapRecord');
		const normalized: StagedDelete = {
			action: 'delete',
			collection: write.collection,
			rkey: write.rkey
		};
		if (write.swapRecord !== undefined) normalized.swapRecord = write.swapRecord;
		return normalized;
	}

	if (write.action !== 'put') {
		throw invalid('A staged write action must be "put" or "delete"');
	}
	if (!isPlainObject(write.record) || isReservedLocalValue(write.record))
		throw invalid('A staged record must be a plain object, not a placeholder');
	if (write.record.$type !== undefined && write.record.$type !== write.collection)
		throw invalid('Record $type must match its collection');

	const normalized: StagedPut = {
		action: 'put',
		collection: write.collection,
		rkey: write.rkey,
		record: normalizeValue(write.record, '$', new WeakSet()) as Record<string, unknown>
	};
	if (write.swapRecord !== undefined) normalized.swapRecord = write.swapRecord;
	return normalized;
}

export function normalizeWrites(writes: readonly StagedWrite[]): StagedWrite[] {
	const compacted = new Map<string, StagedWrite>();
	for (const input of writes) {
		const write = normalizeWrite(input);
		const key = JSON.stringify([write.collection, write.rkey]);
		compacted.delete(key);
		compacted.set(key, write);
	}
	return [...compacted.values()];
}

function normalizeValue(value: unknown, path: string, stack: WeakSet<object>): unknown {
	if (value === null || typeof value === 'string' || typeof value === 'boolean') {
		return value;
	}

	if (typeof value === 'number') {
		if (!Number.isSafeInteger(value)) {
			throw invalid(`ATProto numbers must be safe integers (${path})`);
		}
		return value;
	}

	if (value === undefined) return undefined;
	if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
		throw invalid(`Unsupported ATProto value at ${path}`);
	}

	if (isBlobValue(value)) {
		throw invalid(`Raw Blob/File found at ${path}; call outbox.addBlob() first`);
	}

	if (typeof value !== 'object') throw invalid(`Unsupported ATProto value at ${path}`);

	if (isReservedLocalValue(value)) {
		if (!isLocalPlaceholder(value)) throw invalid(`Malformed local placeholder at ${path}`);
		return { ...value };
	}

	if (stack.has(value)) throw invalid(`Cyclic record value at ${path}`);
	stack.add(value);
	try {
		if (Array.isArray(value)) {
			return value.map((item, index) => {
				if (item === undefined) throw invalid(`Undefined array item at ${path}[${index}]`);
				return normalizeValue(item, `${path}[${index}]`, stack);
			});
		}

		if (!isPlainObject(value)) {
			throw invalid(`Unsupported object type at ${path}`);
		}

		const output: Record<string, unknown> = {};
		for (const [key, item] of Object.entries(value)) {
			if (item === undefined) continue;
			Object.defineProperty(output, key, {
				value: normalizeValue(item, `${path}.${key}`, stack),
				enumerable: true,
				writable: true,
				configurable: true
			});
		}
		return output;
	} finally {
		stack.delete(value);
	}
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
	if (typeof value !== 'object' || value === null) return false;
	const prototype = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
}

function isBlobValue(value: unknown): boolean {
	return (
		(typeof Blob !== 'undefined' && value instanceof Blob) ||
		(typeof File !== 'undefined' && value instanceof File)
	);
}

function invalid(message: string): OutboxError {
	return new OutboxError('invalid-record', message, { retryable: false });
}
