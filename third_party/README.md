# third_party

Initialize the pinned submodules with `git submodule update --init --recursive`, or clone DSDWeb with
`--recurse-submodules`. The root Git tree records the exact commit of each dependency.

| Folder | Source | Pinned | License |
| --- | --- | --- | --- |
| `dsd-neo` | https://github.com/arancormonk/dsd-neo | v2.14.1 (`da2d7fd`) | GPL-3.0-or-later |
| `mbelib-neo` | https://github.com/arancormonk/mbelib-neo | v2.6.15 (`ee5c8c3`) | GPL-2.0-or-later |
| `libsndfile` | https://github.com/libsndfile/libsndfile | 1.2.2 (`72f6af1`) | LGPL-2.1-or-later |
| `codec2` | https://github.com/drowe67/codec2 | 1.2.0 (`06d4c11`) | LGPL-2.1 (see component notices) |

`pnpm build:engine` extracts the committed trees into `build/wasm/src/`. It applies the ordered
`patches/dsd-neo/*.patch` series to the staged dsd-neo tree and adapts the staged Codec2 generator
for cross-compilation. The submodule checkouts stay at their upstream commits. For licenses and
additional bundled sources see [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md).
