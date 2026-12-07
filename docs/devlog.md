# Development log

Implementation decisions and progress, newest last. Documents it mentions (`PLAN.md`, `PUBLICATION_SEMANTICS.md`, `docs/history/`) were removed; they are in the git history at commit `ffdfb36`.

## 2026-08-07 — project start

- Created the `05-local-atproto` planning folder and initialized a local Git repository.
- Product name: **local-atproto**.
- Planned packages: framework-neutral `local-atproto` and `@svelte-atproto/local`.
- Core model: mutable actor-neutral workspace of compacted ATProto puts/deletes; publishing creates an immutable snapshot bound to an explicitly confirmed target DID.
- Publishing is always explicit, even when authenticated. Staging and publishing are separate operations.
- Local values use typed sentinel objects for eventual DID, same-repo AT URI, and local blob references. Final records are materialized into copies; workspace values stay portable.
- Blobs are explicitly ingested, content-addressed by SHA-256, and stored in IndexedDB. App-specific compression happens first.
- Initial v1 is intentionally trimmed: no merged remote reads, strong local refs, `applyWrites`, CRDT/P2P implementation, automatic recursive Blob ingestion, service worker, or Blento integration.
- V1 does include useful tests, durable publication snapshots/checkpoints, sequential puts/deletes, a structural publisher adapter, Svelte stores, concise vanilla/Svelte docs, and the Field Notes test application.
- Field Notes will be a small browser-auth SvelteKit photo notebook with notebook/note records, weak local URI links in both directions, a DID placeholder, local images, OAuth handoff, publication progress, retries, updates, and deletes.
- Use atcute for ATProto types/client/OAuth/TIDs wherever it reduces custom protocol code. The core must remain auth-client agnostic so it can also publish through SvelteKit server endpoints.

### Progress: core vertical slice

- Aligned `PLAN.md` with the trimmed v1 and initialized the pnpm monorepo.
- Implemented `local-atproto` with IndexedDB workspaces, compacted/replaceable writes, explicit SHA-256 blob ingestion, local DID/URI refs, immutable publication attempts, sequential checkpointed publication, retries, errors/conflicts, basic GC, events, and a structural publisher contract.
- Added an atcute `Client` publisher adapter using typed `com.atproto.repo.uploadBlob`, `putRecord`, and `deleteRecord` calls.
- Implemented `@svelte-atproto/local` readable stores for workspaces, writes, attempts, lists, and progress.
- Added 23 passing useful tests across core and Svelte, including reload persistence, namespace isolation, blob dedupe, normalization, immutable snapshots, wrong-account rejection, materialization, interrupted publication/retry, conflicts, validation, atcute mapping, and reactive stores.
- Kept the agreed scope cuts: local strong refs, automatic nested Blob ingestion, cross-tab publication leases, and `applyWrites` remain deferred.

## 2026-08-07 — complete v1 and Field Notes

- Built `examples/field-notes`, a static SvelteKit browser-OAuth app using `@svelte-atproto/oauth/browser`, the outbox's atcute publisher, and Svelte outbox stores.
- Field Notes stores linked notebook/note records and local images, reconstructs its editor from staged writes after reload, confirms the target account, reports publication progress, can intentionally fail after one operation, retries from checkpoints, reads records back from the PDS, and plans CID-guarded updates/deletes for later publications.
- Added custom `dev.flo-bit.fieldNotesNotebook` and `dev.flo-bit.fieldNotesNote` lexicons plus planner tests.
- Added concise complete core/vanilla, Svelte, repository, and Field Notes documentation.
- Added Changesets configuration, package metadata/licenses, CI, static production build, and package dry-run checks. Both proposed package names were available on npm when checked; nothing was published.
- Hardened runtime validation (including CIDs), persistent-storage SSR behavior, Svelte store refresh behavior, and content-addressed asset retention.
- Manually smoke-tested the built Field Notes app in headless Chrome through the DevTools protocol. It initialized IndexedDB, created/restored a notebook, rendered the editor and inspector, and reported “Saved in this browser” without page exceptions.
- Added a Playwright browser test using real Chrome and IndexedDB. It edits a notebook, adds a local image, verifies staged records through the inspector, reloads, restores text/image state, and reaches the pre-OAuth login handoff without page exceptions.
- Full checks/builds pass with zero Svelte diagnostics. The automated suite covers core, Svelte stores, Field Notes planning, browser persistence/UI, and cross-instance BroadcastChannel behavior.

### Final cleanup and verification

- Added strict runtime validation for local placeholders, local asset metadata, swap CIDs (including create-only `swapRecord: null`), final publisher URIs/CIDs, and plain validator failures.
- Switched hot storage paths to IndexedDB compound indexes and ordered Field Notes child puts before its root record to make partial publication less misleading.
- Fixed the deployed OAuth-origin environment configuration, removed external font requests, and made local autosave recover after a failed save.
- Final verification passed: formatting, TypeScript/Svelte checks (0 errors, 0 warnings), 21 core tests, 4 Svelte tests, 5 Field Notes planner tests, 1 real-browser Playwright test, all package/example builds, and dry-run package contents for both npm packages.
- Package names were checked as available, but no package was published and no remote was pushed.

