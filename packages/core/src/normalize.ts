import { SpacesError, type AtprotoBlob } from './types.js';

/** Copy only lexicon JSON values. Blob/File objects, floats, cycles and class instances are refused. */
export function normalizeRecord(record: Record<string, unknown>): Record<string, unknown> {
	const stack = new WeakSet<object>();
	const invalid = (): never => {
		throw new SpacesError(
			'invalid-record',
			'Record contains a value outside the ATProto data model. Add Blob/File bytes through data.blobs.add().'
		);
	};
	const copy = (value: unknown): unknown => {
		if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
		if (typeof value === 'number') return Number.isSafeInteger(value) ? value : invalid();
		if (!value || typeof value !== 'object' || stack.has(value)) return invalid();
		stack.add(value);
		try {
			if (Array.isArray(value)) return Array.from(value, copy);
			if (
				Object.getPrototypeOf(value) !== Object.prototype &&
				Object.getPrototypeOf(value) !== null
			)
				return invalid();
			return Object.fromEntries(
				Object.entries(value)
					.filter(([, v]) => v !== undefined)
					.map(([k, v]) => [k, copy(v)])
			);
		} finally {
			stack.delete(value);
		}
	};
	return copy(record) as Record<string, unknown>;
}
/** Lexicon JSON has no floating-point/undefined values; compare objects without key-order dependence. */
export function equalRecords(a: unknown, b: unknown): boolean {
	if (a === b) return true;
	if (
		!a ||
		!b ||
		typeof a !== 'object' ||
		typeof b !== 'object' ||
		Array.isArray(a) !== Array.isArray(b)
	)
		return false;
	const left = Object.entries(a),
		right = Object.keys(b);
	return (
		left.length === right.length &&
		left.every(
			([k, v]) => Object.hasOwn(b, k) && equalRecords(v, (b as Record<string, unknown>)[k])
		)
	);
}
export function isBlobRef(value: unknown): value is AtprotoBlob {
	if (!value || typeof value !== 'object') return false;
	const blob = value as Record<string, unknown>;
	const ref = blob.ref as Record<string, unknown> | undefined;
	return (
		blob.$type === 'blob' &&
		!!ref &&
		typeof ref === 'object' &&
		typeof ref.$link === 'string' &&
		typeof blob.mimeType === 'string' &&
		typeof blob.size === 'number'
	);
}
/** Every blob reference in a record value, in document order. */
export function collectBlobRefs(value: unknown, into: AtprotoBlob[] = []): AtprotoBlob[] {
	if (isBlobRef(value)) into.push(value);
	else if (value && typeof value === 'object')
		for (const child of Object.values(value)) collectBlobRefs(child, into);
	return into;
}
export function replaceBlobRefs(
	value: unknown,
	replace: (ref: AtprotoBlob) => AtprotoBlob
): unknown {
	if (isBlobRef(value)) return replace(value);
	if (Array.isArray(value)) return value.map((v) => replaceBlobRefs(v, replace));
	if (value !== null && typeof value === 'object')
		return Object.fromEntries(
			Object.entries(value).map(([k, v]) => [k, replaceBlobRefs(v, replace)])
		);
	return value;
}
