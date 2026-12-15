import type { Did, Nsid } from '@atcute/lexicons';
import { isDid, isNsid, isRecordKey } from '@atcute/lexicons/syntax';

export const spaceUri = (authority: Did, spaceType: Nsid, key: string) =>
	`at:space/${authority}/${spaceType}/${key}`;
export function parseSpaceUri(
	uri: string
): { authority: Did; spaceType: Nsid; key: string } | undefined {
	if (!uri.startsWith('at:space/')) return undefined;
	const parts = uri.slice('at:space/'.length).split('/');
	if (parts.length !== 3) return undefined;
	const [authority, spaceType, key] = parts as [string, string, string];
	return isDid(authority) && isNsid(spaceType) && isRecordKey(key)
		? { authority, spaceType, key }
		: undefined;
}
