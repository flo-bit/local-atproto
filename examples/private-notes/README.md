# Private Notes

A text-only example: notes list, autosaving editor, new/delete, sign-out, and one sync status. No attachments, downloads, or diagnostic panels.

**Live sign-in requires published application Lexicons.** The current `com.example.*` IDs are placeholders and cannot authorize against the live Spaces-alpha PDS. It returns `invalid_scope: Unable to retrieve space declarations` before the password screen. This prerequisite applies to local development too.

```sh
# From the repository root
pnpm install
pnpm dev
```

Open `http://127.0.0.1:5173`. OAuth callbacks use the actual dev-server port if it changes. The layout calls `session.init()`; OAuth and account-database lifecycle are handled by the existing packages. Sign-in waits for initialization, and failed callbacks show an error rather than silently returning to this screen.

Notes remain editable offline after the first sign-in. Sign-out retains local data and pending changes; another account gets a separate database. Failed local saves keep the editor visible, and stale edits require an explicit reload.

Local data is unencrypted; logout is not secure erasure. No offline app-shell cache is installed. See [the guide](../../PERSONAL_DATA.md) for storage/sync guarantees and limitations.

## Deployment

Use an account on an October 29, 2026 Spaces-alpha PDS. Replace the illustrative record and space NSIDs with names under a DNS authority you control. Publish both the record Lexicon and a space declaration listing that collection as `com.atproto.lexicon.schema` records, and configure the authority’s `_lexicon` DNS TXT record to point to the publishing DID. An explicit collection in the OAuth grant does not bypass space-declaration resolution.

For deployment, also set `VITE_PUBLIC_ORIGIN` to the deployed HTTPS origin and serve the generated OAuth metadata.

The app requests only identity and private text-record permissions—no blob or public repository grants. Real scoped live OAuth remains unverified.

## Tests

```sh
pnpm --filter private-notes exec playwright install chromium firefox webkit
pnpm --filter private-notes test:e2e
```

Tests cover the minimal editor, account isolation, offline persistence, logout, cross-tab updates, failed saves, and exact OAuth scopes in Chromium/Firefox/WebKit. OAuth round-trip tests use the real browser SDK, IndexedDB, DPoP, and page navigation with scripted identity/authorization-server HTTP responses; they cover login, reload, logout/relogin, cancellation, and failed token exchange. Separate browser API checks retain core blob-cache and reference-decoder coverage without adding demo UI. No real account is contacted.

Regenerate the text-note schema with `pnpm --filter private-notes lexicons`.
