import { test, expect, type BrowserContext } from '@playwright/test';
import { encode, toBytes } from '@atcute/cbor';
const modulePath = '/src/lib/personal.ts';
const did = 'did:plc:alice';
const spaceType = 'com.example.notes.personal';

async function mockAuth(context: BrowserContext) {
	await context.route('**/src/lib/atproto.ts*', async (route) =>
		route.fulfill({
			contentType: 'application/javascript',
			body: `
		import { createPersonalDataSession, writable, Client } from '${modulePath}';
		export const SPACE_TYPE = '${spaceType}';
		const signedOut = { did: null, client: null, agent: null, isLoggedIn: false, isInitializing: false, authorizationError: null, permissions: { did: null, requestedScope: null, grantedScope: [] } };
		const makeUser = did => ({ ...signedOut, did, isLoggedIn: true, client: new Client({ handler: async () => { throw new Error('Offline test PDS'); } }) });
		const user = writable(makeUser('${did}'));
		export const atproto = { user, metadata: { client_id: 'https://test.example/oauth-client-metadata.json' }, init: async () => {}, login: async (did = '${did}') => { user.set(makeUser(did)); }, logout: async () => { user.set(signedOut); } };
		export const session = createPersonalDataSession({ auth: atproto, spaceType: SPACE_TYPE });
		window.testSession = { session, atproto };
	`
		})
	);
}

test('records and content-addressed blob bytes survive browser reload offline', async ({
	page
}) => {
	await page.goto('/');
	const { id, document } = await page.evaluate(
		async ({ modulePath, did, spaceType }) => {
			const { openPersonalData, ComExampleNote } = await import(modulePath);
			const data = await openPersonalData({ did, spaceType });
			const document = await data.blobs.add(
				new Blob(['{"offline":true}'], { type: 'application/json' })
			);
			const id = await data
				.collection(ComExampleNote.mainSchema)
				.create({ title: 'Browser', text: 'Saved locally' });
			await data.close();
			return { id, document };
		},
		{ modulePath, did, spaceType }
	);
	await page.reload();
	const result = await page.evaluate(
		async ({ modulePath, did, spaceType, id, document }) => {
			const { openPersonalData, ComExampleNote } = await import(modulePath);
			const data = await openPersonalData({ did, spaceType });
			const entry = await data.collection(ComExampleNote.mainSchema).get(id);
			const body = await (await data.blobs.get(document, { cachedOnly: true })).text();
			const state = data.getSyncState();
			await data.close();
			return { entry, body, state };
		},
		{ modulePath, did, spaceType, id, document }
	);
	expect(result.entry).toMatchObject({
		valid: true,
		pending: true,
		value: { text: 'Saved locally' }
	});
	expect(result.body).toBe('{"offline":true}');
	expect(result.state).toEqual({ status: 'local-only', pendingCount: 1 });
});

test('internal reference decoder verifies complete owner repos in the browser', async ({
	page
}) => {
	const space = `at://${did}/space/${spaceType}/main`,
		revision = '3jzfcijpj2z2a';
	const meta = encode({
		$type: 'atproto-space-repo',
		ver: 1,
		repo: did,
		space,
		rev: revision,
		data: toBytes(
			Buffer.from('e5a00aa9991ac8a5ee3109844d84a55583bd20572ad3ffcd42792f3c36b183ad', 'hex')
		)
	});
	const length: number[] = [];
	let n = meta.length;
	do {
		const byte = n % 128;
		n = Math.floor(n / 128);
		length.push(byte + (n ? 128 : 0));
	} while (n);
	const valid = [0x2a, 0x6c, 1, 0, ...length, ...meta];
	await page.goto('/');
	const result = await page.evaluate(
		async ({ modulePath, did, spaceType, space, revision, valid }) => {
			const { Client, openPersonalData, ComExampleNote } = await import(modulePath);
			let corrupt = false;
			const client = new Client({
				handler: async (path) => {
					const method = new URL(path, 'https://pds.example').pathname.split('.').pop();
					const json = (data) =>
						new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } });
					if (method === 'getSpace')
						return json({ uri: space, policy: { $type: 'com.atproto.personalspace.policy' } });
					if (method === 'getLatestCommit')
						return json({
							commit: {
								ver: 1,
								repo: did,
								space,
								rev: corrupt ? '3jzfcijpj2z2b' : revision,
								data: { $bytes: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA' }
							}
						});
					if (method === 'getRepo') {
						const bytes = Uint8Array.from(valid);
						if (corrupt) bytes[bytes.length - 1] ^= 1;
						return new Response(bytes);
					}
					throw new Error('Unexpected method');
				}
			});
			const data = await openPersonalData({ did, spaceType });
			await data.connect({ did, client });
			await data.sync();
			const records = await data.collection(ComExampleNote.mainSchema).list();
			corrupt = true;
			let failure;
			try {
				await data.sync();
			} catch (error: any) {
				failure = error.code;
			}
			await data.close();
			return { records, failure };
		},
		{ modulePath, did, spaceType, space, revision, valid }
	);
	expect(result.records).toEqual([]);
	expect(result.failure).toBe('invalid-snapshot');
});