## 2026-08-07 — live-PDS diagnosis and review hardening

- Reproduced publication against a dedicated Eurosky test account without storing its credentials. Direct PDS writes, a complete core outbox run with a real PNG blob, and the actual Field Notes browser OAuth flow all published successfully; all diagnostic records were deleted afterward.
- Verified the durable browser path live: interrupted after the first remote put, reloaded the app, restored the failed attempt, retried from its checkpoint without repeating the completed put, and completed publication.
- Canonicalized `localhost` to `127.0.0.1` before local data is created, made Vite port 5173 strict, and documented the exact loopback URL. This prevents OAuth from returning to a different IndexedDB origin or silently selected port.
- Scoped Field Notes baselines to the confirmed target DID and added a second target check in the planner, preventing one repo's CIDs/deletes from entering another repo's write plan.
- Restored prepared, publishing, failed, and conflicted attempts for the matching workspace/account after reload.
- Preserved abort classification in the atcute adapter, isolated subscriber/progress callback exceptions, atomically rejected abandonment of successful attempts, and removed the edit debounce that could lose teardown-time edits.
- Added regressions for cross-account planning, resumable-attempt selection, aborts, subscriber failures, successful-attempt abandonment, immediate reload persistence, and loopback-origin canonicalization.
- Final verification passed: formatting, checks with 0 Svelte diagnostics, 24 core tests, 4 Svelte tests, 8 Field Notes planner tests, 3 Chrome/Playwright tests, all builds, and both package dry-runs.
- A subsequent live JPEG upload exposed missing OAuth blob permissions. Added explicit PNG/JPEG/WebP/GIF blob scopes, aligned file selection and the 10 MB limit with the lexicon, and added metadata coverage. Re-ran the complete browser OAuth flow with a real JPEG: blob upload and both record puts succeeded, then all diagnostic records were deleted.
- Added `/view`, a no-login public account reader. It resolves a handle or DID, paginates both custom collections from the actor's PDS, preserves each notebook's linked-note order, renders direct PDS blob images, exposes shareable `?actor=` URLs, and reports missing linked records. Unit and mocked-browser coverage exercise record assembly and rendering.
- Live-tested the reader by creating a temporary linked notebook, note, and JPEG on the dedicated Eurosky account, loading them by handle in Chrome, and deleting both diagnostic records afterward. The test collections were confirmed empty.

## Review follow-up — publication consistency

- Separated portable workspace puts from account-bound publication plans; local saving no longer depends on authentication or target baselines. Default plans are create-only; deletes/CID guards are explicitly planned per DID.
- Enforced terminal states and one unresolved attempt per workspace/target. Added explicit supersession, stale-local-revision checks, and refusal to execute older legacy snapshots after newer plans exist.
- Split publication execution into `execution.ts`. Persist dispatch intents before record requests, reconcile uncertain outcomes through direct repository reads, and refuse blind replay. Added reconcile-only and durable progress APIs.
- Added renewable fenced IndexedDB repository leases shared by instances/tabs, complete asset/final-record preflight, exact result-identity validation, and optional atomic publication. The atcute adapter checks record preconditions under a repository commit guard.
- Made completion and workspace publication bookkeeping one transaction. Added forward v1-to-v2 migration, conservative recovery of legacy dispatches, blocked/versionchange handling, structured local quota errors, and safe error-detail cloning.
- Browser matrix testing exposed WebKit Blob/File IndexedDB serialization failures. Store asset bytes and reconstruct public Blobs, while reading legacy Blob rows.
- Updated Field Notes with frozen account/plan previews, create/update/delete counts, scoped partial-effect baselines, collision/remote-adoption decisions, lexicon limits, persistence requests, and recovery/supersession UI.
- Fixed Svelte removal/stale-query handling and durable late-subscriber progress. Replaced direct router history mutation with SvelteKit navigation state.
- Added failure-boundary, lease, migration, CAS, atomic/fallback and store regressions; Chromium/Firefox/WebKit tests include two tabs, lost responses, and the complete mocked editor publication/update/delete/reload flow.
- Added a dedicated-account-only opt-in real-PDS contract test and a pre-1.0 breaking-change changeset. No live account or credentials were used for this implementation; the dedicated live-PDS run remains a release gate.
- Final diff review added durable create-only retry guards (including reconcile-only/crash boundaries), dirty-save retention that blocks OAuth after failed persistence, and stale-confirmation regression coverage.
- Final verification passed: 83 unit tests, 27 Chromium/Firefox/WebKit browser tests, checks with 0 Svelte errors/warnings, production builds, formatting, whitespace checks, and local pnpm tarball inspection for both packages. The real-PDS test remained explicitly skipped.
- Current guarantees and storage notes are in `PUBLICATION_SEMANTICS.md`; the old plan/review are explicitly historical.

