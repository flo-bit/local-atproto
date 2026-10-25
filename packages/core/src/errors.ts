import type { PublicationErrorCode, RepoRecordKey, SerializedPublicationError } from './types.js';

export class OutboxError extends Error {
	readonly code: PublicationErrorCode;
	readonly retryable: boolean;
	readonly record?: RepoRecordKey;
	readonly assetKey?: string;
	readonly details?: unknown;

	constructor(
		code: PublicationErrorCode,
		message: string,
		options: {
			retryable?: boolean;
			record?: RepoRecordKey;
			assetKey?: string;
			details?: unknown;
			cause?: unknown;
		} = {}
	) {
		super(message, options.cause === undefined ? undefined : { cause: options.cause });
		this.name = 'OutboxError';
		this.code = code;
		this.retryable = options.retryable ?? false;
		if (options.record !== undefined)
			this.record = { collection: options.record.collection, rkey: options.record.rkey };
		if (options.assetKey !== undefined) this.assetKey = options.assetKey;
		if (options.details !== undefined) this.details = options.details;
	}

	toJSON(): SerializedPublicationError {
		const result: SerializedPublicationError = {
			code: this.code,
			message: this.message,
			retryable: this.retryable
		};
		if (this.record !== undefined) result.record = this.record;
		if (this.assetKey !== undefined) result.assetKey = this.assetKey;
		if (this.details !== undefined) {
			try {
				result.details = structuredClone(this.details);
			} catch {
				/* Adapter details must never prevent durable error recording. */
			}
		}
		return result;
	}
}

export function toOutboxError(error: unknown, fallbackCode: PublicationErrorCode): OutboxError {
	if (error instanceof OutboxError) return error;
	if (isAbortError(error)) {
		return new OutboxError('aborted', 'Publication was aborted', {
			retryable: true,
			cause: error
		});
	}
	if (isQuotaError(error)) {
		return new OutboxError('quota', 'Browser storage quota was exceeded', {
			retryable: false,
			cause: error
		});
	}
	const message = error instanceof Error ? error.message : String(error);
	return new OutboxError(fallbackCode, message || 'local-atproto operation failed', {
		retryable: fallbackCode === 'network' || fallbackCode === 'storage-error',
		cause: error
	});
}

export function isAbortError(error: unknown): boolean {
	return (
		(typeof DOMException !== 'undefined' &&
			error instanceof DOMException &&
			error.name === 'AbortError') ||
		(error instanceof Error && error.name === 'AbortError')
	);
}

export function isQuotaError(error: unknown): boolean {
	return (
		(typeof DOMException !== 'undefined' &&
			error instanceof DOMException &&
			error.name === 'QuotaExceededError') ||
		(error instanceof Error && error.name === 'QuotaExceededError')
	);
}

export function throwIfAborted(signal?: AbortSignal): void {
	if (signal?.aborted) {
		throw new OutboxError('aborted', 'Publication was aborted', {
			retryable: true,
			cause: signal.reason
		});
	}
}
