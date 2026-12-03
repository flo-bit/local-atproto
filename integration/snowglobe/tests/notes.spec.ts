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
	options: { params?: Record<string, string>; body?: unknown; token?: string } = {}
) {
	const url = new URL(`${pds}/xrpc/${method}`);
	url.port = port;
	for (const [key, value] of Object.entries(options.params ?? {})) url.searchParams.set(key, value);
	const response = await fetch(url, {
		method: options.body === undefined ? 'GET' : 'POST',
		headers: {
			...(options.body === undefined ? {} : { 'content-type': 'application/json' }),
			...(options.token ? { authorization: `Bearer ${options.token}` } : {})
		},
		body: options.body === undefined ? undefined : JSON.stringify(options.body),
		signal: AbortSignal.timeout(20_000)
	});
	const text = await response.text();
	let body: Json = {};
	try {
		body = JSON.parse(text);
	} catch {
		// Not JSON.
	}
	return { status: response.status, body };
}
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
			imageCid ||= records.body.records[0].value.image?.ref?.$link ?? '';
		}
		expect(texts.sort()).toEqual([
			'Groceries\ncoffee, milk',
			'Reading list',
			'Trip ideas\nLisbon in spring'
		]);
		expect(imageCid).toMatch(/^bafkrei/);

		// ---- nothing of it is public, and another account sees nothing ----
		const first = (listed.body.spaces as Array<{ space: string }>)[0]!.space;
		const publicRecords = await xrpc('com.atproto.repo.listRecords', {
			params: { repo: alice.did, collection: NOTE }
		});
		expect(publicRecords.body.records ?? []).toEqual([]);
		const described = await xrpc('com.atproto.repo.describeRepo', { params: { repo: alice.did } });
		expect(described.body.collections ?? []).not.toContain(NOTE);
		expect(
			(await xrpc('com.atproto.sync.getBlob', { params: { did: alice.did, cid: imageCid } })).status
		).not.toBe(200);
		expect(
			(await xrpc('com.atproto.space.getRepo', { params: { space: first, repo: alice.did } }))
				.status
		).not.toBe(200);
		const other = await session(bob);
		expect(
			(
				await xrpc('com.atproto.space.getRepo', {
					token: other,
					params: { space: first, repo: alice.did }
				})
			).status
		).not.toBe(200);
		expect(
			(
				await xrpc('com.atproto.space.getBlob', {
					token: other,
					params: { space: first, repo: alice.did, cid: imageCid }
				})
			).status
		).not.toBe(200);
		const foreign = await xrpc('com.atproto.space.listSpaces', {
			token: other,
			params: { spaceDid: alice.did }
		});
		expect(foreign.body.spaces ?? []).toEqual([]);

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
		await expect(note(one)).toHaveValue('Reading list');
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

		// Still nothing public after all of it.
		const after = await xrpc('com.atproto.repo.listRecords', {
			params: { repo: alice.did, collection: NOTE }
		});
		expect(after.body.records ?? []).toEqual([]);
		console.log(`Origins the browser was refused: ${[...refused].join(', ') || 'none'}`);
	} finally {
		await Promise.all(contexts.map((context) => context.close().catch(() => {})));
	}
});
