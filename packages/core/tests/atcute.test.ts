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

	it('uses swapCommit plus record preconditions for atomic writes', async () => {
		const cid = `bafkrei${'a'.repeat(52)}`;
		const get = vi.fn(async (name: string, options: { params: { rkey?: string } }) => {
			if (name === 'com.atproto.sync.getLatestCommit') return response({ cid, rev: 'test' });
			if (options.params.rkey === 'existing')
				return response({
					uri: `at://${DID}/test.atcute.note/existing`,
					cid,
					value: { text: 'old' }
				});
			return response({ error: 'RecordNotFound' }, false, 400);
		});
		const post = vi.fn(async () =>
			response({
				results: [
					{
						$type: 'com.atproto.repo.applyWrites#updateResult',
						uri: `at://${DID}/test.atcute.note/existing`,
						cid
					},
					{
						$type: 'com.atproto.repo.applyWrites#createResult',
						uri: `at://${DID}/test.atcute.note/new`,
						cid
					}
				]
			})
		);
		const publisher = createAtcutePublisher({
			did: DID,
			client: { get, post } as unknown as Client
		});
		const result = await publisher.applyWrites!({
			writes: [
				{
					action: 'put',
					collection: 'test.atcute.note',
					rkey: 'existing',
					record: { text: 'updated' },
					swapRecord: cid
				},
				{
					action: 'put',
					collection: 'test.atcute.note',
					rkey: 'new',
					record: { text: 'new' },
					swapRecord: null
				},
				{ action: 'delete', collection: 'test.atcute.note', rkey: 'missing', swapRecord: cid }
			]
		});
		expect(get.mock.calls[0]?.[0]).toBe('com.atproto.sync.getLatestCommit');
		expect(post).toHaveBeenCalledWith(
			'com.atproto.repo.applyWrites',
			expect.objectContaining({
				input: expect.objectContaining({
					swapCommit: cid,
					writes: [
						expect.objectContaining({
							$type: 'com.atproto.repo.applyWrites#update',
							rkey: 'existing'
						}),
						expect.objectContaining({ $type: 'com.atproto.repo.applyWrites#create', rkey: 'new' })
					]
				})
			})
		);
		expect(result).toHaveLength(2);
	});

	it('rejects an atomic create-only collision before dispatch', async () => {
		const cid = `bafkrei${'a'.repeat(52)}`;
		const get = vi.fn(async (name: string) =>
			name === 'com.atproto.sync.getLatestCommit'
				? response({ cid })
				: response({ uri: `at://${DID}/test.atcute.note/one`, cid, value: { text: 'remote' } })
		);
		const post = vi.fn();
		const publisher = createAtcutePublisher({
			did: DID,
			client: { get, post } as unknown as Client
		});
		await expect(
			publisher.applyWrites!({
				writes: [
					{
						action: 'put',
						collection: 'test.atcute.note',
						rkey: 'one',
						record: { text: 'new' },
						swapRecord: null
					}
				]
			})
		).rejects.toMatchObject({ code: 'conflict' });
		expect(post).not.toHaveBeenCalled();
	});

	it('maps repository reads and does not swallow unrelated NotFound errors', async () => {
		const get = vi.fn(async () => response({ error: 'RepoNotFound' }, false, 400));
		const publisher = createAtcutePublisher({ did: DID, client: { get } as unknown as Client });
		await expect(
			publisher.getRecord!({ collection: 'test.atcute.note', rkey: 'one' })
		).rejects.toMatchObject({ code: 'invalid-record' });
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