test('two tabs receive durable record notifications and reject stale saves', async ({
	page,
	context
}) => {
	await page.goto('/');
	const other = await context.newPage();
	await other.goto('/');
	for (const tab of [page, other])
		await tab.evaluate(
			async ({ modulePath, did, spaceType }) => {
				const { openPersonalData, ComExampleNote } = await import(modulePath);
				const data = await openPersonalData({ did, spaceType });
				const state = {
					data,
					notes: data.collection(ComExampleNote.mainSchema),
					notifications: 0,
					revision: 0
				};
				data.subscribe((event) => {
					if (event.type === 'records-changed') state.notifications++;
				});
				(window as any).personalTest = state;
			},
			{ modulePath, did, spaceType }
		);
	await page.evaluate(async () => {
		await (window as any).personalTest.notes.put('one', { title: '', text: 'first' });
	});
	await expect
		.poll(() => other.evaluate(() => (window as any).personalTest.notifications))
		.toBeGreaterThan(0);
	await other.evaluate(async () => {
		const s = (window as any).personalTest;
		s.revision = (await s.notes.get('one')).revision;
	});
	await page.evaluate(async () => {
		await (window as any).personalTest.notes.put('one', { title: '', text: 'second' });
	});
	const failure = await other.evaluate(async () => {
		const s = (window as any).personalTest;
		try {
			await s.notes.put('one', { title: '', text: 'stale' }, { expectedRevision: s.revision });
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

test('private editor retains pending notes on logout and isolates the next user', async ({
	page,
	context
}) => {
	await mockAuth(context);
	await page.goto('/');
	await page.getByRole('button', { name: 'New note' }).click();
	await page.getByRole('textbox', { name: 'Note', exact: true }).fill('Alice secret');
	await page.getByRole('button', { name: 'Sign out' }).click();
	await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
	await page.reload();
	await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
	await page.getByLabel('Handle or DID').fill('did:plc:bob');
	await page.getByRole('button', { name: 'Sign in', exact: true }).click();
	await expect(page.getByRole('button', { name: 'New note' })).toBeVisible();
	await expect(page.getByRole('textbox', { name: 'Note', exact: true })).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Alice secret' })).toHaveCount(0);
	await page.getByRole('button', { name: 'Sign out' }).click();
	await page.getByLabel('Handle or DID').fill(did);
	await page.getByRole('button', { name: 'Sign in', exact: true }).click();
	await expect(page.getByRole('textbox', { name: 'Note', exact: true })).toHaveValue(
		'Alice secret'
	);
	const pending = await page.evaluate(async (modulePath) => {
		const { get } = await import(modulePath);
		return get((window as any).testSession.session).data.getSyncState().pendingCount;
	}, modulePath);
	expect(pending).toBe(1);
});

test('minimal text editor switches and deletes notes without attachment UI', async ({
	page,
	context
}) => {
	await mockAuth(context);
	await page.goto('/');
	await page.getByRole('button', { name: 'New note' }).click();
	await page.getByRole('textbox', { name: 'Note', exact: true }).fill('First note');
	await page.getByRole('button', { name: 'New note' }).click();
	await page.getByRole('textbox', { name: 'Note', exact: true }).fill('Second note');
	await page.getByRole('button', { name: 'First note', exact: true }).click();
	await expect(page.getByRole('textbox', { name: 'Note', exact: true })).toHaveValue('First note');
	await expect(page.getByRole('status')).toHaveCount(1);
	await expect(page.locator('input[type=file]')).toHaveCount(0);
	await expect(page.getByRole('button', { name: /attach|download/i })).toHaveCount(0);
	await page.getByRole('button', { name: 'Delete note' }).click();
	await expect(page.getByRole('button', { name: 'First note', exact: true })).toHaveCount(0);
	await expect(page.getByRole('textbox', { name: 'Note', exact: true })).toHaveValue('Second note');
	await page.reload();
	await expect(page.getByRole('textbox', { name: 'Note', exact: true })).toHaveValue('Second note');
});

test('explicit sign-out closes the private editor in other tabs and survives reload', async ({
	page,
	context
}) => {
	await mockAuth(context);
	await page.goto('/');
	await page.getByRole('button', { name: 'New note' }).click();
	await page.getByRole('textbox', { name: 'Note', exact: true }).fill('Shared cache');
	const other = await context.newPage();
	await other.goto('/');
	await expect(other.getByRole('textbox', { name: 'Note', exact: true })).toHaveValue(
		'Shared cache'
	);
	await page.getByRole('button', { name: 'Sign out' }).click();
	await expect(other.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
	await other.reload();
	await expect(other.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
});

test('the loaded editor stays usable after session expiry and network loss', async ({
	page,
	context
}) => {
	await mockAuth(context);
	await page.goto('/');
	await page.getByRole('button', { name: 'New note' }).click();
	await page.evaluate(() => {
		(window as any).testSession.atproto.user.set({
			did: null,
			client: null,
			isLoggedIn: false,
			isInitializing: false,
			authorizationError: 'failed'
		});
	});
	await expect(page.getByText('Local only', { exact: true })).toBeVisible();
	await context.setOffline(true);
	await page
		.getByRole('textbox', { name: 'Note', exact: true })
		.fill('Edited without a session or network');
	await expect(page.getByText('Local only', { exact: true })).toBeVisible();
	const text = await page.evaluate(async (modulePath) => {
		const { openPersonalData, ComExampleNote } = await import(modulePath);
		const reopened = await openPersonalData({
			did: 'did:plc:alice',
			spaceType: 'com.example.notes.personal'
		});
		const rows = await reopened.collection(ComExampleNote.mainSchema).list();
		await reopened.close();
		return rows[0].value.text;
	}, modulePath);
	expect(text).toBe('Edited without a session or network');
});

test('failed editor persistence blocks logout without hiding the unsaved buffer', async ({
	page,
	context
}) => {
	await mockAuth(context);
	await page.goto('/');
	await page.getByRole('button', { name: 'New note' }).click();
	await page.evaluate(() => {
		const original = IDBObjectStore.prototype.put;
		(window as any).restorePut = () => {
			IDBObjectStore.prototype.put = original;
		};
		IDBObjectStore.prototype.put = function (...args) {
			if (this.name === 'records') throw new DOMException('full', 'QuotaExceededError');
			return original.apply(this, args);
		};
	});
	await page.getByRole('textbox', { name: 'Note', exact: true }).fill('Keep this unsaved text');
	await expect(page.getByRole('alert')).toBeVisible();
	await page.getByRole('button', { name: 'Sign out' }).click();
	await expect(page.getByRole('textbox', { name: 'Note', exact: true })).toHaveValue(
		'Keep this unsaved text'
	);
	await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0);
	await page.evaluate(() => {
		(window as any).restorePut();
	});
	await page.getByRole('textbox', { name: 'Note', exact: true }).fill('Saved after quota recovery');
	await page.getByRole('button', { name: 'Sign out' }).click();
	await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
});

test('client metadata declares only identity and private text-record grants', async ({
	request
}) => {
	const response = await request.get('/oauth-client-metadata.json');
	expect(response.ok()).toBe(true);
	const metadata = await response.json(),
		scopes = metadata.scope.split(' ');
	expect(scopes).toEqual([
		'atproto',
		`space:${spaceType}?authority=self&skey=main&collection=com.example.note&action=read_self&action=create&action=update&action=delete&manage=create`
	]);
	expect(metadata.dpop_bound_access_tokens).toBe(true);
});
