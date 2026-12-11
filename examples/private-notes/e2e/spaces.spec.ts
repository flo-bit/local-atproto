import { test, expect, type BrowserContext, type Page } from '@playwright/test';
import { submitSignIn } from './sign-in.js';
const modulePath = '/src/lib/testing.ts';
const did = 'did:plc:alice';
const spaceType = 'com.example.notes.page';
const args = { modulePath, did, spaceType };

/**
 * Replace the app's auth module. `server: 'mock'` gives the signed-in account a client backed
 * by the in-page mock server (`window.testSession.pds`); otherwise every request fails.
 */
async function mockAuth(context: BrowserContext, server: 'offline' | 'mock' = 'offline') {
	await context.route('**/src/lib/atproto.ts*', async (route) =>
		route.fulfill({
			contentType: 'application/javascript',
			body: `
		import { createSpacesSession, writable, Client, MockPds } from '${modulePath}';
		export const SPACE_TYPE = '${spaceType}';
		const pds = new MockPds();
		const signedOut = { did: null, client: null, agent: null, isLoggedIn: false, isInitializing: false, authorizationError: null, permissions: { did: null, requestedScope: null, grantedScope: [] } };
		const makeUser = did => ({ ...signedOut, did, isLoggedIn: true, client: ${
			server === 'mock'
				? 'pds.client(did)'
				: "new Client({ handler: async () => { throw new Error('Offline test PDS'); } })"
		} });
		const user = writable(makeUser('${did}'));
		export const atproto = { user, metadata: { client_id: 'https://test.example/oauth-client-metadata.json' }, init: async () => {}, login: async (did = '${did}') => { user.set(makeUser(did)); }, logout: async () => { user.set(signedOut); } };
		export const session = createSpacesSession({ auth: atproto, spaceType: SPACE_TYPE, syncDelay: 100 });
		window.testSession = { session, atproto, pds };
	`
		})
	);
}
const note = (page: Page) => page.getByRole('textbox', { name: 'Note', exact: true });

test('spaces, records and blob bytes survive a reload without a connection', async ({ page }) => {
	await page.goto('/');
	const image = await page.evaluate(async ({ modulePath, did, spaceType }) => {
		const { openSpaces, ComExampleNote } = await import(modulePath);
		const data = await openSpaces({ did, spaceType });
		const image = await data.blobs.add(
			new Blob(['{"offline":true}'], { type: 'application/json' })
		);
		const notes = data.collection(ComExampleNote.mainSchema);
		await data.batch([
			{ type: 'create-space', key: 'page-1' },
			notes.putOp('page-1', 'self', { title: 'Browser', text: 'Saved locally' }),
			{ type: 'create-space', key: 'page-2' }
		]);
		await data.close();
		return image;
	}, args);
	await page.reload();
	const result = await page.evaluate(
		async ({ modulePath, did, spaceType, image }) => {
			const { openSpaces, ComExampleNote } = await import(modulePath);
			const data = await openSpaces({ did, spaceType });
			const entries = await data.collection(ComExampleNote.mainSchema).list();
			const spaces = (await data.spaces()).map((s: any) => [s.key, s.state, s.pendingCount]);
			const body = await (await data.blobs.get(image, { cachedOnly: true })).text();
			const state = data.getSyncState();
			await data.close();
			return { entries, spaces, body, state };
		},
		{ ...args, image }
	);
	expect(result.entries).toMatchObject([
		{
			key: 'page-1',
			rkey: 'self',
			author: did,
			pending: true,
			valid: true,
			value: { text: 'Saved locally' }
		}
	]);
	expect(result.spaces).toEqual([
		['page-1', 'local', 1],
		['page-2', 'local', 0]
	]);
	expect(result.body).toBe('{"offline":true}');
	expect(result.state).toMatchObject({ status: 'local-only', pendingCount: 3, pendingSpaces: 2 });
});

