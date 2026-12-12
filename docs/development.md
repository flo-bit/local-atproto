# Development

```sh
pnpm install
pnpm check
pnpm test:run     # unit tests, then the browser suites (port 4173, or E2E_PORT)
pnpm build
pnpm dev          # Private Notes at http://127.0.0.1:5173
```

Browser engines: `pnpm --filter private-notes exec playwright install chromium firefox webkit`. The runs against a real server are separate projects, not part of the workspace: [`integration/pds`](../integration/pds/README.md) (Terrarium: Cirrus and reference PDS) and [`integration/snowglobe`](../integration/snowglobe/README.md) (PDS in Docker, real sign-in).

CI (`.github/workflows/test.yml`) runs install, build, check and the unit tests of both packages. The browser suites and the two integration runs are run locally.

## What the tests cover

- `packages/core/tests` (Node, fake IndexedDB): local transactions and revisions, batches, account isolation, sync round trips between two devices, request counts for 1, 50 and 500 spaces, every row of the conflict table, failures per dataset and per space, backoff, the safety stop, corrupted archives, blobs, the member pass-through, and the scope strings against `@atproto/oauth-scopes`. Also the policy check against the real listing and when it is read again (a space deleted and made again in public, also while its images upload; a policy made public in place, in a full and a push pass; an empty space; a refusal from another request; another tab), a space deleted and made again empty with an edit waiting, refused spaces not counted as loading, errors that resolved themselves, results of a pass that lost its lease, and the races between a local change and a running pass: a space deleted during a download or an upload, a record deleted during its first upload, answers lost on the way back with edits made meanwhile, sends refused or lost before reaching the server, a policy reading that outlasts a failed download, a change arriving during a blob upload or after the listing, a batch redone twice, the upload limit, clock jumps, and a long pass without its heartbeat.
- `packages/svelte/tests`: the stores and the session lifecycle (first sign-in, offline reopening, expiry, sign-out across tabs, account switches).
- `examples/private-notes/e2e` (Chromium, Firefox, WebKit): real IndexedDB, BroadcastChannel and Web Locks; the reference archive reader in each engine; the editor creating one member-list space per note; a conflict taken back in the UI; and a round trip of the real browser OAuth SDK against scripted HTTP.
- `integration/pds`: the same library against disposable Cirrus and reference PDSes, including cross-PDS delegation, same-host isolation on reference and real browser consent on both. See its [README](../integration/pds/README.md).
- `integration/snowglobe`: the example app against a real PDS in Docker with real sign-in and consent. See its [README](../integration/snowglobe/README.md).

### Experimental shared coverage

