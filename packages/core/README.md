# local-atproto

Owner-bound, local-first private ATProto records in the browser. Typed local CRUD, content-addressed blobs, and automatic personalspace sync—nothing public and no anonymous/adoption mode.

```ts
import { openPersonalData } from 'local-atproto';
import { ComExampleNote } from './lexicons';

const data = await openPersonalData({ did, spaceType: 'com.example.notes.personal' });
await data.connect({ did, client }); // authenticated atcute client from your OAuth integration

const notes = data.collection(ComExampleNote.mainSchema);
const id = await notes.create({ title: 'Shopping', text: 'Coffee' });
const entry = await notes.get(id);
if (entry?.valid) {
	await notes.put(
		id,
		{ ...entry.value, text: 'Coffee, milk' },
		{ expectedRevision: entry.revision }
	);
}

await data.disconnect(); // stays locally editable, same immutable owner
await data.close(); // terminal; retains the database
```

The core never performs OAuth or stores credentials. Account selection/logout is the app's responsibility; use `@svelte-atproto/local` for the small browser-OAuth lifecycle integration.

- One DID + app `spaceType` per database, fixed `skey: main`.
- Generated atcute schemas, local revision/CAS, and invalid remote-record retention.
- Offline local records/blobs and durable pending puts/deletes.
- Owner-only `com.atproto.personalspace.policy`, full verified repo snapshots, record-level server LWW.
- Fenced cross-tab leases, revision-aware acknowledgements, abort/drain on disconnect/close.
- No public repo writes, compatibility adapters, field merges, or exactly-once promise.

Experimental October 29, 2026 Spaces alpha; packages are pre-1.0 and not yet published. Installation needs the documented application-root `@atproto/lex-data` override while upstream packaging is broken. Real scoped browser OAuth/live reset verification remains outstanding.

See the [complete guide](https://github.com/flo-bit/local-atproto/blob/main/PERSONAL_DATA.md) for API, permissions, limits, privacy, and deployment prerequisites. Retained IndexedDB is unencrypted; normal logout is not secure erasure.
