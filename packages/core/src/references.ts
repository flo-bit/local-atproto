import { fromString } from '@atcute/cid';
import type { LocalBlobRef } from './personal-types.js';

export function isLocalBlobRef(value: unknown): value is LocalBlobRef {
	if (!value || typeof value !== 'object') return false;
	const ref = value as Record<string, unknown>;
	try {
		return (
			ref.$atprotoLocal === 'blob' &&
			typeof ref.key === 'string' &&
			fromString(ref.key).codec === 0x55 &&
			typeof ref.mimeType === 'string' &&
			ref.mimeType.length > 0 &&
			Number.isSafeInteger(ref.size) &&
			(ref.size as number) >= 0 &&
			Object.keys(ref).length === 4
		);
	} catch {
		return false;
	}
}
export function createLocalBlobRef(key: string, mimeType: string, size: number): LocalBlobRef {
	const ref = { $atprotoLocal: 'blob' as const, key, mimeType, size };
	if (!isLocalBlobRef(ref)) throw new TypeError('Invalid local blob metadata.');
	return Object.freeze(ref);
}
export function collectLocalBlobRefs(value: unknown): LocalBlobRef[] {
	const refs: LocalBlobRef[] = [];
	const walk = (value: unknown) => {
		if (isLocalBlobRef(value)) refs.push(value);
		else if (value && typeof value === 'object')
			for (const child of Object.values(value)) walk(child);
	};
	walk(value);
	return refs;
}
