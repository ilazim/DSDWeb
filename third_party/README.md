# third_party

Third-party sources are not stored in this repository. `tools\fetch-third-party.ps1` clones them here at pinned
releases and applies DSDWeb's patches from `patches\`:

| Folder | Source | Pinned | License |
| --- | --- | --- | --- |
| `dsd-neo` | https://github.com/arancormonk/dsd-neo | v2.14.1 (`da2d7fd`) + `patches/dsd-neo/` on branch `dsdweb/wasm` | GPL-3.0-or-later |
| `mbelib-neo` | https://github.com/arancormonk/mbelib-neo | v2.6.15 (`ee5c8c3`) | GPL-2.0-or-later |
| `libsndfile` | https://github.com/libsndfile/libsndfile | 1.2.2 (`72f6af1`) | LGPL-2.1-or-later |

Phase 1 replaces this with pinned git submodules.