test('syncs many spaces with real IndexedDB and the reference archive reader', async ({ page }) => {
	await page.goto('/');
	const result = await page.evaluate(async ({ modulePath, did, spaceType }) => {
		const { openSpaces, ComExampleNote, MockPds } = await import(modulePath);
		const pds = new MockPds();
		const uri = (key: string) => `at:space/${did}/${spaceType}/${key}`;
		// Twelve spaces written by "another device".
		for (let i = 0; i < 12; i++) {
			const space = pds.createSpace(did, spaceType, `remote-${i}`);
			await pds.put(space, did, 'com.example.note', 'self', {
				$type: 'com.example.note',
				title: `Remote ${i}`,
				text: `Remote ${i}`
			});
		}
		const options = { did, spaceType, syncDelay: 3_600_000, syncInterval: 3_600_000 };
		const data = await openSpaces(options);
		const notes = data.collection(ComExampleNote.mainSchema);
		await data.batch([
			{ type: 'create-space', key: 'local-1' },
			notes.putOp('local-1', 'self', { title: 'Local', text: 'Local' })
		]);
		// connect() starts a pass of its own shortly after; sync() right away takes its place.
		await data.connect({ did, client: pds.client(did) });
		await data.sync();
		const first = { ...pds.requests };
		const listed = (await notes.list()).length;
		pds.reset();
		await data.sync();
		const idle = [...pds.log];

		// A change elsewhere to a note that is being edited here.
		await notes.put('remote-3', 'self', { title: 'Mine', text: 'Mine' });
		await pds.put(uri('remote-3'), did, 'com.example.note', 'self', {
			$type: 'com.example.note',
			title: 'Theirs',
			text: 'Theirs'
		});
		pds.reset();
		await data.sync();
		const changed = [...pds.log];
		const winner = (await notes.get('remote-3', 'self')).value.text;
		const copies = await data.conflicts.list();

		// A corrupted archive is refused and the local copy kept.
		await pds.put(uri('remote-5'), did, 'com.example.note', 'self', {
			$type: 'com.example.note',
			title: 'x',
			text: 'Newer'
		});
		pds.intercept = async (method: string) => {
			if (method !== 'com.atproto.space.getRepo') return undefined;
			pds.intercept = undefined;
			const good = await pds.fetch(did, {
				url: `/xrpc/com.atproto.space.getRepo?space=${encodeURIComponent(uri('remote-5'))}&repo=${did}`
			});
			pds.intercept = () => new Response(bytes);
			const bytes = new Uint8Array(await good.arrayBuffer());
			bytes[bytes.length - 2] ^= 1;
			return new Response(bytes);
		};
		await data.sync();
		const corrupt = await data.getSpace('remote-5');
		const kept = (await notes.get('remote-5', 'self')).value.text;
		pds.intercept = undefined;
		await data.sync();
		const repaired = (await notes.get('remote-5', 'self')).value.text;
		const server = pds.get(uri('local-1'), did, 'com.example.note', 'self');
		await data.close();
		return { first, listed, idle, changed, winner, copies, corrupt, kept, repaired, server };
	}, args);
	expect(result.first).toEqual({
		'com.atproto.space.listSpaces': 1,
		'com.atproto.space.getSpace': 12,
		'com.atproto.space.getRepo': 12,
		'com.atproto.space.createSpace': 1,
		'com.atproto.space.putRecord': 1
	});
	expect(result.listed).toBe(13);
	expect(result.idle).toEqual(['com.atproto.space.listSpaces']);
	// The edited space is asked again right before the write that the pull then makes
	// unnecessary; its policy is read along with the changed content.
	// The state and the policy are read together right before the write; the pull that follows
	// needs no second reading.
	expect(result.changed[0]).toBe('com.atproto.space.listSpaces');
	expect(result.changed.slice(1).sort()).toEqual([
		'com.atproto.space.getLatestCommit',
		'com.atproto.space.getRepo',
		'com.atproto.space.getSpace'
	]);
	expect(result.winner).toBe('Theirs');
	expect(result.copies).toMatchObject([
		{ key: 'remote-3', kind: 'update', local: { text: 'Mine' }, remote: { text: 'Theirs' } }
	]);
	expect(result.corrupt).toMatchObject({ state: 'error', error: { code: 'invalid-snapshot' } });
	expect(result.kept).toBe('Remote 5');
	expect(result.repaired).toBe('Newer');
	expect(result.server).toMatchObject({ text: 'Local' });
});

