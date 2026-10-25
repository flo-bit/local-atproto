import type { Blob as AtprotoBlob, Did } from '@atcute/lexicons';
import type {
	DeleteRecordInput,
	PutRecordInput,
	RepoPublisher,
	UploadBlobInput
} from '../src/index.js';
import { OutboxError } from '../src/index.js';

export const DID = 'did:plc:alice' as Did;
export const OTHER_DID = 'did:plc:bob' as Did;

export function databaseName(label: string): string {
	return `outbox-test-${label}-${crypto.randomUUID()}`;
}

export class FakePublisher implements RepoPublisher {
	readonly did: Did;
	readonly uploads: UploadBlobInput[] = [];
	readonly puts: PutRecordInput[] = [];
	readonly deletes: DeleteRecordInput[] = [];
	failAt: number | undefined;
	failure: OutboxError = new OutboxError('network', 'simulated network failure', {
		retryable: true
	});
	#calls = 0;
	readonly records = new Map<
		string,
		{ uri: string; cid: string; record: Record<string, unknown> }
	>();

	async getRecord(input: { collection: string; rkey: string }) {
		const remote = this.records.get(JSON.stringify([input.collection, input.rkey]));
		return remote ? structuredClone(remote) : undefined;
	}

	constructor(did: Did = DID) {
		this.did = did;
	}

	async uploadBlob(input: UploadBlobInput): Promise<AtprotoBlob> {
		this.#maybeFail();
		this.uploads.push(structuredClone(input));
		return {
			$type: 'blob',
			ref: { $link: `bafkrei${'a'.repeat(52)}` },
			mimeType: input.mimeType,
			size: input.blob.size
		};
	}

	async putRecord(input: PutRecordInput): Promise<{ uri: string; cid: string }> {
		this.#maybeFail();
		const current = await this.getRecord(input);
		if (
			(input.swapRecord === null && current) ||
			(typeof input.swapRecord === 'string' && current?.cid !== input.swapRecord)
		)
			throw new OutboxError('conflict', 'CID changed');
		this.puts.push(structuredClone(input));
		const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
		const marker = alphabet[this.puts.length % alphabet.length] ?? 'a';
		const result = {
			uri: `at://${this.did}/${input.collection}/${input.rkey}`,
			cid: `bafkrei${marker.repeat(52)}`
		};
		this.records.set(JSON.stringify([input.collection, input.rkey]), {
			...result,
			record: structuredClone(input.record)
		});
		return result;
	}

	async deleteRecord(input: DeleteRecordInput): Promise<void> {
		this.#maybeFail();
		const current = await this.getRecord(input);
		if (current && input.swapRecord !== undefined && current.cid !== input.swapRecord)
			throw new OutboxError('conflict', 'CID changed');
		this.deletes.push(structuredClone(input));
		this.records.delete(JSON.stringify([input.collection, input.rkey]));
	}

	clearFailure(): void {
		this.failAt = undefined;
	}

	get calls(): number {
		return this.#calls;
	}

	#maybeFail(): void {
		this.#calls += 1;
		if (this.failAt === this.#calls) throw this.failure;
	}
}
