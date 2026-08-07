import type {} from '@atcute/atproto';
import { type Client, type FailedClientResponse } from '@atcute/client';
import type { Did } from '@atcute/lexicons';
import { OutboxError } from './errors.js';
import type { RepoPublisher } from './types.js';

export interface AtcutePublisherOptions {
	did: Did;
	client: Client;
	/** Forwarded to com.atproto.repo.putRecord. */
	validate?: boolean;
}

/** Creates a RepoPublisher backed by an authenticated atcute client. */
export function createAtcutePublisher(options: AtcutePublisherOptions): RepoPublisher {
	const { client, did, validate } = options;
	return {
		did,
		async uploadBlob(input) {
			try {
				const response = await client.post('com.atproto.repo.uploadBlob', {
					input: input.blob,
					headers: { 'content-type': input.mimeType },
					...(input.signal === undefined ? {} : { signal: input.signal })
				});
				if (!response.ok) throw responseError(response);
				return response.data.blob;
			} catch (error) {
				throw networkError(error);
			}
		},
		async putRecord(input) {
			const body: {
				repo: Did;
				collection: typeof input.collection;
				rkey: string;
				record: Record<string, unknown>;
				validate?: boolean;
				swapRecord?: string | null;
			} = {
				repo: did,
				collection: input.collection,
				rkey: input.rkey,
				record: input.record
			};
			if (validate !== undefined) body.validate = validate;
			if (input.swapRecord !== undefined) body.swapRecord = input.swapRecord;
			try {
				const response = await client.post('com.atproto.repo.putRecord', {
					input: body,
					...(input.signal === undefined ? {} : { signal: input.signal })
				});
				if (!response.ok) throw responseError(response);
				return { uri: response.data.uri, cid: response.data.cid };
			} catch (error) {
				throw networkError(error);
			}
		},
		async deleteRecord(input) {
			const body: {
				repo: Did;
				collection: typeof input.collection;
				rkey: string;
				swapRecord?: string;
			} = { repo: did, collection: input.collection, rkey: input.rkey };
			if (input.swapRecord !== undefined) body.swapRecord = input.swapRecord;
			try {
				const response = await client.post('com.atproto.repo.deleteRecord', {
					input: body,
					as: null,
					...(input.signal === undefined ? {} : { signal: input.signal })
				});
				if (!response.ok && !isMissingRecord(response)) throw responseError(response);
			} catch (error) {
				throw networkError(error);
			}
		}
	};
}

function responseError(response: FailedClientResponse): OutboxError {
	const name = response.data.error;
	const description = response.data.message;
	const normalized = `${name} ${description ?? ''}`.toLowerCase();
	const message = description ? `${name}: ${description}` : name;
	if (response.status === 401 || response.status === 403) {
		return new OutboxError('auth-required', message, {
			retryable: true,
			details: { status: response.status, error: name }
		});
	}
	if (response.status === 409 || normalized.includes('swap') || normalized.includes('conflict')) {
		return new OutboxError('conflict', message, {
			retryable: false,
			details: { status: response.status, error: name }
		});
	}
	if (response.status === 429 || response.status >= 500) {
		return new OutboxError('network', message, {
			retryable: true,
			details: { status: response.status, error: name }
		});
	}
	if (response.status === 400 || normalized.includes('record')) {
		return new OutboxError('invalid-record', message, {
			retryable: false,
			details: { status: response.status, error: name }
		});
	}
	return new OutboxError('publisher-error', message, {
		retryable: false,
		details: { status: response.status, error: name }
	});
}

function isMissingRecord(response: FailedClientResponse): boolean {
	const normalized = `${response.data.error} ${response.data.message ?? ''}`.toLowerCase();
	return normalized.includes('not found') || normalized.includes('notfound');
}

function networkError(error: unknown): OutboxError {
	if (error instanceof OutboxError) return error;
	return new OutboxError(
		'network',
		error instanceof Error ? error.message : 'Network request failed',
		{
			retryable: true,
			cause: error
		}
	);
}
