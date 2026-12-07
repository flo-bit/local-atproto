# Private Notes

A small example for `@atmo-dev/local-atproto`: a list of notes, an autosaving editor with one optional image per note, new, delete, sign-out and one status. **Each note is its own space** (`com.example.notes.page`, member-list policy, no members) holding one `com.example.note` record with the key `self`.

**Signing in for real needs published lexicons.** The `com.example.*` names are placeholders nobody can publish. A server answers `invalid_scope: Unable to retrieve space declarations` before the password screen, also in local development. See "What an app must publish" in the [guide](../../GUIDE.md).

```sh
# From the repository root
pnpm install
pnpm dev
```

Open `http://127.0.0.1:5173`. The layout calls `session.init()`; sign-in and the account's dataset are handled by the packages.

What to look at:

- `src/lib/atproto.ts`: the scopes come from `spaceScopes()`.
- `src/lib/Notes.svelte`: a new note is one `data.batch` (space plus record); deleting a note deletes its space; when another device changed the note being edited, its version is shown and the local one can be taken back or discarded.
- `lexicons/records` and `lexicons/spaces`: the record lexicon and the space declaration an app publishes. `pnpm --filter private-notes lexicons` regenerates the record schema.

Notes stay editable offline after the first sign-in. Sign-out keeps the data and pending changes in the browser; another account gets its own database. Local data is unencrypted, and no offline app shell is installed.

## Deployment

Replace the names with ones under a domain you control, publish the record lexicon and the space declaration, set `VITE_PUBLIC_ORIGIN` to the HTTPS origin, and serve the generated `/oauth-client-metadata.json`. The app requests identity, its own space type and image uploads: nothing in the public repository.

## Tests

```sh
pnpm --filter private-notes exec playwright install chromium firefox webkit
pnpm --filter private-notes test:e2e          # port 4173; E2E_PORT=4391 to move it
```

Chromium, Firefox and WebKit. `e2e/spaces.spec.ts` runs the library with real IndexedDB against the in-page mock server (`@atmo-dev/local-atproto/testing`): many spaces, the reference archive reader, a refused corrupt archive, two tabs, one space per note on the server, a conflict taken back in the UI, sign-out and account isolation, quota failure. `e2e/oauth.spec.ts` runs the real browser OAuth SDK (IndexedDB, DPoP, redirects) against scripted identity and authorization-server responses. No real server or account is contacted, so neither proves a real grant works.
