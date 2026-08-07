import { isNsid, isRecordKey } from '@atcute/lexicons/syntax';
import type {
	LocalBlobRef,
	LocalDidRef,
	LocalPlaceholder,
	LocalUriRef,
	RepoRecordKey
} from './types.js';

export const LOCAL_VALUE_KEY = '$atprotoLocal' as const;

export function localDid(): LocalDidRef {
	return Object.freeze({ $atprotoLocal: 'did' });
}

export function localUri(key: RepoRecordKey): LocalUriRef {
	assertRecordKey(key);
	return Object.freeze({
		$atprotoLocal: 'uri',
		collection: key.collection,
		rkey: key.rkey
	});
}

export function isLocalDidRef(value: unknown): value is LocalDidRef {
	return isObject(value) && value.$atprotoLocal === 'did' && Object.keys(value).length === 1;
}

export function isLocalUriRef(value: unknown): value is LocalUriRef {
	return (
		isObject(value) &&
		value.$atprotoLocal === 'uri' &&
		isNsid(value.collection) &&
		isRecordKey(value.rkey) &&
		Object.keys(value).length === 3
	);
}

export function isLocalBlobRef(value: unknown): value is LocalBlobRef {
	return (
		isObject(value) &&
		value.$atprotoLocal === 'blob' &&
		typeof value.key === 'string' &&
		/^sha256:[a-f0-9]{64}$/.test(value.key) &&
		typeof value.mimeType === 'string' &&
		value.mimeType.length > 0 &&
		typeof value.size === 'number' &&
		Number.isSafeInteger(value.size) &&
		value.size >= 0 &&
		Object.keys(value).length === 4
	);
}

export function isLocalPlaceholder(value: unknown): value is LocalPlaceholder {
	return isLocalDidRef(value) || isLocalUriRef(value) || isLocalBlobRef(value);
}

export function isReservedLocalValue(value: unknown): boolean {
	return isObject(value) && LOCAL_VALUE_KEY in value;
}

export function assertRecordKey(key: RepoRecordKey): void {
	if (!isNsid(key.collection)) {
		throw new TypeError(`Invalid ATProto collection NSID: ${String(key.collection)}`);
	}
	if (!isRecordKey(key.rkey)) {
		throw new TypeError(`Invalid ATProto record key: ${String(key.rkey)}`);
	}
}

export function createLocalBlobRef(input: {
	key: `sha256:${string}`;
	mimeType: string;
	size: number;
}): LocalBlobRef {
	const ref: LocalBlobRef = {
		$atprotoLocal: 'blob',
		key: input.key,
		mimeType: input.mimeType,
		size: input.size
	};
	if (!isLocalBlobRef(ref)) throw new TypeError('Invalid local blob metadata');
	return Object.freeze(ref);
}

export function collectLocalBlobRefs(value: unknown): LocalBlobRef[] {
	const refs = new Map<string, LocalBlobRef>();
	walk(value, (candidate) => {
		if (isLocalBlobRef(candidate)) refs.set(candidate.key, candidate);
	});
	return [...refs.values()];
}

export function walk(value: unknown, visit: (value: unknown) => void): void {
	visit(value);
	if (Array.isArray(value)) {
		for (const item of value) walk(item, visit);
		return;
	}
	if (!isObject(value) || isLocalPlaceholder(value)) return;
	for (const item of Object.values(value)) walk(item, visit);
}

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === 'object' && value !== null;
}
