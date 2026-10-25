import { expect, test } from '@playwright/test';

// Browser-only module interception supplies a session without OAuth credentials.
// All repository traffic is fulfilled by this test, never a real account.
test('editor previews portable plans, publishes updates/deletes and resumes after reload', async ({
	page
}) => {
	const pageErrors: Error[] = [];
	page.on('pageerror', (error) => pageErrors.push(error));
	const did = 'did:plc:editor';
	const collection = 'dev.flo-bit.fieldNotesNote';
	let sequence = 0;
	let mutations = 0;
	let commit = `bafkrei${'a'.repeat(52)}`;
	const records = new Map<string, { uri: string; cid: string; value: Record<string, unknown> }>();
	await page.route('**/src/lib/atproto.ts*', async (route) => {
		await route.fulfill({
			contentType: 'application/javascript',
			body: `
			import { writable } from '/node_modules/svelte/src/store/index-client.js';
			const call = async (name, options = {}, method) => {
				const response = await fetch('/review-pds/' + name, { method: 'POST', body: JSON.stringify({ method, params: options.params, input: options.input }) });
				return { ok: response.ok, status: response.status, headers: new Headers(), data: await response.json() };
			};
			const client = { get: (name, options) => call(name, options, 'GET'), post: (name, options) => call(name, options, 'POST') };
			const user = writable({ did: '${did}', client, agent: null, isLoggedIn: true, isInitializing: false });
			export const FIELD_NOTES_IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'];
			export const atproto = { user, init: async () => {}, login: async () => {}, signup: async () => {}, logout: async () => user.set({ did: null, client: null, agent: null, isLoggedIn: false, isInitializing: false }) };
		`
		});
	});
	await page.route('https://slingshot.microcosm.blue/**', (route) =>
		route.fulfill({ json: { did, handle: 'editor.example.com', pds: 'https://unused.test' } })
	);
	await page.route('**/review-pds/**', async (route) => {
		const endpoint = new URL(route.request().url()).pathname.split('/').at(-1);
		const { params, input } = route.request().postDataJSON() as {
			params?: { collection: string; rkey: string };
			input?: {
				collection?: string;
				rkey?: string;
				record?: Record<string, unknown>;
				swapRecord?: string | null;
				swapCommit?: string;
				writes?: {
					$type: string;
					collection: string;
					rkey: string;
					value?: Record<string, unknown>;
				}[];
			};
		};
		const nextCid = () =>
			`bafkrei${'abcdefghijklmnopqrstuvwxyz234567'[++sequence % 32]!.repeat(52)}`;
		const put = (collection: string, rkey: string, value: Record<string, unknown>) => {
			mutations++;
			const cid = nextCid();
			commit = cid;
			const record = { uri: `at://${did}/${collection}/${rkey}`, cid, value };
			records.set(`${collection}/${rkey}`, record);
			return record;
		};
		if (endpoint === 'com.atproto.repo.getRecord') {
			const record = records.get(`${params!.collection}/${params!.rkey}`);
			await route.fulfill(
				record ? { json: record } : { status: 400, json: { error: 'RecordNotFound' } }
			);
			return;
		}
		if (endpoint === 'com.atproto.sync.getLatestCommit') {
			await route.fulfill({ json: { cid: commit, rev: 'test' } });
			return;
		}
		if (endpoint === 'com.atproto.repo.applyWrites') {
			if (input!.swapCommit !== commit) {
				await route.fulfill({ status: 400, json: { error: 'InvalidSwap' } });
				return;
			}
			const results = input!.writes!.map((write) => {
				if (write.$type.endsWith('#delete')) {
					mutations++;
					records.delete(`${write.collection}/${write.rkey}`);
					return { $type: 'com.atproto.repo.applyWrites#deleteResult' };
				}
				const result = put(write.collection, write.rkey, write.value!);
				return {
					$type: write.$type.endsWith('#create')
						? 'com.atproto.repo.applyWrites#createResult'
						: 'com.atproto.repo.applyWrites#updateResult',
					uri: result.uri,
					cid: result.cid
				};
			});
			await route.fulfill({ json: { results } });
			return;
		}
		if (endpoint === 'com.atproto.repo.putRecord') {
			const current = records.get(`${input!.collection}/${input!.rkey}`);
			if (
				(input!.swapRecord === null && current) ||
				(typeof input!.swapRecord === 'string' && current?.cid !== input!.swapRecord)
			) {
				await route.fulfill({ status: 400, json: { error: 'InvalidSwap' } });
				return;
			}
			const result = put(input!.collection!, input!.rkey!, input!.record!);
			await route.fulfill({ json: { uri: result.uri, cid: result.cid } });
			return;
		}
		await route.fulfill({ status: 400, json: { error: 'UnexpectedTestRequest' } });
	});
	await page.goto('/');
	await expect(page.locator('.local-status')).toHaveText('Saved in this browser');
	await page.locator('#notebook-title').fill('Publication contract');
	await page.getByLabel('Note text').fill('First observation');
	await page.getByRole('button', { name: 'Publish to ATProto' }).click();
	await expect(page.locator('.confirmation')).toContainText('@editor.example.com');
	await expect(page.locator('.confirmation')).toContainText('2 puts, 0 deletes');
	// An edit after the preview must invalidate the frozen plan before any PDS write.
	await page.getByLabel('Note text').fill('Changed after preview');
	await page.getByRole('button', { name: 'Yes, publish' }).click();
	await expect(page.getByRole('alert')).toContainText('Another editor changed');
	expect(mutations).toBe(0);
	await page.getByRole('button', { name: 'Publish to ATProto' }).click();
	await page.getByRole('button', { name: 'Yes, publish' }).click();
	await expect(page.getByRole('heading', { name: '2 records written to your repo' })).toBeVisible();
	expect(records.size).toBe(2);
	const originalNote = [...records.keys()].find((key) => key.startsWith(collection))!;

	await page.getByRole('button', { name: 'Delete note', exact: true }).click();
	await page.getByRole('button', { name: 'Add another note' }).click();
	await page.getByLabel('Note text').fill('Replacement observation');
	await page.getByRole('button', { name: 'Publish changes' }).click();
	await expect(page.locator('.confirmation')).toContainText('2 puts, 1 deletes');
	await page.getByRole('button', { name: 'Yes, publish' }).click();
	await expect(page.locator('.local-status')).toHaveText('Published — local workspace retained');
	expect(records.has(originalNote)).toBe(false);
	expect(records.size).toBe(2);
	await page.getByText('Outbox inspector').click();
	await expect(page.locator('.inspector')).not.toContainText('swapRecord');
	await expect(page.locator('.inspector')).not.toContainText('"action": "delete"');

	await page.getByLabel('Note text').fill('Survives an interruption');
	await page.getByLabel('Interrupt next publish').check();
	const beforeInterruption = mutations;
	await page.getByRole('button', { name: 'Publish changes' }).click();
	await page.getByRole('button', { name: 'Yes, publish' }).click();
	await expect(page.getByRole('button', { name: 'Resume and reconcile snapshot' })).toBeVisible();
	expect(mutations).toBe(beforeInterruption + 1);
	await page.reload();
	await expect(page.getByRole('button', { name: 'Resume and reconcile snapshot' })).toBeVisible();
	await expect(page.getByRole('button', { name: 'Publish changes' })).toBeDisabled();
	await page.getByRole('button', { name: 'Resume and reconcile snapshot' }).click();
	await expect(page.locator('.local-status')).toHaveText('Published after retry');
	expect(mutations).toBe(beforeInterruption + 2);
	expect(pageErrors).toEqual([]);
});
