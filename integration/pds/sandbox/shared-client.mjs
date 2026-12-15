// Browser-only test entry. Playwright controls operations, not the session or its credentials.
import {
	configureOAuth,
	createAuthorizationUrl,
	finalizeAuthorization,
	getSession,
	OAuthUserAgent
} from '@atcute/oauth-browser-client';
import {
	LocalActorResolver,
	PlcDidDocumentResolver,
	WellKnownHandleResolver
} from '@atcute/identity-resolver';
import * as v from '@atcute/lexicons/validations';
import { deviceCopy } from '../shared-device.mjs';
import {
	createSpace,
	putSpaceMember,
	removeSpaceMember,
	deleteSpace
} from '@atmo-dev/contrail-spaces/consumer';
import { spaceType, collection, metadata } from './shared-config.mjs';

configureOAuth({
	metadata: { client_id: metadata.client_id, redirect_uri: metadata.redirect_uris[0] },
	identityResolver: new LocalActorResolver({
		handleResolver: new WellKnownHandleResolver(),
		didDocumentResolver: new PlcDidDocumentResolver()
	})
});
const schema = v.record(
	v.string(),
	v.object({ $type: v.literal(collection), text: v.string(), image: v.optional(v.blob()) })
);
let session, book;
function attach(data) {
	const agent = new OAuthUserAgent(data);
	const origin = new URL(data.info.aud).origin;
	session = {
		did: agent.sub,
		handle(path, init) {
			if (new URL(path, origin).origin !== origin) throw Error('Wrong PDS');
			return agent.handle(path, init);
		}
	};
	return { did: session.did, origin, type: data.token.type.toLowerCase(), scope: data.token.scope };
}
window.notebook = {
	async login(did, scope) {
		location.assign(
			await createAuthorizationUrl({ target: { type: 'account', identifier: did }, scope })
		);
	},
	async finish() {
		const params = new URLSearchParams(location.hash.slice(1));
		history.replaceState(null, '', '/');
		return attach((await finalizeAuthorization(params)).session);
	},
	async restore(did) {
		return attach(await getSession(did, { allowStale: true }));
	},
	async create() {
		return (
			await createSpace(session, {
				spaceType,
				skey: crypto.randomUUID(),
				policy: {
					$type: 'com.atproto.memberspace.policy',
					publishPolicy: true,
					publishMembers: true
				}
			})
		).space;
	},
	async member(uri, did, grant) {
		if (grant) await putSpaceMember(session, uri, did, { read: true, write: true });
		else await removeSpaceMember(session, uri, did);
	},
	async delete(uri) {
		await deleteSpace(session, uri);
	},
	async page(uri, did = session?.did) {
		await book?.data.close();
		book = await deviceCopy(
			{
				session: session ?? {
					did,
					handle() {
						throw Error('offline');
					}
				},
				page: true
			},
			spaceType,
			uri,
			schema
		);
	},
	async savePage(uri, text) {
		if (!uri) uri = (await book.data.createSpace()).uri;
		const image =
			(await book.notes.get(uri, 'self'))?.value.image ??
			(await book.data.blobs.add(
				new Blob(
					[
						Uint8Array.from(
							atob(
								'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='
							),
							(c) => c.charCodeAt(0)
						)
					],
					{ type: 'image/png' }
				)
			));
		await book.notes.put(uri, 'self', { text, image });
		await book.connect();
		await book.data.sync();
		const info = await book.data.getSpace(uri);
		if (info.state !== 'synced' || info.shared) throw Error(JSON.stringify(info));
		return uri;
	},
	async share(uri, did, add) {
		const m = book.data.members(uri);
		if (add) await m.shareReadOnly(did);
		else await m.remove([did]);
		return m.list();
	},
	async readPage(uri, author, cachedOnly = false) {
		const entry = await book.notes.get(uri, 'self', { author });
		if (!entry) return null;
		if (!cachedOnly) await book.connect();
		try {
			const blob = await book.data.blobs.get(entry.value.image, { space: uri, author, cachedOnly });
			return {
				text: entry.value.text,
				image: blob ? btoa(String.fromCharCode(...new Uint8Array(await blob.arrayBuffer()))) : null
			};
		} finally {
			await book.data.disconnect();
		}
	},
	async open(uri) {
		await book?.data.close();
		book = await deviceCopy({ session }, spaceType, uri, schema);
		this.invalidations = 0;
		book.data.subscribe(() => this.invalidations++);
	},
	view: () => book.view(),
	async edit(uri, rkey, text) {
		if (text === null) await book.notes.delete(uri, rkey);
		else await book.notes.put(uri, rkey, { text });
	},
	async offline(did, uri) {
		const copy = await deviceCopy(
			{
				session: {
					did,
					handle() {
						throw Error('offline');
					}
				}
			},
			spaceType,
			uri,
			schema
		);
		try {
			return await copy.view();
		} finally {
			await copy.data.close();
		}
	},
	append: (text) => book.append({ text }),
	forget: () => book.forget(),
	async sync(resumePending = false) {
		try {
			await book.sync(resumePending);
			return 'ok';
		} catch (error) {
			if (!error.code) throw error;
			return error.code;
		}
	}
};
