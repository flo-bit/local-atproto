import { test, expect } from '@playwright/test';

// Browser storage and invalidation only. No account or real server in this suite.
test('forgetting a join invalidates the other tab even on immediate reopen', async ({
	context,
	page
}) => {
	const args = {
		modulePath: '/src/lib/testing.ts',
		did: 'did:web:bob.invalid',
		spaceType: 'com.example.notes.page',
		uri: 'at:space/did:web:alice.invalid/com.example.notes.page/shared',
		sharedCollections: ['com.example.note']
	};
	const second = await context.newPage();
	await Promise.all([page.goto('/'), second.goto('/')]);
	const status = await page.evaluate(
		async ({ modulePath, did, spaceType, uri, sharedCollections }) => {
			const { openSpaces, MockPds } = await import(modulePath);
			const data = await openSpaces({ did, spaceType, sharedCollections });
			await data.joinSpace(uri);
			data.subscribe(async (event: { type: string }) => {
				if (event.type === 'changed' && !(await data.getSpace(uri)))
					document.body.dataset.invalidated = 'closed';
			});
			await data.connect({
				did,
				client: new MockPds().client(did),
				fetch: async () => {
					throw new Error('offline');
				}
			});
			await data.sync();
			return (await data.getSpace(uri)).error.code;
		},
		args
	);
	expect(status).toBe('network');
	await second.evaluate(async ({ modulePath, did, spaceType, uri, sharedCollections }) => {
		const { openSpaces } = await import(modulePath);
		const data = await openSpaces({ did, spaceType, sharedCollections });
		await data.joinSpace(uri);
		await data.forgetSpace(uri);
		await data.joinSpace(uri);
		await data.close();
	}, args);
	await expect(page.locator('body')).toHaveAttribute('data-invalidated', 'closed');
});