## Unpublished-project simplification and live PDS

- Confirmed that these packages have never been published. Removed v1-to-v2 migration code/fixtures, legacy Blob-row readers, legacy-history execution checks, reconciliation-time upload fallback, and the unnecessary breaking-change changeset.
- Initialize the complete schema directly at version 1; byte-backed assets, leases, checkpoints, terminal-state enforcement and explicit supersession remain. Replaced migration coverage with fresh-schema/reopen coverage. Old development data must be cleared explicitly, never automatically.
- Ran the dedicated-account live contract on Eurosky. Verified PNG upload and byte-for-byte download, atomic publication, guarded update, stale-plan conflict, direct readback, and generated-record deletion/absence. Corrected a test assertion that expected `null` instead of the adapter's documented `undefined` for missing records.
- Authentication credentials/JWTs were kept out of project files; access tokens were supplied only through the child test process environment. The PDS rejected temporary session revocation with HTTP 400 `InvalidRequest`; no tokens were persisted. Unreferenced image blobs remain subject to PDS garbage collection.
- Final verification after simplification passed: 83 unit tests, 27 Chromium/Firefox/WebKit browser tests, the separately enabled live-PDS contract, type/Svelte checks (0 errors/warnings), production builds, formatting and whitespace checks.
- No packages were published.

## local-atproto naming

- Renamed the project folder to `05-local-atproto`, preserving its numeric prefix and Git history/uncommitted work.
- Renamed the core package to `local-atproto`, Svelte bindings to `@svelte-atproto/local`, and private workspace to `local-atproto-workspace`.
- Updated imports, package metadata/repository links, workspace dependency links/lockfile, documentation and Field Notes branding.
- Renamed the default IndexedDB database and BroadcastChannel prefix to `local-atproto`. Existing prototype storage is untouched and is not migrated.
- Publication APIs (`createOutbox`, `AtprotoOutbox`, etc.) remain unchanged; no compatibility aliases were added.
- Verification passed from the renamed folder: 83 unit tests, 27 Chromium/Firefox/WebKit tests, type/Svelte checks, production builds, formatting, frozen-lockfile installation and packed-package smoke tests for the core, `/atcute` adapter and Svelte bindings. No packages were published and no live-account test was rerun for this naming-only change.

## Personal Spaces data — separate from explicit publication

- Agreed on ordinary per-record last-server-write-wins rather than CRDTs or immutable revision histories. Offline edits/retries can replace newer remote content; this is an explicit tradeoff, not conflict prevention.
- Added `openPersonalData`, atcute-generated-schema collection CRUD, local CAS tokens, atomic record/pending-state saves, and reactive core/Svelte queries. The outbox API and existing storage remain unchanged.
- Added account/space-scoped data and blob caches, atomic opt-in anonymous adoption, and a durable local dataset selection so a cold offline reload can edit cached account data without OAuth credentials. Explicit disconnect returns to anonymous data; transient auth/network failures should not be wired as sign-out.
- Added a `/spaces` atcute compatibility adapter targeting the inspected permissioned-data branch: deterministic owner-only simplespaces, no public fallback, mutable record writes/deletes, latest-commit checks and verified full STAR repo downloads. Incomplete or mismatched snapshots are rejected before local application. Own-account OAuth is supported, not shared-space credential/MAC flows.
- Complete authoritative snapshots detect remote deletions without permanent tombstones or a sync envelope. Pending local edits overlay incoming snapshots; generation-aware acknowledgements and renewable IDB leases protect local races. Leases cannot fence already-dispatched remote writes.
- Added typed local blob placeholders, normal blob staging uploads, authenticated private download/cache/prefetch, CID/size verification and conservative byte retention. Full repo sync does not include blob bytes. Applications must load/validate document-body blobs before editing, and keep attachment refs in record manifests rather than opaque JSON.
- Read Atmo's storage handoff; retained UUID key support, unknown-record protection, explicit old-database migration responsibility and page-level integration guidance. `17-atmo-works` was not changed or migrated.
- Added generated-schema fixtures, mocked-PDS/STAR tests, offline two-device/race/failure coverage and real-browser local persistence/cross-tab checks. See `PERSONAL_DATA.md` for API, scopes, resource limits, guarantees and the Atmo integration seam. No packages published; live experimental Spaces PDS/OAuth verification remains outstanding.
- Verification passed: 129 unit tests, 33 Chromium/Firefox/WebKit browser tests, type/Svelte checks (0 errors/warnings), production builds, formatting, whitespace checks, frozen-lockfile installation and SSR-safe imports of core/Spaces/Svelte exports. The opt-in existing live-PDS test remained skipped at this stage; no live account had been used.