test('two tabs see each other’s writes and reject stale saves', async ({ page, context }) => {
	await page.goto('/');
	const other = await context.newPage();
	await other.goto('/');
	for (const tab of [page, other])
		await tab.evaluate(async ({ modulePath, did, spaceType }) => {
			const { openSpaces, ComExampleNote } = await import(modulePath);
			const data = await openSpaces({ did, spaceType });
			const state = {
				data,
				notes: data.collection(ComExampleNote.mainSchema),
				events: [] as unknown[],
				revision: 0
			};
			data.subscribe((event: any) => {
				if (event.type === 'changed') state.events.push(event);
			});
			(window as any).spacesTest = state;
		}, args);
	await page.evaluate(async () => {
		const s = (window as any).spacesTest;
		await s.data.batch([
			{ type: 'create-space', key: 'one' },
			s.notes.putOp('one', 'self', { title: '', text: 'first' })
		]);
	});
	await expect
		.poll(() => other.evaluate(() => (window as any).spacesTest.events))
		.toEqual([
			{
				type: 'changed',
				spaces: [{ uri: `at:space/${did}/${spaceType}/one`, authority: did, key: 'one' }],
				origin: 'tab'
			}
		]);
	await other.evaluate(async () => {
		const s = (window as any).spacesTest;
		s.revision = (await s.notes.get('one', 'self')).revision;
	});
	await page.evaluate(async () => {
		await (window as any).spacesTest.notes.put('one', 'self', { title: '', text: 'second' });
	});
	const failure = await other.evaluate(async () => {
		const s = (window as any).spacesTest;
		try {
			await s.notes.put(
				'one',
				'self',
				{ title: '', text: 'stale' },
				{ expectedRevision: s.revision }
			);
			return null;
		} catch (error: any) {
			return error.code;
		}
	});
	expect(failure).toBe('stale-record');
	for (const tab of [page, other])
		await tab.evaluate(async () => {
			await (window as any).spacesTest.data.close();
		});
});

test('each note is its own member-list space on the server', async ({ page, context }) => {
	await mockAuth(context, 'mock');
	await page.goto('/');
	await page.getByRole('button', { name: 'New note' }).click();
	await note(page).fill('First note');
	await page.getByRole('button', { name: 'New note' }).click();
	await note(page).fill('Second note');
	await expect(page.getByRole('status')).toHaveText('Synced');
	const server = await page.evaluate(() => {
		const { pds } = (window as any).testSession;
		return [...pds.spaces].map(([uri, space]: [string, any]) => ({
			type: uri.split('/')[2],
			policy: space.policy,
			members: space.members.size,
			records: pds.records(uri, 'did:plc:alice').map((r: any) => [r.path, r.value.text])
		}));
	});
	expect(server).toHaveLength(2);
	for (const space of server) {
		expect(space.type).toBe(spaceType);
		expect(space.policy).toEqual({ $type: 'com.atproto.memberspace.policy' });
		expect(space.members).toBe(0);
		expect(space.records).toHaveLength(1);
		expect(space.records[0][0]).toBe('com.example.note/self');
	}
	expect(server.map((s) => s.records[0][1]).sort()).toEqual(['First note', 'Second note']);
	// Deleting a note deletes its space.
	await page.getByRole('button', { name: 'Delete note' }).click();
	await expect(page.getByRole('status')).toHaveText('Synced');
	await expect.poll(() => page.evaluate(() => (window as any).testSession.pds.spaces.size)).toBe(1);
});

test('a new device that loses the network while loading says so, not "Loading"', async ({
	page,
	context
}) => {
	await mockAuth(context, 'mock');
	await page.goto('/');
	await expect(page.getByRole('status')).toHaveText('Synced');
	await page.evaluate(async ({ modulePath, did, spaceType }) => {
		const { get } = await import(modulePath);
		const { pds, session } = (window as any).testSession;
		// Three notes from another device; the network drops right after the listing.
		for (let i = 0; i < 3; i++) {
			const space = pds.createSpace(did, spaceType, `remote-${i}`);
			await pds.put(space, did, 'com.example.note', 'self', {
				$type: 'com.example.note',
				title: `Remote ${i}`,
				text: `Remote ${i}`
			});
		}
		pds.intercept = (method: string) => {
			if (method === 'com.atproto.space.listSpaces') {
				pds.intercept = undefined;
				pds.online = false;
			}
			return undefined;
		};
		await get(session)
			.data.sync()
			.catch(() => {});
	}, args);
	await expect(page.getByRole('status')).toHaveText('Local only');
	await page.evaluate(async ({ modulePath }) => {
		const { get } = await import(modulePath);
		const { pds, session } = (window as any).testSession;
		pds.online = true;
		await get(session).data.sync();
	}, args);
	await expect(page.getByRole('status')).toHaveText('Synced');
	await expect(page.getByRole('button', { name: 'Remote 2', exact: true })).toBeVisible();
});

