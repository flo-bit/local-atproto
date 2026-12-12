# Spaces on disposable PDSes

This standalone test workspace runs the built `@atmo-dev/local-atproto` against Terrarium 0.15.0. Use Node 24 (tested with 24.15.0), the pinned pnpm versions and a working native `better-sqlite3` build. No Docker, account credentials or other checkout is required.

```sh
# Repository root, pnpm 10.30.1
pnpm install --frozen-lockfile
pnpm build:packages
cd integration/pds
# Standalone project, pnpm 12.18.0
pnpm install --frozen-lockfile
pnpm test                   # 21 Spaces cases, default Cirrus
pnpm test:reference         # 21 cases, shared reference PDS

# Browser prerequisites: provision Playwright 1.64.1's Chromium headless shell
# once, separately from running the tests (downloads if not already cached).
pnpm --dir sandbox exec playwright-core install chromium --only-shell
pnpm test:grants            # 4 browser consent cases, Cirrus
pnpm test:grants:reference  # 4 browser consent cases, reference
pnpm test:shared            # two Cirrus hosts, browser grants, Node shared sessions
pnpm test:shared:browser    # Vite build, real Chromium OAuth and IndexedDB on two hosts
pnpm test:all               # all six commands in sequence
```

Run serially: Cirrus starts one workerd PDS per account. The separate browser runs keep Chromium out of the 500-space process. On macOS and Linux the launcher uses the normal Playwright cache; set `PLAYWRIGHT_BROWSERS_PATH` to an absolute cache path for a custom installation.

## What the tests establish

- The real library syncs member-list spaces across independent fake IndexedDB devices. It verifies STAR downloads, digests, byte-identical blobs, conflict copies, deletes, recreation, push and batched writes. Tests inject policy races during writes and uploads, and lost responses with concurrent edits. Public or unsupported policies never receive private writes.
- Public marker records and blobs and authenticated owner reads are positive controls. Private blobs at the public endpoint return `BlobNotFound`; deleted spaces and refused delegation return `SpaceNotFound` (404 Cirrus, 400 reference). Anonymous private reads return 401 `AuthMissing`. **Only reference** can put Bob on Alice's server and check his `getRepo` and `getBlob` both return 400 `RepoNotFound`. Bob's `listSpaces` uses his own account on either engine.
- On both engines a nonmember fails to obtain a credential from the authority, gains read membership, fetches the exact private blob with a signed credential and is denied a fresh credential after removal. On Cirrus these are two different PDSes. No bearer crosses origins. This does not test revocation of an already-issued credential.
- At 1, 50 and 500 spaces the suite checks exact request maps, cursor continuity, every URI and recovered text, then one change. At 500 Cirrus needs five lists; reference returns a cursor on its fifth full page and requires a sixth empty page. Idle fetches nothing else; download reads 500 policies and archives, the delta one each.
- The four grants use a sandbox-published Space declaration, local handle and PLC resolution, fresh Chromium consent, callback, token exchange and DPoP. They check the issued DID, audience and scopes, owner sync, member changes with and without `manage=update`, read-only pending work and PDF-only refusal of PNG. Expected 403 errors are `InsufficientScope` (Cirrus) and `ScopeMissingError` (reference). These are public-client tests, not the example app's own login; see [Snowglobe](../snowglobe/README.md) for that.

## Experimental shared lane

`shared.mjs` imports the built core package. Two synthetic users on **different Cirrus PDSes on one network** each complete local Chromium consent. The OAuth client and shared sessions run in Node with fake IndexedDB; this is not browser-to-PDS CORS evidence. `@atmo-dev/contrail-spaces/consumer` 0.5.0 formats the exact named grants and manages the test Space. Alice requests read/create and management, Bob read/create without management. The SDK's per-record MAC and CID checks, viewer delegation, authority exchange and private writes are real. No shared server or live accounts.

Assertions cover denial before grant, verified reads both ways, a dropped create reply (injected after a successful write), offline appends/reopen without requests, convergence, each PDS's own private keys and no entries in public listings. After removal Bob's PDS still issues delegation, but Alice's authority rejects fresh authorization with `404 SpaceNotFound`. Both handles hide cached data; no queued create is sent. Explicit local erasure and regrant start fresh. Cirrus may not re-list Bob as a writer until his next create; both authors then converge again without the stale draft. An actual Space deletion yields `400 SpaceDeleted` and automatic scoped purge. Real successful authorization and list responses are also paused across purge/rejoin. The obsolete pass must report `closed` (even when Groups wraps the guard), preserve the new view and send nothing. The lane also fills Alice's page with 96 escape-heavy records via private `applyWrites` alongside her three existing records, then appends a multibyte 100th record via the shared handle. It checks a single list response exceeds 9 MB and all 100 records have verified CIDs with no pending work.

`sandbox/shared-browser.mjs` builds `shared-client.mjs` in memory with Vite, using the built package's `/shared` export, lexicons 3, Contrail's consumer and `@atcute/oauth-browser-client` 6. The test rejects owner sync markers or 60,000+ gzip JS bytes (all chunks; this is a small test client, not the full notebook UI). Two Chromium contexts complete password, consent and DPoP exchange in the browser, checking the exact audience, DID and scopes. Only Alice has management, including delete. Both author entries. Bob reopens the notebook with Chromium offline in a loaded shell with no requests. The two profiles converge on four verified entries, two per author, while public listings remain empty. A second Bob tab observes a pending entry and invalidation on denial. Regrant alone must not send; explicit `resumePending` sends once. A second denial exercises erase/rejoin, then Alice deletes the Space. The test checks exact authority errors, fresh storage, no stale sends and no public POSTs.

Neither run establishes immediate revocation of existing credentials, normal DNS/TLS or production CORS, cold offline startup, or shared sync on reference.

## Isolation and dependencies

`launch.mjs` starts each suite with a temporary working directory, HOME and cache, an environment allowlist, Miniflare CF lookup disabled and the Node TCP/DNS guard preloaded. Each lane has a five-minute deadline. On timeout, SIGINT or SIGTERM, `lane.mjs` terminates the child (its process group on POSIX), escalating to SIGKILL if needed. The standalone Notes, Draw and Bookmarks fixtures follow the same contract: keep `lane.mjs` and `loopback.mjs` in sync, including numeric-string TCP ports, without importing sibling packages. Terrarium owns the synthetic endpoints. Browser routing refuses unowned requests, with service workers and browser DNS disabled. This is not an OS network jail, real DNS/TLS, production or deployed Worker evidence. Cleanup awaits clients, browser, OAuth stores and sandbox disposal. Cirrus can still print upstream RPC stub disposal warnings.

`sandbox/` isolates Terrarium and OAuth's atcute v6 / lexicons v3 peers from the library-facing atcute v5 / lexicons v2 client. Reference uses `@atproto/pds` 0.6.6 and MSW 3.0.5. The [one-line patch](patches/@saeris__terrarium@0.15.0.patch), from Florian's December 2026 `test-pds-vs-terrarium` interoperability experiment, drops the forwarded `content-length` so Node fetch recomputes it from the proxy body. Without it the reference PLC request failed with `UND_ERR_INVALID_ARG` on Node 24. It changes neither Cirrus nor PDS authorization. Retest stock reference on upgrade.
