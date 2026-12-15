---
'@atmo-dev/local-atproto': minor
'@svelte-atproto/local': minor
---

Use the existing collection API, offline queue, subscriptions and sync for explicitly joined small private Spaces. Configure `sharedCollections` and call `joinSpace(fullUri)` per instance. Verified incremental reads require a published private policy, not a published member list. Check `unconfirmedWriters` for discovery status and `data.drafts.list()` for recoverable unsent work after loss. Personal defaults and scopes are unchanged. Close old builds before upgrading to IndexedDB v4.