test('an image is stored locally, uploaded before its note, and shown from the cache', async ({
	page,
	context
}) => {
	await mockAuth(context, 'mock');
	await page.goto('/');
	await page.getByRole('button', { name: 'New note' }).click();
	await note(page).fill('With a picture');
	// A 1×1 PNG.
	const png = Buffer.from(
		'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
		'base64'
	);
	await page.evaluate(() => {
		const original = File.prototype.arrayBuffer;
		File.prototype.arrayBuffer = async function () {
			File.prototype.arrayBuffer = original;
			await new Promise<void>((resolve) => ((window as any).releaseImage = resolve));
			return original.call(this);
		};
	});
	await page
		.getByLabel('Add image')
		.setInputFiles({ name: 'dot.png', mimeType: 'image/png', buffer: png });
	await page.waitForFunction(() => !!(window as any).releaseImage);
	await expect(page.getByRole('button', { name: 'New note' })).toBeDisabled();
	await expect(page.getByRole('button', { name: 'Sign out' })).toBeDisabled();
	await page.evaluate(() => (window as any).releaseImage());
	await expect(page.getByRole('img', { name: 'Attached to this note' })).toBeVisible();
	await expect(page.getByRole('status')).toHaveText('Synced');
	const server = await page.evaluate(() => {
		const { pds } = (window as any).testSession;
		const [uri] = [...pds.spaces.keys()];
		const record = pds.get(uri, 'did:plc:alice', 'com.example.note', 'self');
		return {
			image: record.image,
			stored: pds.blobs.get(record.image.ref.$link)?.bytes.length,
			order: pds.log.filter((m: string) => /uploadBlob|putRecord/.test(m)).slice(-2)
		};
	});
	expect(server.image).toMatchObject({ $type: 'blob', mimeType: 'image/png', size: png.length });
	expect(server.stored).toBe(png.length);
	expect(server.order).toEqual(['com.atproto.repo.uploadBlob', 'com.atproto.space.putRecord']);
	// Another note has no image; coming back shows it again, from the local cache.
	await page.getByRole('button', { name: 'New note' }).click();
	await note(page).fill('Plain');
	await expect(page.getByRole('img', { name: 'Attached to this note' })).toHaveCount(0);
	await page.getByRole('button', { name: 'With a picture', exact: true }).click();
	await expect(page.getByRole('img', { name: 'Attached to this note' })).toBeVisible();
	await expect(page.getByLabel('Replace image')).toBeAttached();
});

test('a note changed on another device wins, and the local version can be taken back', async ({
	page,
	context
}) => {
	await mockAuth(context, 'mock');
	await page.goto('/');
	await page.getByRole('button', { name: 'New note' }).click();
	await note(page).fill('Shared draft');
	await expect(page.getByRole('status')).toHaveText('Synced');
	await page.evaluate(() => ((window as any).testSession.pds.online = false));
	await note(page).fill('Edited here');
	// The attempt to send it fails: the edit stays pending.
	await expect(page.getByRole('status')).toHaveText('Local only');
	await page.evaluate(async () => {
		const { pds } = (window as any).testSession;
		const [uri] = [...pds.spaces.keys()];
		await pds.put(uri, 'did:plc:alice', 'com.example.note', 'self', {
			$type: 'com.example.note',
			title: 'Edited there',
			text: 'Edited there'
		});
		pds.online = true;
	});
	await page.getByRole('button', { name: 'Retry' }).click();
	await expect(page.getByRole('alert')).toContainText('Another device changed this note.');
	await expect(page.getByRole('alert')).toContainText('Edited here');
	await expect(note(page)).toHaveValue('Edited there');
	await page.getByRole('button', { name: 'Use mine' }).click();
	await expect(note(page)).toHaveValue('Edited here');
	await expect(page.getByRole('alert')).toHaveCount(0);
	await expect(page.getByRole('status')).toHaveText('Synced');
	const server = await page.evaluate(() => {
		const { pds } = (window as any).testSession;
		const [uri] = [...pds.spaces.keys()];
		return pds.get(uri, 'did:plc:alice', 'com.example.note', 'self').text;
	});
	expect(server).toBe('Edited here');
});

