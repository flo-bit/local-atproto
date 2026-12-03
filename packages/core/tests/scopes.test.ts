import { describe, expect, it } from 'vitest';
import { BlobPermission, ScopePermissions, SpacePermission } from '@atproto/oauth-scopes';
import { spaceScopes } from '../src/index.js';

const options = {
	spaceType: 'works.atmo.notes.page',
	collections: ['works.atmo.notes.document'],
	blobs: ['image/*']
};
describe('spaceScopes', () => {
	it('prints the exact grants for a space type', () => {
		expect(spaceScopes(options)).toEqual([
			'atproto',
			'space:works.atmo.notes.page?collection=works.atmo.notes.document&action=read_self&action=create&action=update&action=delete&manage=create&manage=delete',
			'blob:image/*'
		]);
	});
	it('is already in the normal form of @atproto/oauth-scopes 0.6.0', () => {
		for (const input of [
			options,
			{
				...options,
				collections: ['com.b.two', 'com.a.one', 'com.a.one'],
				manage: ['delete', 'update', 'create'] as const
			},
			{ ...options, manage: [] }
		]) {
			const [, space] = spaceScopes(input);
			expect(SpacePermission.fromString(space!)?.toString()).toBe(space);
		}
		for (const blobs of [
			['image/*'],
			['image/png', 'application/json'],
			['*/*', 'image/png'],
			['image/*', 'image/png', 'video/mp4']
		]) {
			const blob = spaceScopes({ ...options, blobs }).at(-1)!;
			expect(BlobPermission.fromString(blob)?.toString()).toBe(blob);
		}
	});
	it('grants what owner-only sync does, and nothing wider', () => {
		const did = 'did:plc:alice';
		// At token issuance the server resolves `self` to the account.
		const granted = spaceScopes(options).map(
			(scope) => SpacePermission.fromString(scope)?.withResolvedAuthority(did).toString() ?? scope
		);
		const permissions = new ScopePermissions(granted.join(' '));
		const space = { spaceType: 'works.atmo.notes.page', authority: did, skey: 'any-page' } as const;
		const document = 'works.atmo.notes.document';
		// listSpaces filtered by authority and type
		expect(permissions.allowsSpace({ ...space, skey: '*' }, { action: 'read_self' })).toBe(true);
		for (const action of ['create', 'update', 'delete'] as const)
			expect(permissions.allowsSpace(space, { action, collection: document })).toBe(true);
		expect(permissions.allowsSpace(space, { manage: 'create' })).toBe(true);
		expect(permissions.allowsSpace(space, { manage: 'delete' })).toBe(true);
		expect(permissions.allowsBlob({ mime: 'image/png' })).toBe(true);

		expect(permissions.allowsSpace(space, { manage: 'update' })).toBe(false);
		expect(permissions.allowsSpace(space, { action: 'read' })).toBe(false);
		expect(
			permissions.allowsSpace(space, { action: 'create', collection: 'com.other.thing' })
		).toBe(false);
		expect(
			permissions.allowsSpace({ ...space, authority: 'did:plc:bob' }, { action: 'read_self' })
		).toBe(false);
		expect(
			permissions.allowsSpace({ ...space, spaceType: 'com.other.space' }, { action: 'read_self' })
		).toBe(false);
		expect(permissions.allowsBlob({ mime: 'application/pdf' })).toBe(false);
		expect(permissions.allowsRepo({ action: 'create', collection: document })).toBe(false);
	});
	it('drops a MIME type its range already covers', () => {
		expect(spaceScopes({ ...options, blobs: ['image/*', 'image/png'] }).at(-1)).toBe(
			'blob:image/*'
		);
	});
	it('adds member management only when asked', () => {
		const [, space] = spaceScopes({ ...options, manage: ['create', 'update', 'delete'] });
		expect(space).toContain('manage=create&manage=update&manage=delete');
	});
	it('refuses malformed input', () => {
		expect(() => spaceScopes({ ...options, spaceType: 'nope' })).toThrow(TypeError);
		expect(() => spaceScopes({ ...options, collections: [] })).toThrow(TypeError);
		expect(() => spaceScopes({ ...options, collections: ['*'] })).toThrow(TypeError);
		expect(() => spaceScopes({ ...options, blobs: ['image'] })).toThrow(TypeError);
	});
});
