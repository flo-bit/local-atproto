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

### Immediate next steps

1. Align `PLAN.md` with the trimmed v1.
2. Initialize the pnpm monorepo and package contracts.
3. Build a thin end-to-end core spike with fake IndexedDB and fake publisher.
4. Expand into the complete tested v1 and Field Notes app.
