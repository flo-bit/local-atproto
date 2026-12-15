// The test drives one pass at a time, disconnecting between passes for offline assertions.
import { Client } from '@atcute/client';
import { openSpaces, SpacesError } from '@atmo-dev/local-atproto';

export async function deviceCopy({ session, fetch, page = false }, spaceType, uri, schema) {
	const { did } = session;
	const data = await openSpaces({
		did,
		spaceType,
		sharedCollections: [schema.object.shape.$type.expected]
	});
	if (!page || uri) await data.joinSpace(uri, { authorityOnly: page });
	const notes = data.collection(schema);
	const client = new Client({ handler: session });
	const info = async () => {
		const row = await data.getSpace(uri);
		if (!row?.shared || row.shared === 'lost') throw new SpacesError('closed', 'No current copy');
		return row;
	};
	return {
		data,
		notes,
		connect: () => data.connect({ did, client, fetch }),
		async sync(resume = false) {
			await info();
			await data.connect({ did, client, fetch });
			try {
				await data.sync(resume ? { resumePending: uri } : {});
				const row = await data.getSpace(uri);
				if (row?.error) throw new SpacesError(row.error.code, row.error.message);
			} finally {
				await data.disconnect();
			}
		},
		async view() {
			const { shared: status } = await info();
			const entries = (await notes.list({ space: uri })).map(
				({ author, cid, rkey, value, pending }) => ({ author, cid, rkey, value, pending })
			);
			return { status, entries };
		},
		append: async (value) => (await notes.create(uri, value)).rkey,
		forget: () => data.forgetSpace(uri)
	};
}
