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
import { openSharedSpace } from '@atmo-dev/local-atproto/shared';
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
const schema = v.record(v.string(), v.object({ $type: v.literal(collection), text: v.string() }));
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
				policy: { $type: 'com.atproto.memberspace.policy', publishPolicy: true }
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
	async open(uri) {
		book?.close();
		book = await openSharedSpace({ did: session.did, spaceType, uri, experimental: true, schema });
		this.invalidations = 0;
		book.subscribe(() => this.invalidations++);
	},
	view: () => book.view(),
	append: (text) => book.append({ text }),
	forget: () => book.forget(),
	async sync(resumePending = false) {
		try {
			await book.sync({ session, resumePending });
			return 'ok';
		} catch (error) {
			if (!error.code) throw error;
			return error.code;
		}
	}
};
