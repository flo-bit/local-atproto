# ATProto Outbox

Create first, choose an account later.

ATProto Outbox is an IndexedDB-backed staging and publication layer for ATProto records. Applications can create records and blobs before authentication, survive reloads and OAuth redirects, and explicitly publish an immutable snapshot to a confirmed DID afterward.

## Packages

- [`atproto-record-outbox`](./packages/core/README.md) — framework-neutral browser API and atcute publisher adapter.
- [`@svelte-atproto/outbox`](./packages/svelte/README.md) — reactive Svelte stores over the core API.
- [`Field Notes`](./examples/field-notes/README.md) — complete SvelteKit test application: anonymous photo-notebook editing, OAuth handoff, publication, updates/deletes, interruption/retry, and a public account notebook reader.

## Principles

- Local save and PDS publication are separate, explicit actions.
- A workspace contains compacted ATProto puts/deletes, not an application-specific document format.
- Staged records stay actor-neutral through local DID, URI, and blob placeholders.
- Publication snapshots are immutable and account-bound; OAuth credentials are never persisted by the outbox.
- Failed publication retains local content and resumes from durable per-operation checkpoints.

## Development

```sh
pnpm install
pnpm check
pnpm test:run
pnpm build
pnpm dev          # Field Notes on http://127.0.0.1:5173
```

The repository is pre-1.0 and currently intended for local development. See [PLAN.md](./PLAN.md) for scope and [DEVLOG.md](./DEVLOG.md) for implementation history.

MIT licensed.
