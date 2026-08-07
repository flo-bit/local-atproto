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
		this.puts.push(structuredClone(input));
		const alphabet = 'abcdefghijklmnopqrstuvwxyz234567';
		const marker = alphabet[this.puts.length % alphabet.length] ?? 'a';
		return {
			uri: `at://${this.did}/${input.collection}/${input.rkey}`,
			cid: `bafkrei${marker.repeat(52)}`
		};
	}

	async deleteRecord(input: DeleteRecordInput): Promise<void> {
		this.#maybeFail();
		this.deletes.push(structuredClone(input));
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