### Live Spaces alpha smoke test

- Used the user-provided dedicated test account on `https://spaces-alpha.host.bsky.network` with temporary session authentication. Credentials/tokens were not written to project files or printed; the temporary session was revoked afterward.
- Added opt-in `tests/spaces.integration.test.ts`, gated by explicit dedicated-account acknowledgement and PDS/DID/access-token environment variables. It confirms the random test space is absent before creating anything, and only cleans up that generated space.
- Live test passed: private JSON document and PNG staging/readback, public-path non-disclosure, full STAR/set-hash verification, anonymous adoption, cold offline cache restoration without credentials, ordered offline edits across two independent local databases, last-server-write-wins convergence, deletion propagation and empty snapshot handling.
- Generated test space was deleted and confirmed absent. No existing spaces or records were modified. Browser OAuth with Spaces grants remains unverified; this run tested the session-authenticated transport path.

## October 29, 2026 Spaces alpha compatibility

- Compared the adapter with `98-temp/atproto/alpha-migrations/prompt-10-29-26.md` and the merged Lexicons/handlers at `5d88b414a98de1ada22c94c78fa0667a7028163c`, targeting alpha `0.0.0-spaces-alpha-20261029171913`. The October 22 commit/data and STAR formats were already implemented for owner OAuth reads.
- Moved lifecycle calls to `com.atproto.space` and member-list safety checks to `com.atproto.memberspace`. New spaces use the owner-only `com.atproto.personalspace.policy`. Existing PDS-migrated memberspaces remain usable only with false/defaulted public flags and an empty member list; existing policies are never updated automatically.
- Added regressions for private/defaulted memberspace policies, public read/write and malformed flags, managed/unknown policies, shared/paginated member lists, wrong-space responses, and concurrent creation policy rechecks. Updated the opt-in live test's lifecycle calls and documented the owner `read_self` grant.
- No dependency versions or lockfile changes: Spaces uses atcute's generic transport, not an `@atproto/*` SDK. No local persisted policy/schema migration is needed. Server policy enforcement/migration remains the PDS's responsibility. No member-management, credential/MAC, notification, or account-migration features were added.
- Verification passed: `pnpm check` (0 Svelte errors/warnings), `pnpm test:run` (143 unit tests and 33 Chromium/Firefox/WebKit browser tests), and `pnpm build`. The two opt-in live PDS tests remained skipped; the October 29 policy flow and browser OAuth have not been live-verified. No live spaces or accounts were modified.

## Use the atcute STAR codec

- Added the exact core dependency `@atcute/star@0.1.0` and regenerated the pnpm lockfile. Replaced the handwritten framing parser in `space-star.ts` with `fromUint8Array`, keeping buffered, bounded full-snapshot downloads.
- Kept the repo-specific validation: profile/commit/identity checks, canonical metadata and record encodings, sorted unique paths, metadata/key/record limits, CID calculation, and final LtHash verification before returning any snapshot. A small check on the codec's frame offsets preserves rejection of non-minimal varints, which version 0.1.0 accepts.
- Added codec-writer interoperability coverage with multi-byte key/value lengths, valid archives with padded metadata/key/value length prefixes, oversized metadata/keys, and malformed/truncated framing. Independent STAR/LtHash fixtures remain in place.
- Verification passed: `pnpm check`, `pnpm test:run` (149 unit tests and 33 Chromium/Firefox/WebKit browser tests), `pnpm build`, and frozen-lockfile installation. The two opt-in live PDS tests remained skipped. No storage migration or public API change is required.

## Use reference Spaces repo helpers (supersedes the codec-only approach)

- Replaced the direct `@atcute/star` dependency and custom repo LtHash/ordering implementation with published `@atproto/space@0.0.0-spaces-alpha-20261029171913`. Added the matching exact `@atproto/lex-cbor` dependency for metadata size and canonical record checks. Auth, XRPC and application schemas remain atcute-based; no filesystem/source dependency on `98-temp/atproto` was introduced.
- `decodeSpaceRepo` is now internally async, using `readRepoStar` without MACs for owner-OAuth downloads. It drains the record iterator to EOF before returning any snapshot and disposes readers on success/failure. Expected identity/revision/digest shape, the 64 MiB download cap, 64 KiB metadata cap, canonical record CID check, and atcute-compatible JSON blob/byte representations are preserved. The reference parser enforces canonical metadata, minimal varints, valid/ordered/unique record paths and 1 MiB records.
- Added a root override for `@atproto/lex-data` at the matching alpha: the default dependency resolution selected registry version `0.0.0`, whose manifest contains an unusable `@atproto/syntax: workspace:*` dependency. Confirmed the resolved reference-package graph uses the intended alpha snapshots. Documented that independent consumers also need the root override; library overrides are not inherited.
- Moved the existing `@noble/hashes@^2.4.0` dependency to devDependencies for independent fixture/test hashing. The reference runtime resolves its declared `@noble/hashes@1.8.0`; these versions are deliberately not forced together.
- Retained independent STAR/LtHash fixtures and added a raw-byte fixture proving noncanonical records are refused even with a matching digest. Added a browser smoke test that actually verifies an empty repo and rejects a corrupt digest through the packaged Spaces adapter without Node polyfills.
- Verification passed: `pnpm check`, `pnpm test:run` (150 unit tests and 36 Chromium/Firefox/WebKit tests), `pnpm build`, frozen-lockfile installation, and a standalone production browser bundle of `dist/spaces.mjs`. The two opt-in live PDS tests remained skipped. No public API or storage migration is needed.

