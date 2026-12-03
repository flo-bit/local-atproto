import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';

// Private Notes with real sign-in against a real PDS on a disposable local network.
// One account on two "devices" (two browser contexts), and a second account that must see nothing.

const required = (name: string) => {
	const value = process.env[name];
	if (!value) throw new Error(`${name} is missing. Run node run.mjs.`);
	return value;
};
const app = required('NOTES_APP_URL');
const pds = required('NOTES_PDS');
const plc = required('NOTES_PLC');
const port = required('NOTES_HTTPS_PORT');
const alice = { did: required('NOTES_ALICE_DID'), password: required('NOTES_ALICE_PASSWORD') };
const bob = { did: required('NOTES_BOB_DID'), password: required('NOTES_BOB_PASSWORD') };
const SPACE_TYPE = 'com.example.notes.page';
const NOTE = 'com.example.note';
const shots = required('NOTES_SCREENSHOTS');
mkdirSync(shots, { recursive: true });
const allowed = new Set([app, pds, plc]);
const refused = new Set<string>();
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

/** Straight at the PDS from the test runner, on the port the network is published on. */
async function xrpc(
	method: string,
	options: {
		params?: Record<string, string>;
		body?: unknown;
		token?: string;
		blob?: { type: string; bytes: Uint8Array };
	} = {}
) {
	const url = new URL(`${pds}/xrpc/${method}`);
	url.port = port;
	for (const [key, value] of Object.entries(options.params ?? {})) url.searchParams.set(key, value);
	const post = options.body !== undefined || options.blob !== undefined;
	const response = await fetch(url, {
		method: post ? 'POST' : 'GET',
		headers: {
			...(options.blob
				? { 'content-type': options.blob.type }
				: options.body === undefined
					? {}
					: { 'content-type': 'application/json' }),
			...(options.token ? { authorization: `Bearer ${options.token}` } : {})
		},
		body: options.blob
			? Buffer.from(options.blob.bytes)
			: options.body === undefined
				? undefined
				: JSON.stringify(options.body),
		signal: AbortSignal.timeout(20_000)
	});
	const bytes = new Uint8Array(await response.arrayBuffer());
	let body: Json = {};
	try {
		body = JSON.parse(new TextDecoder().decode(bytes));
	} catch {
		// Not JSON: an archive or a blob.
	}
	return { status: response.status, body, bytes, type: response.headers.get('content-type') ?? '' };
}
/** A request that must succeed. */
async function ok(method: string, options: Parameters<typeof xrpc>[1]) {
	const result = await xrpc(method, options);
	expect(result.status, `${method}: ${JSON.stringify(result.body)}`).toBe(200);
	return result;
}
/** A request that must be refused with exactly this status and error name. */
async function denied(
	method: string,
	options: Parameters<typeof xrpc>[1],
	status: number,
	error: string
) {
	const result = await xrpc(method, options);
	expect(result.status, `${method}: ${JSON.stringify(result.body)}`).toBe(status);
	expect(result.body.error).toBe(error);
	return result;
}
/** Scope strings in one form: parameters sorted, the default authority spelled out. */
const canonicalScope = (scope: string) => {
	const [resource, query = ''] = scope.split('?') as [string, string?];
	const params = new URLSearchParams(query);
	const pairs = [...params].map(([key, value]) =>
		key === 'authority' && value === 'self' ? `authority=${alice.did}` : `${key}=${value}`
	);
	if (resource.startsWith('space:') && !params.has('authority'))
		pairs.push(`authority=${alice.did}`);
	return pairs.length ? `${resource}?${pairs.sort().join('&')}` : resource;
};
/** A password session, used only to look at what the server holds. Never given to the app. */
async function session(account: { did: string; password: string }) {
	const created = await xrpc('com.atproto.server.createSession', {
		body: { identifier: account.did, password: account.password }
	});
	expect(created.status).toBe(200);
	return created.body.accessJwt as string;
}
const note = (page: Page) => page.getByRole('textbox', { name: 'Note', exact: true });
const status = (page: Page) => page.getByRole('status');

