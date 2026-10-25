# Field Notes

A small but complete SvelteKit test application for local-atproto.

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

## Personal-data browser checks

The existing UI remains an **explicit-publication** example. A separate `src/lib/personal.ts` browser entry exposes the personal-data API and an atcute-generated `com.example.note` schema for real-browser persistence/blob and cross-tab CAS tests. Its source lexicon is in `lexicons/personal/`; regenerate with `pnpm --filter field-notes lexicons`. This does not enable private Spaces uploads in the existing UI or change its OAuth scopes. See [the personal-data guide](../../PERSONAL_DATA.md) for actual Spaces integration.

## What it exercises

- anonymous IndexedDB editing and reload restoration;
- `localDid`, bidirectional `localUri` links, and explicit local blobs;
- `replaceWrites` and reconstruction from ATProto-shaped staged records;
- `@svelte-atproto/local` workspace/write stores;
- `@svelte-atproto/oauth/browser` with explicit record and PNG/JPEG/WebP/GIF blob scopes, plus the atcute publisher adapter;
- frozen account/plan confirmation with create/update/delete/blob counts;
- durable progress, conservative uncertain-outcome reconciliation, forced failure, reload and resume;
- explicit supersession instead of letting an old snapshot overwrite newer publication;
- a second publication with `swapRecord` updates and deletes in a separate plan, never in local content;
- create-only collisions, explicit adoption of remote changes, local revision conflicts and lexicon limits;
- direct readback through `com.atproto.repo.getRecord`;
- public handle/DID resolution, paginated repository reads, linked-note assembly, and direct PDS image URLs on `/view`;
- an inspector showing the actual workspace and compacted writes.

The custom lexicons live in [`lexicons/`](./lexicons). Collections are `dev.flo-bit.fieldNotesNotebook` and `dev.flo-bit.fieldNotesNote`. Attachments are limited locally to the lexicons' PNG, JPEG, WebP, and GIF types and 10 MB maximum before entering the outbox.

Publication uses the adapter's atomic capability when possible. The “Interrupt next publish” switch deliberately selects sequential publication and fails after one successful operation. Reload, then Resume to verify that the completed operation is not repeated. A recovery attempt may read the repository before retrying a dispatched operation whose outcome is uncertain.

`pnpm test:run` runs unit tests and Chromium/Firefox/WebKit coverage. Install browsers with `pnpm exec playwright install chromium firefox webkit` from this example directory. Editor tests supply a mocked session and intercept every PDS request; no real account is used. See [publication semantics](../../PUBLICATION_SEMANTICS.md) for the opt-in dedicated-PDS contract test.

This is an example/test application, not a production service or appview.
