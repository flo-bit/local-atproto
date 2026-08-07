import { describe, expect, it, vi } from 'vitest';
import type { Client } from '@atcute/client';
import { createAtcutePublisher } from '../src/atcute.js';
import { DID } from './helpers.js';

function response(data: unknown, ok = true, status = ok ? 200 : 400) {
	return { ok, status, headers: new Headers(), data };
}

describe('atcute publisher adapter', () => {
	it('maps the structural publisher API to typed atcute calls', async () => {
		const post = vi.fn(async (name: string) => {
			if (name === 'com.atproto.repo.uploadBlob') {
				return response({
					blob: {
						$type: 'blob',
						ref: { $link: 'bafk-test' },
						mimeType: 'image/png',
						size: 3
					}
				});
			}
			if (name === 'com.atproto.repo.putRecord') {
				return response({ uri: `at://${DID}/test.atcute.note/one`, cid: 'bafy-test' });
			}
			return response(null);
		});
		const publisher = createAtcutePublisher({
			did: DID,
			client: { post } as unknown as Client,
			validate: true
		});

		await publisher.uploadBlob({
			blob: new Blob(['abc'], { type: 'image/png' }),
			mimeType: 'image/png'
		});
		await publisher.putRecord({
			collection: 'test.atcute.note',
			rkey: 'one',
			record: { $type: 'test.atcute.note', text: 'hello' },
			swapRecord: `bafkrei${'b'.repeat(52)}`
		});
		await publisher.deleteRecord({ collection: 'test.atcute.note', rkey: 'old' });

		expect(post).toHaveBeenNthCalledWith(
			1,
			'com.atproto.repo.uploadBlob',
			expect.objectContaining({ headers: { 'content-type': 'image/png' } })
		);
		expect(post).toHaveBeenNthCalledWith(
			2,
			'com.atproto.repo.putRecord',
			expect.objectContaining({
				input: expect.objectContaining({
					repo: DID,
					validate: true,
					swapRecord: `bafkrei${'b'.repeat(52)}`
				})
			})
		);
		expect(post).toHaveBeenNthCalledWith(
			3,
			'com.atproto.repo.deleteRecord',
			expect.objectContaining({ as: null })
		);
	});

	it('classifies atcute swap failures as conflicts', async () => {
		const post = vi.fn(async () =>
			response({ error: 'InvalidSwap', message: 'record changed' }, false, 400)
		);
		const publisher = createAtcutePublisher({
			did: DID,
			client: { post } as unknown as Client
		});
		await expect(
			publisher.putRecord({
				collection: 'test.atcute.note',
				rkey: 'one',
				record: { text: 'hello' }
			})
		).rejects.toMatchObject({ code: 'conflict' });
	});

	it('preserves abort errors from the atcute client', async () => {
		const post = vi.fn().mockRejectedValue(new DOMException('stopped', 'AbortError'));
		const publisher = createAtcutePublisher({
			did: DID,
			client: { post } as unknown as Client
		});
		await expect(
			publisher.uploadBlob({ blob: new Blob(['x']), mimeType: 'application/octet-stream' })
		).rejects.toMatchObject({ code: 'aborted' });
	});

	it('treats deleting a missing record as idempotent success', async () => {
		const post = vi.fn(async () =>
			response({ error: 'RecordNotFound', message: 'record not found' }, false, 400)
		);
		const publisher = createAtcutePublisher({
			did: DID,
			client: { post } as unknown as Client
		});
		await expect(
			publisher.deleteRecord({ collection: 'test.atcute.note', rkey: 'missing' })
		).resolves.toBeUndefined();
	});
});