/** The account host's own pages: password when asked, then consent. Returns whether consent was shown. */
async function approve(page: Page, name: string, capture?: string) {
	const password = page.locator('input[name=password]');
	const authorize = page.getByRole('button', { name: /^(authorize|accept|allow)/i }).first();
	await expect(password.or(authorize).first()).toBeVisible();
	if (await password.isVisible()) {
		const user = page.locator('input[name=username]');
		if ((await user.count()) && (await user.isEditable()) && !(await user.inputValue()))
			await user.fill(alice.did);
		await password.fill(alice.password);
		await page.locator('button[type=submit]').last().click();
	}
	await expect(authorize).toBeVisible();
	if (capture) await page.screenshot({ path: resolve(shots, capture), fullPage: true });
	const text = (await page.locator('body').innerText()).replace(/\s+/g, ' ');
	await authorize.click();
	void name;
	return text;
}
async function device(browser: Browser, contexts: BrowserContext[]) {
	const context = await browser.newContext({
		serviceWorkers: 'block',
		viewport: { width: 1100, height: 720 }
	});
	contexts.push(context);
	// Nothing outside the app and its private network is contacted.
	await context.route('**/*', (route) => {
		const origin = new URL(route.request().url()).origin;
		if (allowed.has(origin)) return route.continue();
		refused.add(origin);
		return route.abort();
	});
	return context.newPage();
}
async function signIn(page: Page, capture?: string) {
	await page.goto(app);
	await page.getByLabel('Handle or DID').fill(alice.did);
	const button = page.getByRole('button', { name: 'Sign in', exact: true });
	await expect(button).toBeEnabled();
	await button.click();
	await page.waitForURL((url) => url.origin === pds, { waitUntil: 'domcontentloaded' });
	const consent = await approve(page, 'alice', capture);
	await page.waitForURL((url) => url.origin === app, { waitUntil: 'domcontentloaded' });
	await expect(page.getByRole('button', { name: 'New note' })).toBeVisible();
	return consent;
}
async function create(page: Page, text: string) {
	await page.getByRole('button', { name: 'New note' }).click();
	await expect(note(page)).toBeEnabled();
	await note(page).fill(text);
	await expect(page.getByRole('button', { name: text.split('\n')[0]!, exact: true })).toBeVisible();
}

