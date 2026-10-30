import { test, expect } from '@playwright/test';
import { encode, toBytes } from '@atcute/cbor';
// Exercise the actual packaged API and generated schema through the example's browser entry.
const modules = { core: '/src/lib/personal.ts', schema: '/src/lib/personal.ts' };

test('personal records and blob bytes survive a real browser reload', async ({ page }) => {
	await page.goto('/');
	const name = `personal-browser-${crypto.randomUUID()}`;
	const id = await page.evaluate(
		async ({ modules, name }) => {
			const { openPersonalData } = await import(modules.core);
			const { ComExampleNote } = await import(modules.schema);
			const data = await openPersonalData({
				namespace: 'com.example.notes',
				spaceType: 'com.example.personal',
				databaseName: name,
				syncIntervalMs: 0
			});
			const document = await data.blobs.add(
				new Blob(['{"version":1,"text":"offline"}'], { type: 'application/json' })
			);
			const id = await data
				.collection(ComExampleNote.mainSchema)
				.create({ title: 'Browser', text: 'Saved locally', document });
			await data.close();
			return id;
		},
		{ modules, name }
	);
	await page.reload();
	const result = await page.evaluate(
		async ({ modules, name, id }) => {
			const { openPersonalData } = await import(modules.core);
			const { ComExampleNote } = await import(modules.schema);
			const data = await openPersonalData({
				namespace: 'com.example.notes',
				spaceType: 'com.example.personal',
				databaseName: name,
				syncIntervalMs: 0
			});
			const entry = await data.collection(ComExampleNote.mainSchema).get(id);
			const body = await (await data.blobs.get(entry.value.document, { cachedOnly: true })).text();
			const state = data.getSyncState();
			await data.close();
			return { entry, body, state };
		},
		{ modules, name, id }
	);
	expect(result.entry).toMatchObject({
		valid: true,
		pending: true,
		value: { title: 'Browser', text: 'Saved locally' }
	});
	expect(result.body).toBe('{"version":1,"text":"offline"}');
	expect(result.state).toEqual({ status: 'local-only' });
});

test('reference Spaces decoder verifies an owner repo in the browser without Node polyfills', async ({
	page
}) => {
	const did = 'did:plc:alice';
	const spaceType = 'com.example.personal';
	const space = `at://${did}/space/${spaceType}/main`;
	const revision = '3jzfcijpj2z2a';
	const makeArchive = (digest: Uint8Array) => {
		const meta = encode({
			$type: 'atproto-space-repo',
			ver: 1,
			repo: did,
			space,
			rev: revision,
			data: toBytes(digest)
		});
		const length: number[] = [];
		let n = meta.length;
		do {
			const byte = n % 128;
			n = Math.floor(n / 128);
			length.push(byte + (n ? 128 : 0));
		} while (n);
		return [0x2a, 0x6c, 1, 0, ...length, ...meta];
	};
	// Independent fixed empty-repo digest from the upstream protocol test vector.
	const valid = makeArchive(
		Buffer.from('e5a00aa9991ac8a5ee3109844d84a55583bd20572ad3ffcd42792f3c36b183ad', 'hex')
	);
	const corrupt = makeArchive(new Uint8Array(32));
	await page.goto('/');
	const result = await page.evaluate(
		async ({ modules, did, spaceType, valid, corrupt }) => {
			const { createAtcutePersonalConnection } = await import(modules.core);
			let bytes = valid;
			const connection = createAtcutePersonalConnection({
				did,
				spaceType,
				client: {
					async get() {
						return {
							ok: true,
							data: new ReadableStream({
								start(c) {
									c.enqueue(Uint8Array.from(bytes));
									c.close();
								}
							})
						};
					}
				}
			});
			const snapshot = await connection.getRepo(new AbortController().signal);
			bytes = corrupt;
			let failure: string | undefined;
			try {
				await connection.getRepo(new AbortController().signal);
			} catch (error: any) {
				failure = error.code;
			}
			return { snapshot, failure };
		},
		{ modules, did, spaceType, valid, corrupt }
	);
	expect(result.snapshot).toEqual({ revision, records: [] });
	expect(result.failure).toBe('invalid-snapshot');
});

test('two real tabs receive notifications and reject stale editor saves', async ({
	page,
	context
}) => {
	const name = `personal-tabs-${crypto.randomUUID()}`;
	await page.goto('/');
	const other = await context.newPage();
	await other.goto('/');
	for (const tab of [page, other])
		await tab.evaluate(
			async ({ modules, name }) => {
				const { openPersonalData } = await import(modules.core);
				const { ComExampleNote } = await import(modules.schema);
				const data = await openPersonalData({
					namespace: 'com.example.notes',
					spaceType: 'com.example.personal',
					databaseName: name,
					syncIntervalMs: 0
				});
				const state = {
					data,
					notes: data.collection(ComExampleNote.mainSchema),
					notifications: 0,
					revision: 0
				};
				data.subscribe((event: { type: string }) => {
					if (event.type === 'records-changed') state.notifications++;
				});
				Object.assign(window, { personalTest: state });
			},
			{ modules, name }
		);
	await page.evaluate(async () => {
		await (window as any).personalTest.notes.create({ title: '', text: 'first' }, { id: 'one' });
	});
	await expect
		.poll(() => other.evaluate(() => (window as any).personalTest.notifications))
		.toBeGreaterThan(0);
	await other.evaluate(async () => {
		const state = (window as any).personalTest;
		state.revision = (await state.notes.get('one')).revision;
	});
	await page.evaluate(async () => {
		await (window as any).personalTest.notes.put('one', { title: '', text: 'second' });
	});
	const failure = await other.evaluate(async () => {
		const state = (window as any).personalTest;
		try {
			await state.notes.put(
				'one',
				{ title: '', text: 'stale' },
				{ expectedRevision: state.revision }
			);
			return null;
		} catch (error: any) {
			return error.code;
		}
	});
	expect(failure).toBe('stale-record');
	for (const tab of [page, other])
		await tab.evaluate(async () => {
			await (window as any).personalTest.data.close();
		});
});
