import { PersonalDataError } from './personal-types.js';
import { isLocalBlobRef } from './references.js';

/** Copy only lexicon JSON values and our one supported placeholder. */
export function normalizeRecord(record: Record<string, unknown>): Record<string, unknown> {
	const stack = new WeakSet<object>();
	const invalid = (): never => {
		throw new PersonalDataError(
			'invalid-record',
			'Record contains a value outside the ATProto data model. Add Blob/File bytes through data.blobs.add().'
		);
	};
	const copy = (value: unknown): unknown => {
		if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
		if (typeof value === 'number') return Number.isSafeInteger(value) ? value : invalid();
		if (!value || typeof value !== 'object' || stack.has(value)) return invalid();
		if ('$atprotoLocal' in value) return isLocalBlobRef(value) ? { ...value } : invalid();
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