## Authenticated-first, private-only reset

- Implemented the new `PLAN.md` direction without compatibility aliases or migrations. Removed the public outbox/publication engine, adapters, DID/URI placeholders, Svelte publication stores, anonymous scopes/adoption, account rebinding, and memberspace compatibility. Historical publication docs now live only under `docs/history/`.
- Each database is permanently bound to one DID and app space type, with fixed `main` key. Deterministic database identity and persisted owner metadata are checked; different accounts have independent caches. Storage is just metadata, records and raw-CID-keyed blobs; no selected-account preferences inside a data database or duplicated upload aliases.
- Retained generated-schema typing, local CAS, invalid remote-content protection, atomic dirty writes/deletes, revision-guarded acknowledgements, complete verified snapshots, record-level server LWW, fenced renewable leases, and cancellation/draining. Blob downloads are policy-checked, aborted/drained across connection changes, and never cached after a stale response. Pending counts include deletes and cross-tab mutations.
- The only runtime core exports are `openPersonalData` and `PersonalDataError`, plus the necessary public types. Connection construction is internal. Packed declarations hide storage/transport constructors and private mutation helpers.
- Added `createPersonalDataSession` and collection/record/sync stores. OAuth stays in the published `@svelte-atproto/oauth@0.4.1` implementation from `04`; atcute versions are aligned and the core accepts the structural public client methods. The integration owns one non-secret remembered-account marker and initialization owner, preserves offline access on restoration failure, and propagates explicit logout/account changes across tabs with stale-generation guards.
- Explicit logout hides/closes data while retaining pending records/blobs. A signed-out marker prevents stale sessions reopening the cache on reload. Remote revocation failure remains locally signed out and is observable. Component teardown is not logout. No auth-library source or token storage was modified.
- Replaced/renamed Field Notes with a minimal Private Notes editor: immediate local saving, attachments/downloads, safe CAS/reload behavior, sync feedback, reconnect/retry, and sign-out. Removed public routes, inspectors, demo diagnostics, obsolete schemas/tests and public scopes. Browser interception supplies test auth without application debug routes. Failed editor persistence blocks sign-out and preserves the visible buffer.
- Rewrote current docs/metadata and replaced pending prototype changesets with one private-only reset changeset. CI builds the libraries once, then reuses them for checks/tests/example build.
- Verification: 75 unit tests and 24 Chromium/Firefox/WebKit tests, type/Svelte checks with no warnings, production builds, formatting/whitespace checks, frozen-lockfile installation, standalone browser bundling, and packed core/Svelte consumer smoke tests. The clean consumer also typechecks without `skipLibCheck` using ES2024/DOM library types required by the OAuth SDK.
- No live account/space was contacted, no packages were published, and the opt-in session-token test remains skipped. Real scoped browser OAuth and this reset's live personalspace policy flow remain explicitly unverified. Retained IndexedDB is unencrypted; offline app-shell loading and secure erasure are not provided.

## Minimal text-only Notes example

- Removed attachment/upload/download UI and its record fields, file handling, MIME lists, and unused blob OAuth grants from the example. The core blob API and independent browser cache coverage remain unchanged.
- Reduced the editor to a notes list, textarea, new/delete, sign-out, one compact status, and one contextual reconnect/retry action. Removed the action footer, redundant sync-error banner, empty-state instructions, and extra sign-in copy. Simplified neutral styling without button/card chrome around every action.
- Retained serialized autosaves, local CAS, failed-save buffer retention, flush-before-navigation/sign-out, and explicit conflict reload. Updated the example schema, docs, exact-scope checks, and browser CRUD/UI coverage.
- Verification: type/Svelte checks with no warnings, 75 unit tests, 27 Chromium/Firefox/WebKit tests, production builds, formatting, and whitespace checks. No core/auth-library behavior or live account was changed.

## Notes sign-in redirects

