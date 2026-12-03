# Private Notes against a real PDS, with real sign-in

Runs the example app against a real PDS on this machine: one disposable [Snowglobe](https://www.npmjs.com/package/@openmeet/snowglobe) network (the released PDS and a private PLC directory, in Docker), the example's dev server, and Chrome driven by Playwright through the PDS's own sign-in and consent pages.

```sh
pnpm build:packages            # in the repository root
cd integration/snowglobe
pnpm install                   # pnpm 12 (pinned here)
node run.mjs                   # about a minute once the images are there
node run.mjs --screenshots <dir>
```

Needs Docker Desktop and Google Chrome (macOS). Not part of the workspace.

## What it leaves alone

- **Port 443 is not used.** The network's HTTPS port is a free high port, and Chrome is told to reach the network's names there (`--host-resolver-rules`). `tailscale serve` and other Snowglobe networks keep running. Helper ports are free ones too.
- The network has a random name, its own certificate authority and its own state under `.runs/`. No trust store, DNS setting or hosts file changes: Chrome is given the pin of this run's certificate, after checking that the run's own authority signed it.
- At the end, `snowglobe down -v` removes this run's containers, volumes and network (only ever the generated definition), and the script stops the dev server it started, by its PID. Other containers are never touched.
- Accounts are the network's fixtures with generated passwords. Nothing outside this machine is contacted: the browser is refused every origin but the app, the PDS and the PLC directory.

## The pieces

- PDS image: `ghcr.io/bluesky-social/pds@sha256:56a2…2f93` (November 30, 2026): `@atproto/pds` 0.6.0 with `@atproto/space` 0.1.0. Snowglobe 0.6 runs it unchanged; its own `spaces-alpha` alias is an older protocol and is not used.
- Snowglobe 0.6.0 with the patch other apps here use (`patches/`), for the movable HTTPS port.
- The example's record lexicon and space declaration are published to the network's own lexicon authority, a fixture account on that PDS. Nothing is published anywhere else.
- The app runs unmodified, with `VITE_PLC_URL` pointing sign-in at the network's PLC directory.

## What the test does (`tests/notes.spec.ts`)

1. Signs in as a fixture account through the PDS's password and consent pages. The consent page names the space by the title of its declaration ("Note"), with "Read own data", "Write" and "Manage". The scope of the issued token (`atproto.getPermissions()` in the page) is compared with the `spaceScopes()` strings, with the default authority spelled out.
2. Creates three notes, edits one and attaches an image; waits for "Synced".
3. Asks the PDS directly: three spaces of the type, each with a member-list policy, not public, no members, one record; the image as a blob.
4. Checks that none of it is public, every time by status code and error name, and next to a request that must succeed, so that a wrong port or parameter fails the test instead of passing it:
   - the owner gets the repo as a STAR archive and the image byte-identical through `com.atproto.space.*`;
   - without credentials `getRepo` is `401 AuthMissing`; a second account gets `400 RepoNotFound` for the repo and the image, and an empty `listSpaces`;
   - the public endpoints (`com.atproto.repo.listRecords`, `describeRepo`, `com.atproto.sync.getBlob`) serve a public record and blob the test writes for this purpose, and nothing of the notes (`400 BlobNotFound` for the image).
5. Forces a token refresh at the authorization server (`getPermissions({ refresh: true })` skips the stored token: a refresh-token grant with DPoP), checks that the access token changed, edits a note and finds the edit on the server.
6. Signs out (notes disappear), signs in again (they are back), reloads.
7. Opens a second browser context as a second device: all notes and the image arrive.
8. Edits the same note on both, the second device offline: back online, the server's version is shown, the local one is offered, "Use mine" writes it back, and the first device receives it.
9. Deletes a note: its space is gone on the server and on the other device.
10. Signs out with `logout({ erase: true })`: the dataset's IndexedDB database is gone (`indexedDB.databases()`); signing in again downloads the notes into a new one.
11. Plays other software with the account's grant (a password session): creates a public space of the type with a record, deletes a note's space and creates it again in public under the same key, and makes another note's policy public in place with `updateSpace`. After a reload (a new session) the app shows "2 not synced", not "Loading", and does not list the public note; edits to both affected notes stay on the device ("3 not synced", also after "Retry"), and the server still holds only what the other software wrote.

Screenshots of the consent page and the app are written to `test-results/screenshots` (or `--screenshots`).

## What it does not show

A production PDS and its edge (rate limits, CORS at a CDN), an authorization server separate from the PDS, a refresh triggered by an access token's actual expiry (the run is shorter than a token's life and forces one instead), handle sign-in (it signs in by DID; the browser's handle lookups go to a public resolver and are refused here), Firefox or Safari against a real PDS, and lexicon resolution through real DNS.

Last run: December 3, 2026, twice, on HTTPS ports 57931 and 58145, about 40 s each once the images were there.
