import { expect, test } from '@playwright/test';

const pixel = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
	'base64'
);

test('advertises record and image-upload OAuth scopes', async ({ request }) => {
	const response = await request.get('/oauth-client-metadata.json');
	expect(response.ok()).toBe(true);
	const metadata = (await response.json()) as { scope: string };
	const scopes = new Set(metadata.scope.split(' '));
	for (const scope of [
		'repo:dev.flo-bit.fieldNotesNotebook',
		'repo:dev.flo-bit.fieldNotesNote',
		'blob:image/png',
		'blob:image/jpeg',
		'blob:image/webp',
		'blob:image/gif'
	]) {
		expect(scopes.has(scope), `missing OAuth scope ${scope}`).toBe(true);
	}
});

test('loads a public account notebook and its image from the PDS', async ({ page }) => {
	const did = 'did:plc:viewer';
	const notebookCollection = 'dev.flo-bit.fieldNotesNotebook';
	const noteCollection = 'dev.flo-bit.fieldNotesNote';
	const noteUri = `at://${did}/${noteCollection}/note-one`;
	await page.route('https://slingshot.microcosm.blue/**', async (route) => {
		await route.fulfill({
			json: { did, handle: 'reader.example.com', pds: 'https://pds.viewer.test' }
		});
	});
	await page.route('https://pds.viewer.test/**', async (route) => {
		const url = new URL(route.request().url());
		if (url.pathname.endsWith('com.atproto.sync.getBlob')) {
			await route.fulfill({ body: pixel, contentType: 'image/png' });
			return;
		}
		const collection = url.searchParams.get('collection');
		const records =
			collection === notebookCollection
				? [
						{
							uri: `at://${did}/${notebookCollection}/notebook-one`,
							cid: `bafkrei${'b'.repeat(52)}`,
							value: {
								$type: notebookCollection,
								title: 'Public coast notes',
								owner: did,
								notes: [noteUri],
								createdAt: '2026-08-07T10:00:00.000Z',
								updatedAt: '2026-08-07T10:00:00.000Z'
							}
						}
					]
				: [
						{
							uri: noteUri,
							cid: `bafkrei${'c'.repeat(52)}`,
							value: {
								$type: noteCollection,
								notebook: `at://${did}/${notebookCollection}/notebook-one`,
								text: 'Sea thrift between the rocks.',
								image: {
									$type: 'blob',
									ref: { $link: `bafkrei${'a'.repeat(52)}` },
									mimeType: 'image/png',
									size: pixel.length
								},
								createdAt: '2026-08-07T10:00:00.000Z',
								updatedAt: '2026-08-07T10:00:00.000Z'
							}
						}
					];
		await route.fulfill({ json: { records } });
	});

	await page.goto('/view?actor=reader.example.com');
	await expect(page.getByRole('heading', { name: 'Public coast notes' })).toBeVisible();
	await expect(page.getByText('Sea thrift between the rocks.')).toBeVisible();
	await expect(page.locator('.remote-note img')).toBeVisible();
	await expect(page.getByLabel('Loaded account')).toContainText('@reader.example.com');
});

test('canonicalizes localhost before origin-scoped data is created', async ({ page }) => {
	await page.goto('http://localhost:4173/');
	await expect(page).toHaveURL('http://127.0.0.1:4173/');
});

test('persists an edit when the page reloads immediately after input', async ({ page }) => {
	await page.goto('/');
	await expect(page.locator('.local-status')).toHaveText('Saved in this browser');
	await page.locator('#notebook-title').fill('Last-second observation');
	await page.reload();
	await expect(page.locator('#notebook-title')).toHaveValue('Last-second observation');
});

test('a failed local save stays dirty and blocks the OAuth handoff until persistence succeeds', async ({
	page
}) => {
	await page.goto('/');
	await expect(page.locator('.local-status')).toHaveText('Saved in this browser');
	await page.evaluate(async () => {
		const path = '/src/lib/outbox.ts';
		const { getOutbox } = await import(path);
		const box = await getOutbox();
		const original = box.replaceWrites.bind(box);
		box.replaceWrites = async () => {
			throw new DOMException('Simulated local disk full', 'QuotaExceededError');
		};
		(window as unknown as { restoreLocalSave: () => void }).restoreLocalSave = () => {
			box.replaceWrites = original;
		};
	});
	await page.locator('#notebook-title').fill('Unsaved observation');
	await expect(page.locator('.local-status')).toHaveText('Local save failed');
	await page.getByRole('button', { name: 'Publish to ATProto' }).click();
	await expect(page.getByRole('heading', { name: /Sign in only when/ })).not.toBeVisible();
	await page.evaluate(() =>
		(window as unknown as { restoreLocalSave: () => void }).restoreLocalSave()
	);
	await page.getByRole('button', { name: 'Publish to ATProto' }).click();
	await expect(page.getByRole('heading', { name: /Sign in only when/ })).toBeVisible();
	await page.reload();
	await expect(page.locator('#notebook-title')).toHaveValue('Unsaved observation');
});

test('creates, persists, and restores a linked photo notebook before login', async ({ page }) => {
	const pageErrors: Error[] = [];
	page.on('pageerror', (error) => pageErrors.push(error));

	await page.goto('/');
	await expect(page.getByRole('heading', { name: /Make the notebook first/ })).toBeVisible();
	await expect(page.locator('.local-status')).toHaveText('Saved in this browser');

	await page.locator('#notebook-title').fill('North coast observations');
	await page.getByLabel('Note text').fill('Sea thrift between the rocks.');
	await page.locator('input[type=file]').setInputFiles({
		name: 'coast.png',
		mimeType: 'image/png',
		buffer: pixel
	});
	await expect(page.locator('.note img')).toBeVisible();
	await expect(page.locator('.local-status')).toHaveText('Saved in this browser');

	await page.getByText('Outbox inspector').click();
	await expect(page.locator('.inspector')).toContainText('dev.flo-bit.fieldNotesNotebook');
	await expect(page.locator('.inspector')).toContainText('sha256:');

	await page.reload();
	await expect(page.locator('#notebook-title')).toHaveValue('North coast observations');
	await expect(page.getByLabel('Note text')).toHaveValue('Sea thrift between the rocks.');
	await expect(page.locator('.note img')).toBeVisible();
	await expect(page.locator('.local-status')).toHaveText('Saved in this browser');

	await page.getByRole('button', { name: 'Publish to ATProto' }).click();
	await expect(page.getByRole('heading', { name: /Sign in only when/ })).toBeVisible();
	await expect(page.getByLabel('ATProto handle or DID')).toBeVisible();

	expect(pageErrors).toEqual([]);
});