- Reproduced a real-SDK OAuth failure on a non-default dev-server port: the SDK's default callback returned to 5173, losing access to the initiating origin's pending login. The example now passes its actual browser port to the existing OAuth configuration.
- Show safe OAuth callback errors on the sign-in screen and disable sign-in until OAuth initialization finishes. Previously failed callbacks could look like an unexplained reload.
- Added real browser-SDK redirect/callback tests, including restored sessions, logout/relogin, resolved `authority=self` grants, cancellation, and failed token exchange. Identity/AS/PDS HTTP is scripted; OAuth, IndexedDB, Web Locks, DPoP, and page navigation are real. No live account was contacted.
- Verification: 75 unit tests, 39 Chromium/Firefox/WebKit browser tests, Svelte checks with no warnings, and the production example build passed. Real scoped live OAuth remained unverified at this point; the reported user's exact failure had not yet been confirmed.

## Live sign-in failure identified

- With the user-provided dedicated test account's public identity, reproduced the real redirect against `spaces-alpha.host.bsky.network`: `invalid_scope`, `Unable to retrieve space declarations`. This occurs before the password screen. No password was submitted, no session was established, and account XRPC requests were blocked during the browser checks; no records, spaces, or schemas were written.
- The example's `com.example.*` identities are undeployed placeholders. The alpha OAuth consent flow resolves a named space declaration even when the grant already names a collection. Working live authorization requires a published space declaration and record Lexicon under a DNS-controlled namespace; replacing the IDs without publishing the declarations is not sufficient.
- Show a specific, static `invalid_scope` explanation instead of telling the user to retry. Read only the public callback error code before OAuth removes the fragment; no credential/storage inspection, protocol bypass, or scope widening. Added a regression matching the live callback and corrected the example's setup instructions.
- Verification: the live redirect now shows the specific diagnostic, 42 Chromium/Firefox/WebKit browser tests passed, and Svelte checks had no errors or warnings. Successful live authorization and private-data sync remain blocked on choosing/publishing the real application namespace and configuring its DNS delegation. No publication or DNS changes were performed.

## 2026-12-03: many member-list spaces per account, on the released packages

- Committed the uncommitted personal-data reset as it was, then replaced it. Decided with Florian for the notes app: one space per document, member-list policy from the start (a policy type change later can discard state), private only for now.
- Moved from the October 29 alpha to `@atproto/space` 0.1.0 with `@atproto/lex-cbor`, `lex-data` and `lex-json` 0.1.11; the `@atproto/lex-data` override is gone. 0.1.0's `dist` is identical to the November 24 alpha's; only versions and dependency ranges differ.
- New core: `openSpaces()`; storage with `spaces`, `records` (keyed by space, author, collection, rkey), `blobs`, `conflicts`; `batch`; conflict copies; per-space errors and backoff; `spaceScopes()`; member-list pass-through; `not-implemented` seams for other writers and foreign spaces. The personal-space API and its storage were removed, not kept: nothing depended on them and the packages were never published. The old plan moved to `docs/history/personal-data-plan.md`, `PERSONAL_DATA.md` became `GUIDE.md`.
- Sync: `listSpaces` (100 per page) gives each space's commit digest; a space is fetched only when its digest differs from the stored one. After its own writes the dataset computes the digest the server must have (`RepoCommit` over the record CIDs), so an idle pass is `floor(n/100)+1` requests and own writes are not downloaded again. Push passes after a write touch only that space (`getLatestCommit`, then the writes).
- Blob references are ordinary lexicon blob refs with the raw SHA-256 CID from `blobs.add()`; the local placeholder type is gone. The record follows the MIME type the server detected.
- Found: Vite 8.2.1 pre-bundling (rolldown 1.2) drops a `return` in `@atcute/cbor` 2.3.8's string encoder, so short strings are written twice in the browser. Node was unaffected, which is why only the browser suites showed it. The core now uses the reference CBOR codec and no longer depends on `@atcute/cbor`.
- Found: a sync lease left by a reloaded tab blocked the next tab for up to 30 s. A pass now also takes a Web Lock, and holding it allows taking over the lease.
- `@svelte-atproto/local`: `createSpacesSession`, `collectionStore`, `recordStore`, `spacesStore`, `conflictsStore`, `syncStore`; `@svelte-atproto/oauth` 0.6. Private Notes: one space per note, conflict copies in the UI.
- `local-atproto/testing` exports the in-memory server the tests use. `integration/pds` (outside the workspace, pnpm 12) runs the library against the released reference PDS (`@atproto/pds` 0.6.1 through `@atproto/dev-env`) in-process, including the server's permission checks with the scopes from `spaceScopes()`.
- Verification: 40 core and 19 Svelte unit tests; 48 browser tests (16 in each of Chromium, Firefox, WebKit); 18 steps against the reference PDS; type and Svelte checks, formatting, production build; packed tarballs installed and typechecked in a clean consumer.
- Not done: no real OAuth flow against any server (consent, issued tokens, space-declaration resolution), no Snowglobe run, no production PDS, nothing published. Steps are in the guide.

