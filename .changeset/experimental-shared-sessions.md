---
'@atmo-dev/local-atproto': minor
'@svelte-atproto/local': minor
---

Use the existing collection API, offline queue, subscriptions and sync for explicitly joined small private Spaces. Configure `sharedCollections` and call `joinSpace(fullUri)` per instance. Readers need a published private member-list policy and member writes need a verified published grant. Personal defaults and scopes are unchanged. Close old builds before upgrading to IndexedDB v3.
