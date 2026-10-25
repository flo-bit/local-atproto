import { expect, test } from '@playwright/test';

const coreUrl = '/src/lib/outbox.ts';
const did = 'did:plc:browser';
const cid = `bafkrei${'a'.repeat(52)}`;

test('two tabs coordinate publication and deliver invalidation events', async ({
	page,
	context
}) => {
	await page.goto('/');
	const name = `browser-lock-${crypto.randomUUID()}`;
	const second = await context.newPage();
	await second.goto('/');
	await second.evaluate(
		async ({ coreUrl, name }) => {
			const { createOutbox } = await import(coreUrl);
			const box = await createOutbox({ namespace: 'test.browser', databaseName: name });
			const state = window as unknown as { review: { box: typeof box; events: string[] } };
			state.review = { box, events: [] };
			box.subscribe((event: { type: string }) => state.review.events.push(event.type));
		},
		{ coreUrl, name }
	);
	const attemptId = await page.evaluate(
		async ({ coreUrl, name, did, cid }) => {
			const { createOutbox } = await import(coreUrl);
			const box = await createOutbox({ namespace: 'test.browser', databaseName: name });
			const workspace = await box.createWorkspace();
			await box.stageWrites(workspace.id, [
				{ action: 'put', collection: 'test.browser.note', rkey: 'one', record: { text: 'hello' } }
			]);
			const attempt = await box.createPublication(workspace.id, { targetDid: did });
			let release!: () => void;
			const gate = new Promise<void>((resolve) => {
				release = resolve;
			});
			const state = window as unknown as {
				review: {
					box: typeof box;
					release: () => void;
					dispatched: boolean;
					calls: number;
					done: Promise<unknown>;
				};
			};
			state.review = { box, release, dispatched: false, calls: 0, done: Promise.resolve() };
			state.review.done = box.publish(attempt.id, {
				did,
				uploadBlob: async () => {
					throw Error('unused');
				},
				deleteRecord: async () => {},
				putRecord: async () => {
					state.review.calls++;
					state.review.dispatched = true;
					await gate;
					return { uri: `at://${did}/test.browser.note/one`, cid };
				}
			});
			return attempt.id as string;
		},
		{ coreUrl, name, did, cid }
	);
	await expect
		.poll(() =>
			page.evaluate(
				() => (window as unknown as { review: { dispatched: boolean } }).review.dispatched
			)
		)
		.toBe(true);
	await expect
		.poll(() =>
			second.evaluate(() =>
				(window as unknown as { review: { events: string[] } }).review.events.includes(
					'writes-changed'
				)
			)
		)
		.toBe(true);
	const refusal = await second.evaluate(
		async ({ attemptId, did, cid }) => {
			const { box } = (
				window as unknown as {
					review: { box: { publish: (id: string, publisher: unknown) => Promise<unknown> } };
				}
			).review;
			try {
				await box.publish(attemptId, {
					did,
					uploadBlob: async () => {},
					deleteRecord: async () => {},
					putRecord: async () => ({ uri: `at://${did}/test.browser.note/one`, cid })
				});
				return 'unexpected-success';
			} catch (error) {
				return (error as { code: string }).code;
			}
		},
		{ attemptId, did, cid }
	);
	expect(refusal).toBe('busy');
	const calls = await page.evaluate(async () => {
		const state = (
			window as unknown as {
				review: { release: () => void; done: Promise<unknown>; calls: number };
			}
		).review;
		state.release();
		await state.done;
		return state.calls;
	});
	expect(calls).toBe(1);
});

test('lost response is reconciled after reload without repeating the remote put', async ({
	page
}) => {
	let remote: { uri: string; cid: string; record: Record<string, unknown> } | undefined;
	let puts = 0;
	await page.route('**/review-repo', async (route) => {
		if (route.request().method() === 'POST') {
			puts++;
			remote = {
				uri: `at://${did}/test.browser.note/one`,
				cid,
				record: route.request().postDataJSON() as Record<string, unknown>
			};
		}
		await route.fulfill({ json: remote ?? null });
	});
	await page.goto('/');
	const name = `browser-reload-${crypto.randomUUID()}`;
	const attemptId = await page.evaluate(
		async ({ coreUrl, name, did }) => {
			const { createOutbox } = await import(coreUrl);
			const box = await createOutbox({
				namespace: 'test.browser',
				databaseName: name,
				broadcast: false
			});
			const workspace = await box.createWorkspace();
			const attempt = await box.createPublication(workspace.id, {
				targetDid: did,
				writes: [
					{
						action: 'put',
						collection: 'test.browser.note',
						rkey: 'one',
						record: { text: 'safe after reload' },
						swapRecord: null
					}
				]
			});
			try {
				await box.publish(attempt.id, {
					did,
					uploadBlob: async () => {
						throw Error('unused');
					},
					deleteRecord: async () => {},
					putRecord: async (input: { record: Record<string, unknown> }) => {
						await fetch('/review-repo', { method: 'POST', body: JSON.stringify(input.record) });
						throw Error('response lost after server commit');
					}
				});
			} catch (error) {
				if ((error as { code: string }).code !== 'indeterminate') throw error;
			}
			box.close();
			return attempt.id as string;
		},
		{ coreUrl, name, did }
	);
	await page.reload();
	const status = await page.evaluate(
		async ({ coreUrl, name, did, attemptId }) => {
			const { createOutbox } = await import(coreUrl);
			const box = await createOutbox({
				namespace: 'test.browser',
				databaseName: name,
				broadcast: false
			});
			const result = await box.retryPublication(attemptId, {
				did,
				getRecord: async () => (await (await fetch('/review-repo')).json()) ?? undefined,
				putRecord: async (input: { record: Record<string, unknown> }) =>
					(
						await fetch('/review-repo', { method: 'POST', body: JSON.stringify(input.record) })
					).json(),
				uploadBlob: async () => {
					throw Error('unused');
				},
				deleteRecord: async () => {}
			});
			box.close();
			return result.attempt.status as string;
		},
		{ coreUrl, name, did, attemptId }
	);
	expect(status).toBe('succeeded');
	expect(puts).toBe(1);
});
