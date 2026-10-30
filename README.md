# local-atproto

> **Redesign planned:** [PLAN.md](./PLAN.md) defines the authenticated-first, private-records-only replacement. It intentionally drops prototype API/storage compatibility. The implementation and API descriptions below still describe the current, broader prototype until that plan is implemented.

Local-first ATProto data, before and after sign-in.

Two separate browser APIs share the same goal of keeping local work safe:

- **Personal data:** atcute-schema-typed local CRUD with automatic private Spaces sync across devices, using last-server-write-wins and complete-repo refreshes. Start with [PERSONAL_DATA.md](./PERSONAL_DATA.md).
- **Explicit publication:** stage portable records/blobs before authentication, then publish an immutable snapshot to a confirmed DID. The existing outbox contract is unchanged.

## Packages

- [`local-atproto`](./packages/core/README.md) — framework-neutral personal-data/outbox APIs, atcute Spaces and publisher adapters.
- [`@svelte-atproto/local`](./packages/svelte/README.md) — reactive Svelte stores over the core API.
- [`Field Notes`](./examples/field-notes/README.md) — complete SvelteKit test application: anonymous photo-notebook editing, OAuth handoff, publication, updates/deletes, interruption/retry, and a public account notebook reader.

## Explicit publication principles

- Local save and PDS publication are separate, explicit actions.
- A workspace contains portable ATProto puts; DID-specific deletes and CID guards belong to immutable publication plans.
- Staged records stay actor-neutral through local DID, URI, and blob placeholders.
- Publication snapshots are immutable and account-bound; OAuth credentials are never persisted by the outbox.
- Failed publication retains local content. Durable dispatch intents, checkpoints, repository reads, and fenced leases support conservative recovery; uncertain outcomes are never blindly replayed.

## Development

```sh
pnpm install
pnpm check
pnpm test:run
pnpm build
pnpm dev          # Field Notes on http://127.0.0.1:5173
```

The repository is pre-1.0 and currently intended for local development. The personal-data Spaces adapter targets the October 29, 2026 alpha, creating owner-only personalspaces while accepting safe PDS-migrated memberspaces. The earlier flow passed a live session-authenticated smoke test; the updated policy flow and browser OAuth with Spaces scopes still need live verification. See [PUBLICATION_SEMANTICS.md](./PUBLICATION_SEMANTICS.md) for the current contract, fresh-storage and live-test instructions, [PLAN.md](./PLAN.md) for the private-only redesign, and [DEVLOG.md](./DEVLOG.md) for implementation history. Atomic publication is optional; the atcute adapter supports it. No exactly-once delivery guarantee is made.

MIT licensed.
