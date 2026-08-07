# Field Notes

A small but complete SvelteKit test application for ATProto Outbox.

Users create a photo notebook before signing in. The app stores one notebook record, linked note records, and content-addressed images in IndexedDB. On Publish it survives browser OAuth, confirms the target DID, uploads an immutable snapshot, and restores interrupted publications after reload. A retained workspace can be edited and published again with CID preconditions and deletes scoped to that same target DID. A read-only account viewer resolves a handle or DID and renders its public Field Notes records and images directly from its PDS.

## Run

From the repository root:

```sh
pnpm install
pnpm dev
```

Open **<http://127.0.0.1:5173> exactly as printed**. Loopback OAuth is configured automatically. Do not substitute `localhost`: IndexedDB is origin-scoped, while OAuth returns to `127.0.0.1`. Port 5173 is strict so Vite cannot silently choose a callback-incompatible port.

The public notebook reader is at <http://127.0.0.1:5173/view>. It accepts a handle or DID in the form, or a shareable `?actor=` query parameter. Reading does not require authentication.

For a deployed static build, copy `.env.example` to `.env` and set `VITE_PUBLIC_ORIGIN` to the exact deployed origin:

```sh
pnpm --filter field-notes build
```

## What it exercises

- anonymous IndexedDB editing and reload restoration;
- `localDid`, bidirectional `localUri` links, and explicit local blobs;
- `replaceWrites` and reconstruction from ATProto-shaped staged records;
- `@svelte-atproto/outbox` workspace/write stores;
- `@svelte-atproto/oauth/browser` with explicit record and PNG/JPEG/WebP/GIF blob scopes, plus the atcute publisher adapter;
- account confirmation, progress, durable checkpoints, forced failure, and retry;
- a second publication with `swapRecord` updates and deletes;
- direct readback through `com.atproto.repo.getRecord`;
- public handle/DID resolution, paginated repository reads, linked-note assembly, and direct PDS image URLs on `/view`;
- an inspector showing the actual workspace and compacted writes.

The custom lexicons live in [`lexicons/`](./lexicons). Collections are `dev.flo-bit.fieldNotesNotebook` and `dev.flo-bit.fieldNotesNote`. Attachments are limited locally to the lexicons' PNG, JPEG, WebP, and GIF types and 10 MB maximum before entering the outbox.

The “Interrupt next publish” switch intentionally fails after one successful operation. Press Retry to verify that the completed operation is loaded from its IndexedDB checkpoint instead of repeated.

This is an example/test application, not a production service or appview.
