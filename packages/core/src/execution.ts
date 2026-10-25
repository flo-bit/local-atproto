import { isBlob } from '@atcute/lexicons/interfaces';
import { isCid } from '@atcute/lexicons/syntax';
import { OutboxError, throwIfAborted, toOutboxError } from './errors.js';
import { materializeRecord } from './materialize.js';
import { collectLocalBlobRefs } from './references.js';
import type { OutboxStorage, PublicationLease, StoredCheckpoint } from './storage.js';
import type {
	AtprotoBlob,
	AtprotoPutResult,
	PublicationAttempt,
	PublicationProgress,
	PublishOptions,
	RepoPublisher,
	StagedWrite,
	ValidateRecord
} from './types.js';

export function recordCheckpointKey(key: { collection: string; rkey: string }): string {
	return JSON.stringify([key.collection, key.rkey]);
}

export function assertPutResult(
	result: { uri: string; cid: string },
	did: string,
	write: { collection: string; rkey: string }
): void {
	if (result.uri !== `at://${did}/${write.collection}/${write.rkey}` || !isCid(result.cid)) {
		throw new OutboxError('indeterminate', 'Publisher returned an unexpected record URI or CID', {
			record: { collection: write.collection as AtprotoPutResult['collection'], rkey: write.rkey }
		});
	}
}