test('private notes on a real PDS: sign-in, one space per note, image, second device, conflict, delete', async ({
	browser
}) => {
	const contexts: BrowserContext[] = [];
	try {
		// ---- the fixtures are real accounts, and the space declaration is resolvable ----
		const describe = await xrpc('com.atproto.server.describeServer');
		expect(describe.status).toBe(200);
		const document = await fetch(Object.assign(new URL(`${plc}/${alice.did}`), { port })).then(
			(r) => r.json()
		);
		expect(JSON.stringify(document.service)).toContain(new URL(pds).host);

		// ---- sign in through the PDS's own consent screen, with the spaceScopes() grants ----
		const one = await device(browser, contexts);
		const consent = await signIn(one, '01-consent.png');
		// The consent screen names the space by the title of its published declaration.
		expect(consent).toContain('Note');
		// The token grants exactly what the app asked for: the spaceScopes() strings, no more.
		const scopes = await one.evaluate(async (path) => {
			const { atproto, SCOPES } = await import(path);
			return {
				granted: (await atproto.getPermissions()).grantedScope as string[],
				requested: SCOPES as string[]
			};
		}, '/src/lib/atproto.ts');
		expect(scopes.requested.some((scope) => scope.startsWith(`space:${SPACE_TYPE}?`))).toBe(true);
		expect(scopes.granted.map(canonicalScope).sort()).toEqual(
			scopes.requested.map(canonicalScope).sort()
		);
		await one.screenshot({ path: resolve(shots, '02-signed-in-empty.png') });

		// ---- several notes, one space each; an edit; an image ----
		await create(one, 'Groceries\ncoffee, milk');
		await create(one, 'Trip ideas');
		await create(one, 'Reading list');
		await one.getByRole('button', { name: 'Trip ideas', exact: true }).click();
		await expect(note(one)).toHaveValue('Trip ideas');
		await note(one).fill('Trip ideas\nLisbon in spring');
		// A 2×2 PNG.
		const png = Buffer.from(
			'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAFklEQVR42mP8z8Dwn4EIwDiqEF8oAQBf9AoL/k2KLAAAAABJRU5ErkJggg==',
			'base64'
		);
		await one
			.getByLabel('Add image')
			.setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: png });
		await expect(one.getByRole('img', { name: 'Attached to this note' })).toBeVisible();
		await expect(status(one)).toHaveText('Synced');
		await one.screenshot({ path: resolve(shots, '03-three-notes-synced.png') });

		// ---- what the server holds ----
		const token = await session(alice);
		const listed = await xrpc('com.atproto.space.listSpaces', {
			token,
			params: { spaceDid: alice.did, spaceType: SPACE_TYPE }
		});
		expect(listed.status).toBe(200);
		expect(listed.body.spaces).toHaveLength(3);
		const texts: string[] = [];
		const spaceOf = new Map<string, string>();
		let imageCid = '';
		for (const { space } of listed.body.spaces as Array<{ space: string }>) {
			expect(space.startsWith(`at:space/${alice.did}/${SPACE_TYPE}/`)).toBe(true);
			const info = await xrpc('com.atproto.space.getSpace', { token, params: { space } });
			expect(info.body.policy.$type).toBe('com.atproto.memberspace.policy');
			expect(info.body.policy.publicRead ?? false).toBe(false);
			expect(info.body.policy.publicWrite ?? false).toBe(false);
			const members = await xrpc('com.atproto.memberspace.listMembers', {
				token,
				params: { space }
			});
			expect(members.body.members).toEqual([]);
			const records = await xrpc('com.atproto.space.listRecords', {
				token,
				params: { space, repo: alice.did }
			});
			expect(records.body.records).toHaveLength(1);
			expect(records.body.records[0]).toMatchObject({ collection: NOTE, rkey: 'self' });
			texts.push(records.body.records[0].value.text);
			spaceOf.set(records.body.records[0].value.title, space);
			imageCid ||= records.body.records[0].value.image?.ref?.$link ?? '';
		}
		expect(texts.sort()).toEqual([
			'Groceries\ncoffee, milk',
			'Reading list',
			'Trip ideas\nLisbon in spring'
		]);
		expect(imageCid).toMatch(/^bafkrei/);

		// ---- nothing of it is public, and another account sees nothing ----
		// Each refusal is checked by status and error name, next to the same request answered for
		// whoever may read: a wrong port, path or parameter cannot make a check pass.
		const withImage = spaceOf.get('Trip ideas')!;
		expect(withImage).toBeTruthy();
		// Positive controls for the public endpoints: a public record with a blob of the same
		// account, written here by the test (not by the app).
		const marker = await ok('com.atproto.repo.uploadBlob', {
			token,
			blob: { type: 'image/png', bytes: new Uint8Array([1, 2, 3, 4]) }
		});
		const MARKER = 'com.example.marker';
		await ok('com.atproto.repo.putRecord', {
			token,
			body: {
				repo: alice.did,
				collection: MARKER,
				rkey: 'self',
				record: { $type: MARKER, image: marker.body.blob }
			}
		});
		const markerRecords = await ok('com.atproto.repo.listRecords', {
			params: { repo: alice.did, collection: MARKER }
		});
		expect(markerRecords.body.records).toHaveLength(1);
		const publicRecords = await ok('com.atproto.repo.listRecords', {
			params: { repo: alice.did, collection: NOTE }
		});
		expect(publicRecords.body.records).toEqual([]);
		const described = await ok('com.atproto.repo.describeRepo', { params: { repo: alice.did } });
		expect(described.body.did).toBe(alice.did);
		expect(described.body.collections).toContain(MARKER);
		expect(described.body.collections).not.toContain(NOTE);
		await ok('com.atproto.sync.getBlob', {
			params: { did: alice.did, cid: marker.body.blob.ref.$link }
		});
		await denied(
			'com.atproto.sync.getBlob',
			{ params: { did: alice.did, cid: imageCid } },
			400,
			'BlobNotFound'
		);
		// The private endpoints answer the owner ...
		const repo = { space: withImage, repo: alice.did };
		const owned = await ok('com.atproto.space.getRepo', { token, params: repo });
		expect(owned.type).toContain('application/vnd.dasl.star');
		expect(owned.bytes.length).toBeGreaterThan(0);
		const ownBlob = await ok('com.atproto.space.getBlob', {
			token,
			params: { ...repo, cid: imageCid }
		});
		expect(Buffer.from(ownBlob.bytes).equals(png)).toBe(true);
		// ... and nobody else: not without credentials, not another account.
		await denied('com.atproto.space.getRepo', { params: repo }, 401, 'AuthMissing');
		const other = await session(bob);
		await denied('com.atproto.space.getRepo', { token: other, params: repo }, 400, 'RepoNotFound');
		await denied(
			'com.atproto.space.getBlob',
			{ token: other, params: { ...repo, cid: imageCid } },
			400,
			'RepoNotFound'
		);
		const foreign = await ok('com.atproto.space.listSpaces', {
			token: other,
			params: { spaceDid: alice.did, spaceType: SPACE_TYPE }
		});
		expect(foreign.body.spaces).toEqual([]);

		// ---- a token refresh at the authorization server; sync goes on with the new token ----
		const refresh = await one.evaluate(async (path) => {
			const { atproto } = await import(path);
			const token = () => {
				let user: { agent: { session: { token: { access: string; expires_at?: number } } } };
				atproto.user.subscribe((value: typeof user) => (user = value))();
				return user!.agent.session.token;
			};
			const before = token();
			// Skips the stored token: a refresh-token grant with DPoP at the real server.
			await atproto.getPermissions({ refresh: true });
			const after = token();
			return {
				changed: after.access !== before.access,
				later: (after.expires_at ?? 0) >= (before.expires_at ?? 0)
			};
		}, '/src/lib/atproto.ts');
		expect(refresh).toEqual({ changed: true, later: true });
		await one.getByRole('button', { name: 'Reading list', exact: true }).click();
		await expect(note(one)).toHaveValue('Reading list');
		await note(one).fill('Reading list\nafter a token refresh');
		await expect(status(one)).toHaveText('Synced');
		const readingList = spaceOf.get('Reading list')!;
		const afterRefresh = await ok('com.atproto.space.listRecords', {
			token,
			params: { space: readingList, repo: alice.did }
		});
		expect(afterRefresh.body.records[0].value.text).toBe('Reading list\nafter a token refresh');

		// ---- sign out keeps nothing visible; signing in again brings the notes back ----
		await one.getByRole('button', { name: 'Sign out' }).click();
		await expect(one.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
		await expect(one.getByRole('button', { name: 'Reading list', exact: true })).toHaveCount(0);
		await signIn(one);
		await expect(one.getByRole('button', { name: 'Reading list', exact: true })).toBeVisible();
		await expect(status(one)).toHaveText('Synced');
		await one.reload();
		await expect(one.getByRole('button', { name: 'Reading list', exact: true })).toBeVisible();

		// ---- a second device: everything arrives, the image through the private endpoint ----
		const two = await device(browser, contexts);
		await signIn(two);
		for (const title of ['Groceries', 'Trip ideas', 'Reading list'])
			await expect(two.getByRole('button', { name: title, exact: true })).toBeVisible();
		await expect(status(two)).toHaveText('Synced');
		await two.getByRole('button', { name: 'Trip ideas', exact: true }).click();
		await expect(note(two)).toHaveValue('Trip ideas\nLisbon in spring');
		await expect(two.getByRole('img', { name: 'Attached to this note' })).toBeVisible();
		await two.screenshot({ path: resolve(shots, '04-second-device.png') });

		// ---- an edit on both sides: the server's version wins, the local one is kept ----
		await two.getByRole('button', { name: 'Groceries', exact: true }).click();
		await expect(note(two)).toHaveValue('Groceries\ncoffee, milk');
		await contexts[1]!.setOffline(true);
		await note(two).fill('Groceries\ncoffee, milk, bread (second device)');
		await expect(status(two)).toHaveText('Local only');
		await one.getByRole('button', { name: 'Groceries', exact: true }).click();
		await note(one).fill('Groceries\ncoffee, milk, eggs (first device)');
		await expect(status(one)).toHaveText('Synced');
		// Back online, the dataset retries by itself.
		await contexts[1]!.setOffline(false);
		await expect(two.getByRole('alert')).toContainText('Another device changed this note.');
		await expect(two.getByRole('alert')).toContainText('bread (second device)');
		await expect(note(two)).toHaveValue('Groceries\ncoffee, milk, eggs (first device)');
		await two.screenshot({ path: resolve(shots, '05-conflict-copy.png') });
		await two.getByRole('button', { name: 'Use mine' }).click();
		await expect(note(two)).toHaveValue('Groceries\ncoffee, milk, bread (second device)');
		await expect(two.getByRole('alert')).toHaveCount(0);
		await expect(status(two)).toHaveText('Synced');
		// The first device receives it on its next pass.
		await one.reload();
		await one.getByRole('button', { name: 'Groceries', exact: true }).click();
		await expect(note(one)).toHaveValue('Groceries\ncoffee, milk, bread (second device)');

		// ---- deleting a note deletes its space, here and on the other device ----
		await one.getByRole('button', { name: 'Reading list', exact: true }).click();
		await expect(note(one)).toHaveValue('Reading list\nafter a token refresh');
		await one.getByRole('button', { name: 'Delete note' }).click();
		await expect(one.getByRole('button', { name: 'Reading list', exact: true })).toHaveCount(0);
		await expect(status(one)).toHaveText('Synced');
		await expect
			.poll(async () => {
				const now = await xrpc('com.atproto.space.listSpaces', {
					token,
					params: { spaceDid: alice.did, spaceType: SPACE_TYPE }
				});
				return (now.body.spaces ?? []).length;
			})
			.toBe(2);
		await two.reload();
		await expect(two.getByRole('button', { name: 'Trip ideas', exact: true })).toBeVisible();
		await expect(two.getByRole('button', { name: 'Reading list', exact: true })).toHaveCount(0);
		await expect(status(two)).toHaveText('Synced');
		await one.screenshot({ path: resolve(shots, '06-after-delete.png') });

		// ---- sign out and remove the notes from this device: the database is gone ----
		const datasets = () =>
			one.evaluate(async () =>
				(await indexedDB.databases())
					.map((database) => database.name ?? '')
					.filter((name) => name.startsWith('local-atproto:spaces:'))
			);
		expect(await datasets()).toHaveLength(1);
		await one.evaluate(async (path) => {
			const { session } = await import(path);
			await session.logout({ erase: true });
		}, '/src/lib/atproto.ts');
		await expect(one.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
		expect(await datasets()).toEqual([]);
		// Signing in again downloads the notes from the server into a new database.
		await signIn(one);
		await expect(one.getByRole('button', { name: 'Groceries', exact: true })).toBeVisible();
		await expect(one.getByRole('button', { name: 'Trip ideas', exact: true })).toBeVisible();
		await expect(status(one)).toHaveText('Synced');
		expect(await datasets()).toHaveLength(1);

		// ---- spaces not known to be private get nothing ----
		// Other software holding the account's grant for this space type: a public space of the
		// type with a record; "Trip ideas" deleted and made again in public under the same key;
		// "Groceries" made public in place, which changes no record.
		const PUBLIC = { $type: 'com.atproto.memberspace.policy', publicRead: true };
		const serverTexts = async (space: string) =>
			(
				(await ok('com.atproto.space.listRecords', { token, params: { space, repo: alice.did } }))
					.body.records as Array<{ value: { text: string } }>
			)
				.map((r) => r.value.text)
				.sort();
		const publish = async (skey: string, text: string) => {
			await ok('com.atproto.space.createSpace', {
				token,
				body: { spaceType: SPACE_TYPE, skey, policy: PUBLIC }
			});
			const space = `at:space/${alice.did}/${SPACE_TYPE}/${skey}`;
			await ok('com.atproto.space.putRecord', {
				token,
				body: {
					space,
					repo: alice.did,
					collection: NOTE,
					rkey: 'self',
					record: { $type: NOTE, title: text.split('\n')[0], text }
				}
			});
			return space;
		};
		const elsewhere = await publish('made-public-elsewhere', 'Public elsewhere');
		await ok('com.atproto.space.deleteSpace', { token, body: { space: withImage } });
		await publish(withImage.split('/').pop()!, 'Trip ideas\n(made public elsewhere)');
		const groceries = spaceOf.get('Groceries')!;
		const groceriesBefore = await serverTexts(groceries);
		await ok('com.atproto.space.updateSpace', {
			token,
			body: { space: groceries, policy: PUBLIC }
		});
		// A reload is a new session: it lists, finds two spaces it must not use, and says so
		// rather than "Loading".
		await one.reload();
		await expect(status(one)).toHaveText('2 not synced');
		await expect(one.getByRole('button', { name: 'Public elsewhere', exact: true })).toHaveCount(0);
		// The user edits both notes that became public. Nothing is written into either.
		for (const [title, text] of [
			['Trip ideas', 'Trip ideas\nSECRET plan'],
			['Groceries', 'Groceries\nSECRET list']
		] as const) {
			await one.getByRole('button', { name: title, exact: true }).click();
			await expect(note(one)).toBeEnabled();
			await note(one).fill(text);
			await expect(status(one)).not.toHaveText(/Saving|Not saved/);
		}
		await expect(status(one)).toHaveText('3 not synced');
		await expect(one.getByRole('button', { name: 'Retry' })).toBeVisible();
		await one.getByRole('button', { name: 'Retry' }).click();
		await expect(status(one)).toHaveText('3 not synced');
		await one.screenshot({ path: resolve(shots, '07-refused-spaces.png') });
		expect(await serverTexts(withImage)).toEqual(['Trip ideas\n(made public elsewhere)']);
		expect(await serverTexts(groceries)).toEqual(groceriesBefore);
		expect(await serverTexts(elsewhere)).toEqual(['Public elsewhere']);
		// The edits are kept on the device.
		await one.getByRole('button', { name: 'Groceries', exact: true }).click();
		await expect(note(one)).toHaveValue('Groceries\nSECRET list');

		// Still nothing public after all of it.
		const after = await ok('com.atproto.repo.listRecords', {
			params: { repo: alice.did, collection: NOTE }
		});
		expect(after.body.records).toEqual([]);
		console.log(`Origins the browser was refused: ${[...refused].join(', ') || 'none'}`);
	} finally {
		await Promise.all(contexts.map((context) => context.close().catch(() => {})));
	}
});
