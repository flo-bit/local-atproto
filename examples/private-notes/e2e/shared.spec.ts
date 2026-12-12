import { test, expect } from '@playwright/test';

// Browser storage and invalidation only. No account or real server in this suite.
test('forgetting an experimental join invalidates the other tab even on immediate reopen', async ({
	context,
	page
}) => {
	const args = {
		modulePath: '/src/lib/testing.ts',
		did: 'did:web:bob.invalid',
		spaceType: 'com.example.notes.page',
		uri: 'at:space/did:web:alice.invalid/com.example.notes.page/shared'
	};
	const second = await context.newPage();
	await Promise.all([page.goto('/'), second.goto('/')]);
	const status = await page.evaluate(async ({ modulePath, did, spaceType, uri }) => {
		const { openSpaces, ComExampleNote } = await import(modulePath);
		const data = await openSpaces({ did, spaceType });
		const joined = await data.joinSpace(uri, {
			experimental: true,
			schema: ComExampleNote.mainSchema
		});
		joined.subscribe(async () => {
			try {
				await joined.view();
			} catch (error) {
				document.body.dataset.invalidated = (error as { code: string }).code;
			}
		});
		// Load the real SDK chunk but do not allow any network access.
		const offline = async () => {
			throw new Error('offline');
		};
		try {
			await joined.sync({ session: { did, handle: offline }, fetch: offline });
		} catch (error) {
			return [(error as { code: string }).code, (await joined.view()).status];
		}
	}, args);
	expect(status).toEqual(['network', 'new']);
	await second.evaluate(async ({ modulePath, did, spaceType, uri }) => {
		const { openSpaces, ComExampleNote } = await import(modulePath);
		const data = await openSpaces({ did, spaceType });
		const options = { experimental: true, schema: ComExampleNote.mainSchema };
		await (await data.joinSpace(uri, options)).forget();
		await data.joinSpace(uri, options);
		await data.close();
	}, args);
	await expect(page.locator('body')).toHaveAttribute('data-invalidated', 'closed');
});
