# local-atproto

Create locally. Publish when ready.

local-atproto is an IndexedDB-backed staging and publication layer for ATProto records. Applications can create records and blobs before authentication, survive reloads and OAuth redirects, and explicitly publish an immutable snapshot to a confirmed DID afterward.

## Packages

- [`local-atproto`](./packages/core/README.md) — framework-neutral browser API and atcute publisher adapter.
- [`@svelte-atproto/local`](./packages/svelte/README.md) — reactive Svelte stores over the core API.
- [`Field Notes`](./examples/field-notes/README.md) — complete SvelteKit test application: anonymous photo-notebook editing, OAuth handoff, publication, updates/deletes, interruption/retry, and a public account notebook reader.

## Principles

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

The repository is pre-1.0 and currently intended for local development. See [PUBLICATION_SEMANTICS.md](./PUBLICATION_SEMANTICS.md) for the current contract, fresh-storage and live-test instructions, [PLAN.md](./PLAN.md) for the original scope, and [DEVLOG.md](./DEVLOG.md) for implementation history. Atomic publication is optional; the atcute adapter supports it. No exactly-once delivery guarantee is made.

MIT licensed.
