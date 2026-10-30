---
'local-atproto': patch
---

Use the published @atproto/space and @atproto/lex-cbor alpha 0.0.0-spaces-alpha-20261029171913 for owner-OAuth repo decoding and completeness verification, replacing custom LtHash/ordering code and the direct @atcute/star dependency. Preserve bounded, all-or-nothing snapshots, target checks, canonical record validation, and ordinary atcute lexicon JSON values.

The alpha's dependency range currently selects a broken @atproto/lex-data@0.0.0 manifest. Installers need a root package-manager override pinning @atproto/lex-data to 0.0.0-spaces-alpha-20261029171913 until upstream packaging is fixed; see PERSONAL_DATA.md. The workspace supplies this override.
