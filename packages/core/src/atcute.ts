import type {} from '@atcute/atproto';
import { type Client, type FailedClientResponse } from '@atcute/client';
import type { Did } from '@atcute/lexicons';
import { isCid } from '@atcute/lexicons/syntax';
import { OutboxError, toOutboxError } from './errors.js';
import type {
	AtprotoPutResult,
	RemoteRecord,
	RepoPublisher,
	RepoRecordKey,
	StagedWrite
} from './types.js';
import { assertPutResult } from './execution.js';

export interface AtcutePublisherOptions {
	did: Did;
	client: Client;
	/** Forwarded to com.atproto.repo.putRecord. */
	validate?: boolean;
	/** Disable the atomic capability for proxies/PDSes that do not support it. */
	atomic?: boolean;
}

/** Creates a RepoPublisher backed by an authenticated atcute client. */
export function createAtcutePublisher(options: AtcutePublisherOptions): RepoPublisher {
	const { client, did, validate } = options;
	const getRecord = async (
		input: RepoRecordKey & { signal?: AbortSignal }
	): Promise<RemoteRecord | undefined> => {
		try {
			const response = await client.get('com.atproto.repo.getRecord', {
				params: { repo: did, collection: input.collection, rkey: input.rkey },
				...(input.signal ? { signal: input.signal } : {})
			});
			if (!response.ok) {
				if (isMissingRecord(response)) return undefined;
				throw responseError(response);
			}
			if (!response.data.cid)
				throw new OutboxError('publisher-error', 'PDS read omitted the record CID');
			assertPutResult({ uri: response.data.uri, cid: response.data.cid }, did, input);
			return {
				uri: response.data.uri,
				cid: response.data.cid!,
				record: response.data.value as Record<string, unknown>
			};
		} catch (error) {
			throw networkError(error);
		}
	};
	return {
		did,
		getRecord,
		...(options.atomic === false
			? {}
			: {
					maxAtomicWrites: 200,
					async applyWrites(input: {
						writes: readonly StagedWrite[];
						signal?: AbortSignal;
					}): Promise<AtprotoPutResult[]> {
						try {
							if (!input.writes.length) return [];
							if (input.writes.length > 200)
								throw new OutboxError(
									'invalid-record',
									'Atomic publication is limited to 200 operations'
								);
							// Read commit BEFORE record preconditions. swapCommit fences all changes during reads.
							const commit = await client.get('com.atproto.sync.getLatestCommit', {
								params: { did },
								...(input.signal ? { signal: input.signal } : {})
							});
							if (!commit.ok) throw responseError(commit);
							if (!isCid(commit.data.cid))
								throw new OutboxError('publisher-error', 'PDS returned an invalid commit CID');
							const writes = [];
							const selected: StagedWrite[] = [];
							for (const write of input.writes) {
								const remote = await getRecord({
									collection: write.collection,
									rkey: write.rkey,
									...(input.signal ? { signal: input.signal } : {})
								});
								if (
									(write.swapRecord === null && remote) ||
									(typeof write.swapRecord === 'string' && remote?.cid !== write.swapRecord)
								) {
									// Missing deletes count as success, even with an old CID.
									if (!(write.action === 'delete' && !remote))
										throw new OutboxError('conflict', 'Record precondition changed', {
											record: write
										});
								}
								if (write.action === 'delete') {
									if (!remote) continue;
									writes.push({
										$type: 'com.atproto.repo.applyWrites#delete' as const,
										collection: write.collection,
										rkey: write.rkey
									});
								} else if (remote) {
									writes.push({
										$type: 'com.atproto.repo.applyWrites#update' as const,
										collection: write.collection,
										rkey: write.rkey,
										value: write.record
									});
								} else {
									writes.push({
										$type: 'com.atproto.repo.applyWrites#create' as const,
										collection: write.collection,
										rkey: write.rkey,
										value: write.record
									});
								}
								selected.push(write);
							}
							if (!writes.length) return [];
							const response = await client.post('com.atproto.repo.applyWrites', {
								input: {
									repo: did,
									swapCommit: commit.data.cid,
									writes,
									...(validate === undefined ? {} : { validate })
								},
								...(input.signal ? { signal: input.signal } : {})
							});
							if (!response.ok) throw responseError(response);
							const results = response.data.results;
							if (!results || results.length !== selected.length)
								throw new OutboxError('indeterminate', 'PDS omitted atomic write results');
							return selected.flatMap((write, index) => {
								if (write.action === 'delete') return [];
								const result = results[index];
								if (!result || !('uri' in result) || !('cid' in result))
									throw new OutboxError('indeterminate', 'PDS returned an invalid atomic result');
								assertPutResult(result, did, write);
								return [
									{
										collection: write.collection,
										rkey: write.rkey,
										uri: result.uri as AtprotoPutResult['uri'],
										cid: result.cid
									}
								];
							});
						} catch (error) {
							throw networkError(error);
						}
					}
				}),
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
	const message = description ? `${name}: ${description}` : name;
	if (
		response.status === 401 ||
		response.status === 403 ||
		name === 'ScopeMissingError' ||
		name === 'AuthRequired'
	) {
		return new OutboxError('auth-required', message, {
			retryable: true,
			details: { status: response.status, error: name }
		});
	}
	if (response.status === 409 || name === 'InvalidSwap') {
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
	if (response.status === 400) {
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
	return (
		response.data.error === 'RecordNotFound' ||
		(response.status === 404 && normalized.includes('record'))
	);
}

function networkError(error: unknown): OutboxError {
	return toOutboxError(error, 'network');
}
