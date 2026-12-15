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
pnpm test:shared            # two Cirrus hosts, browser grants, Node shared sync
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

`shared.mjs` and `sandbox/shared-browser.mjs` use `shared-device.mjs` to drive the built root API one pass at a time. Two disposable users on **different Cirrus PDSes on one network** complete Chromium consent. The fixture explicitly requests all four collection actions, management for Alice only, and creates a private memberspace publishing policy and grants inside the Space. Both runs use real delegation, credential verification, KEM, MAC-authenticated STAR reads and private writes.

The Node lane uses fake IndexedDB and injects a dropped create reply, unsupported operation listing, a truncated writer archive, a missing policy MAC, a log gap and late responses across erase/rejoin. It checks private repos, empty public listings and both published and hidden grants. On downgrade with hidden members the writer PDS stored a change after explicit resume, but notification returned 403. Both removal and write downgrade returned an explicit `repoRemoved` and withdrew the projection without deleting the writer's repo. Regrant alone did not publish the new head; a later authorized edit restored discovery.

Measured in one disposable Cirrus run with 1,068 owner records (4,308,927-byte STAR) and a smaller member repo. Counts are HTTP responses and body bytes observed by the fixture, including authorization, not headers, TLS, uploads or server-to-server traffic. The single change and simulated log gap were on the smaller writer. The gap fixture removes operations from a genuine page after counting its bytes.

| Owner refresh | Responses | Body bytes | STAR | Operation pages |
| ------------- | --------: | ---------: | ---: | --------------: |
| Fresh         |        10 |  4,313,426 |    2 |               0 |
| Unchanged     |         8 |      3,335 |    0 |               1 |
| One change    |        10 |      4,606 |    0 |               2 |
| Gap recovery  |        11 |      5,405 |    1 |               2 |

The browser lane builds the Vite client, checks the shared transport stays lazy and caps aggregate gzip JS at 150,000 bytes. Two Chromium contexts run real OAuth, DPoP and IndexedDB. They converge after offline creates, edits, deletion and recreation. A fresh offline tab reads a pending edit without an OAuth agent (only static assets supplied by the fixture). `404 SpaceNotFound` hides both tabs' copies. Regrant alone sends nothing, explicit `resumePending` sends once. Erase/rejoin, `400 SpaceDeleted` purge and no public POSTs are checked.

The browser also uses separate personal grants, adding only an authority-wildcard read grant for other people's Spaces. A personal page created without policy publication is shared read-only. The recipient is denied before sharing, reads a verified PNG, sees an owner edit and reopens offline in a fresh tab. Removal hides the tab's copy; a new consent after regrant reads the page and image again. No policy update.

Neither run establishes immediate revocation of existing credentials, normal DNS/TLS or production CORS, cold offline startup, or shared sync on reference.

## Isolation and dependencies

`launch.mjs` starts each suite with a temporary working directory, HOME and cache, an environment allowlist, Miniflare CF lookup disabled and the Node TCP/DNS guard preloaded. Each lane has a five-minute deadline. On timeout, SIGINT or SIGTERM, `lane.mjs` terminates the child (its process group on POSIX), escalating to SIGKILL if needed. The standalone Notes, Draw and Bookmarks fixtures follow the same contract: keep `lane.mjs` and `loopback.mjs` in sync, including numeric-string TCP ports, without importing sibling packages. Terrarium owns the synthetic endpoints. Browser routing refuses unowned requests, with service workers and browser DNS disabled. This is not an OS network jail, real DNS/TLS, production or deployed Worker evidence. Cleanup awaits clients, browser, OAuth stores and sandbox disposal. Cirrus can still print upstream RPC stub disposal warnings.

`sandbox/` isolates Terrarium and OAuth's atcute v6 / lexicons v3 peers from the library-facing atcute v5 / lexicons v2 client. Reference uses `@atproto/pds` 0.6.6 and MSW 3.0.5. The [one-line patch](patches/@saeris__terrarium@0.15.0.patch), from Florian's December 2026 `test-pds-vs-terrarium` interoperability experiment, drops the forwarded `content-length` so Node fetch recomputes it from the proxy body. Without it the reference PLC request failed with `UND_ERR_INVALID_ARG` on Node 24. It changes neither Cirrus nor PDS authorization. Retest stock reference on upgrade.
