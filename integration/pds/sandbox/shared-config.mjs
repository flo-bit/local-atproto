import { formatSpacePermissionScope } from '@atmo-dev/contrail-spaces/consumer';

export const spaceType = 'com.example.page',
	collection = 'com.example.note';
export const origin = 'https://shared.internal';
export const scope = (owner) =>
	'atproto ' +
	formatSpacePermissionScope({
		type: spaceType,
		collections: [collection],
		actions: [], // All four record actions, in the provider's canonical form.
		manage: owner ? ['create', 'update', 'delete'] : []
	});
export const pageScope = (owner) =>
	`atproto space:${spaceType}?collection=${collection}&action=read_self&action=create&action=update&action=delete&manage=create${owner ? '&manage=update' : ''}&manage=delete blob:image/* space:${spaceType}?authority=*&collection=${collection}&action=read`;
export const metadata = {
	client_id: origin + '/metadata.json',
	client_name: 'Local shared pages',
	client_uri: origin,
	redirect_uris: [origin + '/'],
	scope: scope(true) + ' ' + pageScope(true).slice(8) + ' ' + pageScope(false).split(' ')[1],
	grant_types: ['authorization_code', 'refresh_token'],
	response_types: ['code'],
	token_endpoint_auth_method: 'none',
	application_type: 'web',
	dpop_bound_access_tokens: true
};