/** Persist intent BEFORE dispatch, completion AFTER response. No exactly-once claim. */
export async function executePublication(input: {
	storage: OutboxStorage;
	attempt: PublicationAttempt;
	publisher: RepoPublisher;
	lease: PublicationLease;
	options: PublishOptions;
	validateRecord: ValidateRecord | undefined;
	progress: (progress: PublicationProgress) => void;
	reconcileOnly?: boolean;
}): Promise<void> {
	const { storage, attempt, publisher, lease, options, validateRecord, progress, reconcileOnly } =
		input;
	const writes = await storage.listAttemptWrites(attempt.id);
	const checkpoints = await storage.listCheckpoints(attempt.id);
	const blobs = checkpointMap<AtprotoBlob>(checkpoints, 'blob');
	const puts = checkpointMap<AtprotoPutResult>(checkpoints, 'put');
	const deletes = checkpointMap<true>(checkpoints, 'delete');
	const intents = checkpointMap<true>(checkpoints, 'intent');
	const createOnly = checkpointMap<true>(checkpoints, 'create-only');
	const refs = new Map(
		writes.flatMap((write) =>
			write.action === 'put'
				? collectLocalBlobRefs(write.record).map((ref) => [ref.key, ref] as const)
				: []
		)
	);
	const total = refs.size + writes.length;
	let completed = blobs.size + puts.size + deletes.size;
	const report = (phase: PublicationProgress['phase'], extra = {}) =>
		progress({ attemptId: attempt.id, phase, completed, total, ...extra });
	report('preparing');

	// Verify every asset before any network request, including checkpointed uploads.
	const assets = new Map<string, NonNullable<Awaited<ReturnType<OutboxStorage['getAsset']>>>>();
	for (const ref of refs.values()) {
		const asset = await storage.getAsset(ref.key);
		if (!asset || asset.size !== ref.size || asset.mimeType !== ref.mimeType)
			throw new OutboxError('missing-asset', `Local asset ${ref.key} is missing or mismatched`, {
				assetKey: ref.key
			});
		assets.set(ref.key, asset);
	}
	if (!reconcileOnly)
		for (const ref of refs.values()) {
			if (blobs.has(ref.key)) continue;
			throwIfAborted(options.signal);
			await storage.renewLease(lease);
			report('uploading-blob', { assetKey: ref.key });
			const asset = assets.get(ref.key)!;
			const uploaded = await publisher.uploadBlob({
				blob: asset.blob,
				mimeType: asset.mimeType,
				...(options.signal ? { signal: options.signal } : {})
			});
			if (!isBlob(uploaded) || uploaded.mimeType !== asset.mimeType || uploaded.size !== asset.size)
				throw new OutboxError('publisher-error', 'Publisher returned invalid blob metadata');
			await storage.putCheckpoint(attempt.id, 'blob', ref.key, uploaded, lease);
			blobs.set(ref.key, uploaded);
			completed++;
		}

	// All final records are validated BEFORE the first repository mutation.
	const materialized = new Map<string, StagedWrite>();
	for (const write of writes) {
		const key = recordCheckpointKey(write);
		if (reconcileOnly && (!intents.has(key) || puts.has(key) || deletes.has(key))) continue;
		if (write.action === 'delete') {
			materialized.set(key, write);
			continue;
		}
		const record = materializeRecord(write.record, { targetDid: attempt.targetDid, blobs });
		try {
			await validateRecord?.(structuredClone(record), {
				targetDid: attempt.targetDid,
				write: structuredClone(write)
			});
		} catch (cause) {
			throw cause instanceof OutboxError
				? cause
				: new OutboxError(
						'invalid-record',
						cause instanceof Error ? cause.message : 'Record validation failed',
						{ record: write, cause }
					);
		}
		materialized.set(key, {
			...write,
			record,
			...(createOnly.has(key) ? { swapRecord: null } : {})
		});
	}

	// Resolve dispatched-but-uncheckpointed operations before sending anything new.
	for (const [key, write] of materialized) {
		if (!intents.has(key) || puts.has(key) || deletes.has(key)) continue;
		throwIfAborted(options.signal);
		await storage.renewLease(lease);
		if (!publisher.getRecord)
			throw new OutboxError(
				'indeterminate',
				'This publisher cannot reconcile uncertain remote writes',
				{ record: write }
			);
		const remote = await publisher.getRecord({
			collection: write.collection,
			rkey: write.rkey,
			...(options.signal ? { signal: options.signal } : {})
		});
		if (remote) assertPutResult(remote, attempt.targetDid, write);
		if (write.action === 'put' && remote && canonical(remote.record) === canonical(write.record)) {
			const result = {
				collection: write.collection,
				rkey: write.rkey,
				uri: remote.uri as AtprotoPutResult['uri'],
				cid: remote.cid
			};
			await storage.putCheckpoint(attempt.id, 'put', key, result, lease);
			puts.set(key, result);
			completed++;
		} else if (write.action === 'delete' && !remote) {
			await storage.putCheckpoint(attempt.id, 'delete', key, true, lease);
			deletes.set(key, true);
			completed++;
		} else if (
			(!remote &&
				write.action === 'put' &&
				(write.swapRecord === null || write.swapRecord === undefined)) ||
			(remote && write.swapRecord === remote.cid)
		) {
			// Known precondition still holds. Guard absent unconditional retry as create-only.
			if (!remote && write.action === 'put') {
				write.swapRecord = null;
				// Persist the stronger guard BEFORE clearing uncertainty. Reconcile-only or
				// a crash before redispatch must not restore the original unconditional put.
				await storage.putCheckpoint(attempt.id, 'create-only', key, true, lease);
			}
			await storage.clearIntent(attempt.id, key, lease);
			intents.delete(key);
		} else {
			throw new OutboxError(
				'indeterminate',
				'Remote state differs from both the snapshot and its precondition; review it before superseding',
				{ record: write }
			);
		}
	}
	if (reconcileOnly) return;

	const remaining = [...materialized.values()].filter(
		(write) => !(write.action === 'put' ? puts : deletes).has(recordCheckpointKey(write))
	);
	const markIntent = async (selected: readonly StagedWrite[]) => {
		await storage.renewLease(lease);
		await storage.putCheckpoints(
			attempt.id,
			selected.map((write) => ({ kind: 'intent', key: recordCheckpointKey(write), value: true })),
			lease
		);
	};
	const clearKnownFailure = async (error: unknown, selected: readonly StagedWrite[]) => {
		const converted = toOutboxError(error, 'publisher-error');
		// These structured errors assert that the server rejected the mutation.
		if (['auth-required', 'conflict', 'invalid-record'].includes(converted.code)) {
			for (const write of selected)
				await storage.clearIntent(attempt.id, recordCheckpointKey(write), lease);
		}
		throw converted;
	};
	throwIfAborted(options.signal);
	if (
		remaining.length &&
		options.atomic !== false &&
		publisher.applyWrites &&
		remaining.length <= (publisher.maxAtomicWrites ?? 200)
	) {
		await markIntent(remaining);
		let results: AtprotoPutResult[];
		try {
			results = await publisher.applyWrites({
				writes: remaining,
				...(options.signal ? { signal: options.signal } : {})
			});
		} catch (error) {
			return clearKnownFailure(error, remaining);
		}
		const expected = remaining.filter((write) => write.action === 'put');
		if (results.length !== expected.length)
			throw new OutboxError('indeterminate', 'Atomic publisher returned an incomplete result');
		for (const write of expected) {
			const result = results.find(
				(result) => result.collection === write.collection && result.rkey === write.rkey
			);
			if (!result)
				throw new OutboxError('indeterminate', 'Atomic publisher omitted a record result');
			assertPutResult(result, attempt.targetDid, write);
		}
		await storage.putCheckpoints(
			attempt.id,
			remaining.map((write) => ({
				kind: write.action,
				key: recordCheckpointKey(write),
				value:
					write.action === 'put'
						? results.find(
								(result) => result.collection === write.collection && result.rkey === write.rkey
							)!
						: true
			})),
			lease
		);
		completed += remaining.length;
	} else {
		for (const write of [
			...remaining.filter((write) => write.action === 'put'),
			...remaining.filter((write) => write.action === 'delete')
		]) {
			throwIfAborted(options.signal);
			report(write.action === 'put' ? 'putting-record' : 'deleting-record', {
				record: { collection: write.collection, rkey: write.rkey }
			});
			await markIntent([write]);
			try {
				const signal = options.signal ? { signal: options.signal } : {};
				if (write.action === 'put') {
					const result = await publisher.putRecord({ ...write, ...signal });
					assertPutResult(result, attempt.targetDid, write);
					await storage.putCheckpoint(
						attempt.id,
						'put',
						recordCheckpointKey(write),
						{ ...result, collection: write.collection, rkey: write.rkey } as AtprotoPutResult,
						lease
					);
				} else {
					await publisher.deleteRecord({ ...write, ...signal });
					await storage.putCheckpoint(
						attempt.id,
						'delete',
						recordCheckpointKey(write),
						true,
						lease
					);
				}
			} catch (error) {
				return clearKnownFailure(error, [write]);
			}
			completed++;
		}
	}
}

export function checkpointMap<Value>(
	checkpoints: StoredCheckpoint[],
	kind: StoredCheckpoint['kind']
): Map<string, Value> {
	return new Map(
		checkpoints
			.filter((checkpoint) => checkpoint.kind === kind)
			.map((checkpoint) => [checkpoint.key, checkpoint.value as Value])
	);
}

function canonical(value: unknown): string {
	if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
	if (value && typeof value === 'object')
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`)
			.join(',')}}`;
	return JSON.stringify(value);
}
