# Development log

This file records implementation decisions and progress so work can resume safely after context compaction.

## 2026-08-07 — project start

- Created the `05-atproto-outbox` planning folder and initialized a local Git repository.
- Product name: **ATProto Outbox**.
- Planned packages: framework-neutral `atproto-record-outbox` and `@svelte-atproto/outbox`.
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
- Implemented `atproto-record-outbox` with IndexedDB workspaces, compacted/replaceable writes, explicit SHA-256 blob ingestion, local DID/URI refs, immutable publication attempts, sequential checkpointed publication, retries, errors/conflicts, basic GC, events, and a structural publisher contract.
- Added an atcute `Client` publisher adapter using typed `com.atproto.repo.uploadBlob`, `putRecord`, and `deleteRecord` calls.
- Implemented `@svelte-atproto/outbox` readable stores for workspaces, writes, attempts, lists, and progress.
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
