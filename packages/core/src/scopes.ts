import { isNsid } from '@atcute/lexicons/syntax';

export type SpaceManageOperation = 'create' | 'update' | 'delete';
export interface SpaceScopeOptions {
	/** The application's space type NSID. */
	spaceType: string;
	/** Record collections the app writes in its spaces. */
	collections: readonly string[];
	/** Blob MIME types (or ranges such as `image/*`) the app uploads. */
	blobs?: readonly string[];
	/**
	 * Space management the app performs. Default `['create', 'delete']`.
	 * Add `'update'` to add and remove members or change a policy.
	 */
	manage?: readonly SpaceManageOperation[];
	/** Leave out the base `atproto` scope. */
	omitAtproto?: boolean;
}
const MANAGE: readonly SpaceManageOperation[] = ['create', 'update', 'delete'];

/**
 * The exact OAuth scopes for owner-only use of one space type: read the account's own repo
 * in its spaces (`read_self`, which also covers listing them), write the listed collections,
 * and create and delete spaces. Printed in the normal form of `@atproto/oauth-scopes` 0.6.0:
 * `authority=self` and `skey=*` are its defaults and are left out.
 *
 * Use the result both in the OAuth client metadata and in the login request.
 */
export function spaceScopes(options: SpaceScopeOptions): string[] {
	const { spaceType } = options;
	if (!isNsid(spaceType)) throw new TypeError('spaceType must be an NSID.');
	const collections = [...new Set(options.collections)].sort();
	if (!collections.length) throw new TypeError('At least one collection is required.');
	for (const collection of collections)
		if (!isNsid(collection)) throw new TypeError(`Not a collection NSID: ${collection}`);
	const requested = new Set<string>(options.manage ?? ['create', 'delete']);
	for (const operation of requested)
		if (!(MANAGE as readonly string[]).includes(operation))
			throw new TypeError(`Unknown manage operation: ${operation}`);
	const params = [
		...collections.map((collection) => `collection=${collection}`),
		...['read_self', 'create', 'update', 'delete'].map((action) => `action=${action}`),
		...MANAGE.filter((operation) => requested.has(operation)).map(
			(operation) => `manage=${operation}`
		)
	];
	const scopes = options.omitAtproto ? [] : ['atproto'];
	scopes.push(`space:${spaceType}?${params.join('&')}`);
	const blobs = [...new Set((options.blobs ?? []).map((type) => type.toLowerCase()))].sort();
	for (const type of blobs)
		if (!/^[a-z0-9!#$&^_.+-]+\/(\*|[a-z0-9!#$&^_.+-]+)$/.test(type) && type !== '*/*')
			throw new TypeError(`Not a MIME type or range: ${type}`);
	// `image/*` already covers `image/png`.
	const accept = blobs.includes('*/*')
		? ['*/*']
		: blobs.filter((type) => type.endsWith('/*') || !blobs.includes(`${type.split('/')[0]}/*`));
	if (accept.length === 1) scopes.push(`blob:${accept[0]}`);
	else if (accept.length) scopes.push(`blob?${accept.map((type) => `accept=${type}`).join('&')}`);
	return scopes;
}
