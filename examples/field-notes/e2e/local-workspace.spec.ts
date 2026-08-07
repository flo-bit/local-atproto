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