## 2026-12-03: review fixes

Review of `ff0c2f8..ec6f283` (findings in `~/0-agents/handoffs/2026-12-03-atmo-notes/review-local-atproto-findings.md`). All sixteen findings above "nit" were confirmed against the code and fixed, each with a test; reverting the fix makes the test fail for the three blockers and for 4 and 7 (checked one by one).

- **Deleted space, unseen edits (1, 5, 12).** A snapshot is not applied to a space that is being deleted, and an acknowledged write records the digest the server now has, also for such a space. A cancelled space delete fetches the repo first and commits "delete dropped", the conflict copy and the content in one transaction.
- **Policy (2).** `policyCheckedAt` on the space row. A space this browser did not create (listed, or met on `SpaceAlreadyExists`) gets one `getSpace`; only a member-list policy with `publicRead` and `publicWrite` false is used. Checked again before a write when older than a day. `allowedApps`, `publishPolicy` and `publishMembers` are accepted and documented.
- **Overwrite window (3).** Uploads before the check; `getLatestCommit` right before a write or a space deletion, also in a full pass; several pending records of a space as one `applyWrites` with create/update actions, redone once when the server answers `RecordAlreadyExists` / `RecordNotFound`.
- **Record deleted during its first upload (4).** The acknowledgement leaves a pending delete with the new CID.
- **Events and stores (6).** `changed.spaces` and the conflict event carry `{ uri, authority, key }`; stores match on URI; `recordStore` takes an author; sorts include authority and author.
- **Smaller ones.** `storage-closed` is emitted before closing (7); the blob upload limit is per record, not per pass (8); `loading` state, `spaceCount`, `loadingSpaces` (9); negative clock differences and waits over a day (10); `put` and `createSpace` return the committed row (11); member methods are async (13); every write of a pass renews the lease (14); `eraseSpaces()` and `logout({ erase })` (15); `batch` takes record operations only from `putOp` / `deleteOp` (16). Nits 17 to 23: revision kept on an equal pull, `InvalidMimeType` retried with a fresh upload, upload answers validated, MIME ranges deduplicated in scopes, cursor cycles, query-mode OAuth callback, doc corrections, a way out of `remote-missing` in the example.
- The `@atcute/cbor` bug is rolldown 1.2.3 only, for every ASCII string of 1 to 1023 characters, in dev and production builds (the review's finding; my earlier description was too narrow). Moved to Vite 8.4.1 and tsdown 0.23 (rolldown 1.3.4); the reference codec stays.
- Request counts changed: a new device costs `getSpace` per space (1006 for 500), a full pass with an edit waiting costs three requests.
- Browser suite: the "storage fails" test stubbed IndexedDB before the note it edits existed; it now waits for the editor. Two workers by default. The sign-in tests timed out while the machine's load average was above 100 from other work; they pass at normal load.

## 2026-12-03: real sign-in against a local PDS

- `integration/snowglobe`: Private Notes, unmodified, against `ghcr.io/bluesky-social/pds@sha256:56a2…2f93` (`@atproto/pds` 0.6.0, `@atproto/space` 0.1.0) on a disposable Snowglobe 0.6 network, driven through the PDS's sign-in and consent pages in Chrome. Snowglobe 0.6 runs the release image as it is.
- It takes a free HTTPS port and tells Chrome where the network's names are, so port 443, `tailscale serve` and other networks are not involved. Tailscale was not touched by this work.
- Passed: sign-in with the `spaceScopes()` grants (consent shows "Note spaces you own: Read own data, Write, Manage"), three notes as member-list spaces, an image, non-disclosure through public endpoints and to a second account, sign-out and back, a second device, a conflict copy taken back, a deleted note.
- First attempt failed on the test's own assumption (a "Retry" button after coming back online: the dataset had already retried by itself). No library change came out of the run.
- The example gained one optional image per note so the blob path is exercised by a real app.

## 2026-12-03: re-review fixes

Re-review of `ec6f283..339b89b` (`~/0-agents/handoffs/2026-12-03-atmo-notes/rereview-local-atproto-findings.md`). Each fix has a test that fails on `339b89b`.

- **Policy read again (S1, S2).** A download of a changed space reads the policy in parallel. Before a write the reading must come from this connection and be at most an hour old on `performance.now()`; the wall-clock age must also be between 0 and an hour, so a clock set back no longer skips it. The first write into a space that is empty on the server reads it too, because an empty space shows no sign of having been deleted and made again. A refusal clears `policyCheckedAt`, so other tabs stop as well. A cancelled space delete whose policy is now public comes back refused and empty. Remaining window: a policy made public in place is noticed at the next write after the hour or in the next connection.
- **Refused spaces (S3)** are counted in `errorSpaces`, not `loadingSpaces`, so "Loading 1 of 2" ends.
- **Lost answers (S4).** Before each request the record notes the CID of what it carries (`sent`), computed with the server's codec. A pull that finds exactly that is the acknowledgement, and the newer local edit stays pending on top. A record never synced and deleted after such a send leaves a tombstone until the pull says whether it arrived. Against the reference PDS the computed CIDs equal the server's.
- **Nits.** `conflict` error code for a batch that meets changes twice (N1); frozen operations from `putOp` / `deleteOp` (N2); `eraseSpaces` times out with `busy` (N3).
- **Request counts changed:** one space changed elsewhere 2 → 3 (policy in parallel), the first edit per space and connection 2 → 3. Idle passes, first upload and a new device's first pass are unchanged.
- **Firefox flake.** The re-review traced it to Playwright's Firefox driver dropping the press half of a click. The e2e tests submit the sign-in form with Enter. Firefox `oauth.spec.ts` with 4 workers: 349 of 350 runs passed at load averages up to 227; the one failure was a different driver error (`browserContext.newPage` crashed before the test began).
- **Snowglobe.** Every non-disclosure check now asserts status and error name next to a positive control; the granted token scope is compared with `spaceScopes()`; a public space, a note's space made again in public, and a policy made public with `updateSpace` are refused against the real PDS, with "3 not synced" shown. Docker Desktop was not running; it was started for the two runs (ports 53872, 59171) and stopped again afterwards. Tailscale was not touched.
- Verification: 74 core and 20 Svelte unit tests, 51 browser tests, 23/23 against the reference PDS in-process, Snowglobe twice.

## 2026-12-03: third review

Third review of `339b89b..054e4f9` (`~/0-agents/handoffs/2026-12-03-atmo-notes/rereview2-local-atproto-findings.md`). Each fix has a test that fails on `054e4f9`.

- **F1, the policy with every write.** Right before every write batch the space's state and its policy are read together (`getLatestCommit` and `getSpace` in parallel). That includes a space this pass created when images were uploaded first, and the resend after a `BlobMissing` re-upload; that resend also redoes the attempt if the space moved meanwhile. Both upload windows and the in-place window are closed. The hour, the monotonic clock and the per-connection memory of the previous round are gone. An edit costs 3 requests in 2 round trips (before: 2, or 3 sequentially). What remains is the one round trip between the reading and the write, which only a conditional write on the server could close.
- **F2.** A missing repo for a space that had records is told apart by a policy reading. A space that is gone gives `space-missing`. One made again empty and private syncs, and pending edits become copies of records deleted there. A public one is refused. Before, it was `space-missing` forever.
- **F3.** Errored spaces are full-pass jobs (with their backoff), so one that is in sync again clears its error.
- **F4.** `spaceResult` needs the sync lease. An `unsafe-space` from any request clears `policyCheckedAt`.
- **N1.** The parallel reads are settled together, so a policy reading cannot outlive the space's step. **N2.** `sent` is cleared after a definite refusal, but not after no answer, a 5xx or an unreadable answer; it is also cleared when a pull shows the server still at the base. **N3.** The example says "Local only" before "Loading" when a first load cannot go on.
- **Snowglobe.** New steps: a forced token refresh at the authorization server (`getPermissions({ refresh: true })`, a refresh-token grant with DPoP; the access token changes and sync goes on) and `logout({ erase: true })` (the IndexedDB database is gone; signing in again downloads the notes). Docker Desktop was started for two runs (ports 57931, 58145) and stopped afterwards. Tailscale was not touched.
- Verification: 83 core and 20 Svelte unit tests, 54 browser tests, 25/25 against the reference PDS in-process, Snowglobe twice.

## 2026-12-03: focused review polish

Focused review of `054e4f9..8503675` (`rereview3-local-atproto-findings.md`): no blockers. Fixed its four small items, each with a test that fails on `8503675`: deleting a space reads its state and policy first, so a space that is not private (any more) is left untouched, also when empty (R1); a recheck after any upload attempt into a space the pass created, and before every further request of a push over 200 records (R2); no requests for spaces whose waiting records are all held back by the upload limit (R3); `sent` cleared at once after a `BlobMissing` refusal (R4). A space delete now costs `getLatestCommit` and `getSpace` in parallel, then `deleteSpace`. Verification: 88 core, 20 Svelte, 54 browser tests, 25/25 against the reference PDS. Snowglobe was not rerun for this (not requested).

## 2026-12-07: release preparation

- The core package is now `@atmo-dev/local-atproto` (subpath `@atmo-dev/local-atproto/testing`). The IndexedDB and localStorage key prefixes (`local-atproto:…`) are unchanged.
- Docs: a short README; the Svelte API moved into the guide; tests, verification, release and history into `docs/development.md`. `docs/history/` was deleted.
- The pending changesets were folded into the initial 0.1.0 changelogs. CI and a release workflow with npm trusted publishing were added; the release job is skipped while the repository is private.
