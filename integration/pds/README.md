# Run against the reference PDS

Runs `@atmo-dev/local-atproto` against the released reference server (`@atproto/pds` 0.6.1, through `@atproto/dev-env` 0.7.29) in one Node process: a PLC directory and a PDS on free local ports, SQLite in a temporary directory, throwaway accounts. Nothing leaves the machine and nothing is left running.

```sh
pnpm build:packages            # in the repository root: the script uses packages/core/dist
cd integration/pds
pnpm install                   # pnpm 12 (pinned here); about 450 packages and two native builds
node run.mjs
```

This folder is deliberately not part of the workspace, so the library does not carry a server's dependency tree. Last run with Node 24.15.

## What it shows

- Every request the library makes is accepted by the real handlers: `listSpaces`, `createSpace`, `deleteSpace`, `getLatestCommit`, `getRepo`, `putRecord`, `deleteRecord`, `getBlob`, `uploadBlob`, and the member-list methods.
- The digests the library computes for its own writes equal the server's, so an idle pass is one `listSpaces` request per 100 spaces.
- Archives from the real server pass the reference reader; blobs come back byte-identical.
- Conflict copies, deletes, re-creating a deleted key, and that nothing is readable through public endpoints or by another account: each refusal by status code and error name, next to the same request answered for the owner and a public record and blob the public endpoints do serve.
- Several writes to one space as one `applyWrites` commit, with a correct locally computed digest.
- Spaces of the type that are public or have another kind of policy are refused and nothing is written to them; a private one with published copies is accepted.
- A space deleted and made again in public under the same key (also while an image uploads), and a policy made public with `updateSpace`, get no further writes: the next write reads the policy first. A space deleted and made again empty with an edit waiting is synced or refused, not stuck.
- Answers to `putRecord` and `deleteRecord` lost on the way back, with edits made meanwhile, end without conflict copies: the CIDs the library computes for what it sends equal the server's.
- Request counts for 1, 50 and 500 spaces.
- **Grants:** with the server's token verification replaced (the way the PDS's own tests do it), requests carry exactly the scopes `spaceScopes()` returns, and the server's permission checks accept everything sync does, refuse member changes without `manage=update`, refuse an ungranted blob type, and refuse writes with a read-only grant.

## What it does not show

A real OAuth flow. No consent screen, no token issuance, no DPoP, and no resolution of the app's space declaration. Most steps use session tokens, which carry no scopes at all. That is what [`integration/snowglobe`](../snowglobe/README.md) runs.