test('editor retains pending notes on logout and isolates the next user', async ({
	page,
	context
}) => {
	await mockAuth(context);
	await page.goto('/');
	await page.getByRole('button', { name: 'New note' }).click();
	await note(page).fill('Alice secret');
	await expect(page.getByRole('button', { name: 'Alice secret' })).toBeVisible();
	await page.getByRole('button', { name: 'Sign out' }).click();
	await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
	await page.reload();
	await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
	await submitSignIn(page, 'did:plc:bob');
	await expect(page.getByRole('button', { name: 'New note' })).toBeVisible();
	await expect(note(page)).toHaveCount(0);
	await expect(page.getByRole('button', { name: 'Alice secret' })).toHaveCount(0);
	await page.getByRole('button', { name: 'Sign out' }).click();
	await submitSignIn(page, did);
	await expect(note(page)).toHaveValue('Alice secret');
	const pending = await page.evaluate(async (modulePath) => {
		const { get } = await import(modulePath);
		return get((window as any).testSession.session).data.getSyncState().pendingCount;
	}, modulePath);
	// The space to create and its one record.
	expect(pending).toBe(2);
});

test('editor switches between notes and deletes them', async ({ page, context }) => {
	await mockAuth(context);
	await page.goto('/');
	await page.getByRole('button', { name: 'New note' }).click();
	await note(page).fill('First note');
	await page.getByRole('button', { name: 'New note' }).click();
	await note(page).fill('Second note');
	await page.getByRole('button', { name: 'First note', exact: true }).click();
	await expect(note(page)).toHaveValue('First note');
	await expect(page.getByRole('status')).toHaveCount(1);
	await page.getByRole('button', { name: 'Delete note' }).click();
	await expect(page.getByRole('button', { name: 'First note', exact: true })).toHaveCount(0);
	await expect(note(page)).toHaveValue('Second note');
	await page.reload();
	await expect(note(page)).toHaveValue('Second note');
});

test('explicit sign-out closes the editor in other tabs and survives reload', async ({
	page,
	context
}) => {
	await mockAuth(context);
	await page.goto('/');
	await page.getByRole('button', { name: 'New note' }).click();
	await note(page).fill('Shared cache');
	const other = await context.newPage();
	await other.goto('/');
	await expect(note(other)).toHaveValue('Shared cache');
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
	await note(page).fill('Edited without a session or network');
	await expect(page.getByText('Local only', { exact: true })).toBeVisible();
	await expect(
		page.getByRole('button', { name: 'Edited without a session or network' })
	).toBeVisible();
	const text = await page.evaluate(async ({ modulePath, did, spaceType }) => {
		const { openSpaces, ComExampleNote } = await import(modulePath);
		const reopened = await openSpaces({ did, spaceType });
		const rows = await reopened.collection(ComExampleNote.mainSchema).list();
		await reopened.close();
		return rows[0].value.text;
	}, args);
	expect(text).toBe('Edited without a session or network');
});

test('failed editor persistence blocks logout without hiding the unsaved buffer', async ({
	page,
	context
}) => {
	await mockAuth(context);
	await page.goto('/');
	await page.getByRole('button', { name: 'New note' }).click();
	// The note exists before storage starts failing; only the edit after it must fail.
	await expect(note(page)).toBeEnabled();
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
	await note(page).fill('Keep this unsaved text');
	await expect(page.getByRole('alert')).toBeVisible();
	await page.getByRole('button', { name: 'Sign out' }).click();
	await expect(note(page)).toHaveValue('Keep this unsaved text');
	await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toHaveCount(0);
	await page.evaluate(() => {
		(window as any).restorePut();
	});
	await note(page).fill('Saved after quota recovery');
	await page.getByRole('button', { name: 'Sign out' }).click();
	await expect(page.getByRole('button', { name: 'Sign in', exact: true })).toBeVisible();
});

test('client metadata declares exactly the grants for the app’s space type', async ({
	request
}) => {
	const response = await request.get('/oauth-client-metadata.json');
	expect(response.ok()).toBe(true);
	const metadata = await response.json();
	expect(metadata.scope.split(' ')).toEqual([
		'atproto',
		`space:${spaceType}?collection=com.example.note&action=read_self&action=create&action=update&action=delete&manage=create&manage=delete`,
		'blob:image/*'
	]);
	expect(metadata.dpop_bound_access_tokens).toBe(true);
});