`packages/core/tests/shared.test.ts` mocks the Groups SDK boundary and exercises the real adapter and fake IndexedDB, including v1 upgrade, collisions by author/authority, transient failures, quarantined drafts, disconnect, concurrent tabs, late replies after purge and fresh rejoin. `examples/private-notes/e2e/shared.spec.ts` uses real browser IndexedDB and BroadcastChannel in the three engines, with transport forced offline. It checks SDK loading and tab invalidation, not account access. See [the shared PDS lanes](../integration/pds/README.md#experimental-shared-lane) for real two-host consent and protocol evidence. `pnpm test:shared:browser` there also bundles the public `/shared` entry, checks all JS chunks against a size ceiling and exercises DPoP, IndexedDB, cross-tab denial, explicit recovery, erase and deletion in Chromium.

The lazy shared transport includes the released Groups 0.6.0 reader and Space repo. Groups depends on `@atcute/space` 0.1.0, whose lexicons 3 peer otherwise resolves to the owner API's 2.1.1 (`isSpaceRef` missing). The workspace supplies that specific peer via `packageExtensions`, and tsdown bundles the SDK and its v3 syntax in the lazy chunk. Consumers do not need a workspace override; the owner schema and client types stay unchanged. `/shared` infers input via Standard Schema across the two lexicons majors and uses atcute's strict validator and the same CBOR codec as Groups for its 16 KiB bound. Test both a v2 generated schema and a built v3 client before changing either dependency; the compatibility adapter depends on their common validation contract. Recheck the workaround and third-party notices when updating Groups.

## Verification against a real server

**A. Locally, with real sign-in: done** ([`integration/snowglobe`](../integration/snowglobe/README.md), December 3, 2026). The example app, unmodified, against the released PDS image (`@atproto/pds` 0.6.0, `@atproto/space` 0.1.0) on a disposable local network, driven through the PDS's own password and consent pages in Chrome:

- sign-in, with the scope the issued token carries compared to the `spaceScopes()` strings; the consent page shows the space declaration's title with "Read own data", "Write" and "Manage";
- three notes as three member-list spaces without members, an edit, an image;
- nothing readable through public repository endpoints, without credentials, or by a second account, each checked by status code and error name next to the same request answered for the owner (and, for the public endpoints, a public record and blob the test writes);
- sign-out and sign-in again, a reload;
- a second browser context as a second device, an edit on both sides with the conflict copy taken back, and a deleted note disappearing on both;
- a token refresh forced at the authorization server (a refresh-token grant with DPoP), after which the dataset reconnects and an edit reaches the server;
- `logout({ erase: true })`: the session is revoked and the dataset's IndexedDB database is gone; signing in again downloads the notes into a new one;
- spaces of the type that are not private: one made public elsewhere, a note's space deleted and made again in public under the same key, and a note's policy made public in place. Edits to those notes are not written, the app says "3 not synced" and not "Loading".

It does not cover: a production PDS and whatever sits in front of it, an authorization server separate from the PDS, a refresh triggered by an access token's actual expiry (the run forces one instead), sign-in by handle, Firefox or Safari against a real server, or lexicon resolution through real DNS.

**B. A production PDS: not run.** It needs a real account and Florian's approval for each step, because steps 2, 3 and 5 publish things others can see.

1. A dedicated test account on a PDS that runs the beta (not a personal account), and a namespace: either the notes app's real one (space type `works.atmo.notes.page`, collection `works.atmo.notes.document`) or a throwaway one under a domain Florian controls, so the app's names are not published early.
2. Publish the record lexicon and the space declaration as `com.atproto.lexicon.schema` records in the repository of the DID that is the namespace's authority.
3. Add the DNS TXT record `_lexicon.<authority domain>` (for the notes app `_lexicon.notes.atmo.works`) with `did=<that DID>`. Without it the consent screen fails with `invalid_scope` before the password page.
4. An OAuth client the authorization server accepts: the app's `oauth-client-metadata.json` at an HTTPS origin with the `spaceScopes()` scopes, or, if that server allows it, the loopback development client from `127.0.0.1`.
5. Then the steps of A against it, sign-in done by hand or with the test account's password. The refusal steps write a public space with a record; on a real server that is public data and needs its own approval (or is left out). Also: Firefox and Safari, a session longer than an access token's life (a refresh on expiry), the `getRepo` STAR response and CORS through whatever sits in front of the PDS, and the rate-limit headers during a bulk import of a few hundred notes.
6. Afterwards: delete the test spaces, keep or remove the lexicon records as decided, and record what was run against which server in `SPACES.md` in the parent folder.

## Releases

Releases use [Changesets](https://github.com/changesets/changesets). Run `pnpm changeset` for user-visible package changes. On a push to `main`, `.github/workflows/release.yml` runs the tests, then opens a "Version Packages" pull request, or publishes to npm with trusted publishing when that pull request is merged. It does nothing while the repository is private.

## History

[devlog.md](./devlog.md) records decisions and progress since the start, including the publication prototype and the personal-space design this replaced. The documents of those designs are in the git history at commit `ffdfb36` (`docs/history/`).

### Wire changes from the October 29 alpha

|                                                | October 29 alpha                                                      | 0.1.0                                                                          |
| ---------------------------------------------- | --------------------------------------------------------------------- | ------------------------------------------------------------------------------ |
| Space URI                                      | `at://{did}/space/{type}/{key}`                                       | `at:space/{did}/{type}/{key}`                                                  |
| Record URI                                     | `at://{did}/space/{type}/{key}/{author}/{collection}/{rkey}`          | `at:space/{did}/{type}/{key}/{author}/{collection}/{rkey}`                     |
| `createSpace` / `getSpace` output              | `{ uri }`                                                             | `{ space }`                                                                    |
| `listSpaces`                                   | not used                                                              | per space `repoRev`, `data` (commit digest), `spaceRev` for the authority      |
| Repo archive                                   | STAR with the alpha's framing                                         | STAR as `application/vnd.dasl.star`; read with `readRepoStar`, limits built in |
| Member methods                                 | `putMember` / `removeMember`                                          | `putMembers` / `removeMembers` (batches of 100)                                |
| Response authentication for credential readers | `Atproto-Space-Mac` headers                                           | HTTP Message Signatures (`Accept-Signature`); not needed for own-account reads |
| Dependencies                                   | exact alpha pins and an application-root `@atproto/lex-data` override | released ranges, no override                                                   |

**What 0.1.0 changed beyond the November 24 alpha.** The `@atproto/space` code did not change: the published 0.1.0 and `0.0.0-spaces-alpha-20261124235736` tarballs have identical `dist` contents, and differ only in the version, a changelog, and dependencies that are now caret ranges on released packages (`@atproto/crypto` ^0.5.9, `@atproto/lex-schema` ^0.4.0, `@atproto/syntax` ^0.8.0, `@atproto/star` ^0.1.0) in place of exact alpha pins. Around it, between the reference checkout's `permissioned-data` branch (November 25) and the release on `main`: the Lexicons gained only a description (`data` is the SHA-256 digest of the repo's LtHash state); `@atproto/oauth-scopes` 0.6.0 was released with `space:` scopes (its `SpacePermission` constructor takes the authority first, and `listSpacePermissions` is new), with unchanged scope syntax; and the PDS leaves policy and member records out of an imported repo and republishes them, rate-limits `notifyCredentialsRevoked`, and holds back notifications while an authority is taken down or deactivated. None of that changes what this library sends.
