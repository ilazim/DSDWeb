# Third-party notices

DSDWeb's own code is GPL-3.0-or-later. The upstream files retain their copyrights and license terms;
this summary does not replace upstream per-file notices or resolve the caveats below.

| Component | Source and terms |
| --- | --- |
| dsd-neo | [v2.14.1](https://github.com/arancormonk/dsd-neo/tree/da2d7fdfbd1d994d9ad3a364a18a981f1afe95b6), GPL-3.0-or-later project code; see [upstream notices](https://github.com/arancormonk/dsd-neo/blob/da2d7fdfbd1d994d9ad3a364a18a981f1afe95b6/THIRD_PARTY.md), [copyright](LICENSES/dsd-neo-COPYRIGHT.txt) and [GPL text](LICENSE). The upstream notices identify bundled sources including ezpwd Reed-Solomon and Tiny AES, and describe the provenance and unresolved terms of some I/Q test fixtures. |
| Radio decryption in wasm | The pinned dsd-neo builds its modified [Tiny AES](https://github.com/arancormonk/dsd-neo/blob/da2d7fdfbd1d994d9ad3a364a18a981f1afe95b6/src/crypto/crypt-aes.c) (Unlicense/public domain) and its DES and RC4 sources ([ISC](LICENSES/ISC.txt), original per-file notices retained). The OpenSSL stubs cover M17 signature verification and dsd-neo Qt backup sealing only. |
| mbelib-neo | [v2.6.15](https://github.com/arancormonk/mbelib-neo/tree/ee5c8c3434079a4d8c892751b6ac18758df09eb5), [GPL-2.0-or-later](LICENSES/GPL-2.0-or-later.txt) project contributions, with [ISC](LICENSES/ISC.txt), pffft-neo and separately documented ETSI data. See the [upstream component table](https://github.com/arancormonk/mbelib-neo/blob/v2.6.15/legal/component-table.md). |
| pffft-neo | dsd-neo downloads [its pinned revision](https://github.com/arancormonk/pffft-neo/tree/fd97fd6368c3fbf392b27671140aee0c95d9f587); mbelib-neo also carries a vendored copy. [GPL-2.0-or-later](LICENSES/pffft-neo-LICENSE.txt) contributions and inherited [BSD-like PFFFT/FFTPACK notices](LICENSES/LicenseRef-PFFFT.txt). See [pffft-neo's attribution](LICENSES/pffft-neo-README.md). |
| TETRA_crypto | Copyright 2023 Midnight Blue. dsd-neo downloads the [pinned TEA1/2/3 sources](https://github.com/MidnightBlueLabs/TETRA_crypto/tree/defed030f6155ac70ff5d8bea97b348cb92ee1f6), [Apache-2.0](LICENSES/TETRA_crypto-LICENSE.txt). The TA61/HURDLE port is in dsd-neo and retains the upstream notice. |
| Codec2 | [1.2.0](https://github.com/drowe67/codec2/tree/06d4c11e699b0351765f10398abb4f663a984f36), [LGPL 2.1](LICENSES/codec2-LGPL-2.1.txt), with additional component notices for FFT, Mozilla and other material documented in [upstream release notices](LICENSES/codec2-NOTICES.txt) and the [varicode notice](LICENSES/LicenseRef-codec2-varicode.txt). DSDWeb links it statically for M17 voice. |
| libsndfile | [1.2.2](https://github.com/libsndfile/libsndfile/tree/72f6af15e8f85157bd622ed45b979025828b7001), [LGPL-2.1-or-later](LICENSES/libsndfile-LGPL-2.1.txt). The build disables external codecs and MPEG. The pinned source also includes [GSM610](LICENSES/libsndfile-GSM610-COPYRIGHT.txt), [ALAC](LICENSES/libsndfile-ALAC-Apache-2.0.txt), [G.72x](LICENSES/LicenseRef-Sun-G72x.txt) and [other notices](LICENSES/libsndfile-NOTICES.txt). |
| @jtarrio/webrtlsdr | [WebRTLSDR](https://github.com/jtarrio/webrtlsdr) 3.0.7, [Apache-2.0](LICENSES/Apache-2.0.txt). Used in the `@dsdweb/inputs` RTL-SDR worker and the feasibility spike. |
| Gorilla WebSocket | [v1.5.3](https://github.com/gorilla/websocket/tree/v1.5.3), [BSD-2-Clause](LICENSES/gorilla-websocket-BSD-2-Clause.txt). WebSocket framing in `dsdweb-bridge`. |
| Cascadia Mono | [Cascadia Mono](https://github.com/microsoft/cascadia-code) Latin WOFF2 subsets (400, 700) from [@fontsource/cascadia-mono](https://fontsource.org/fonts/cascadia-mono) 5.3.1, [OFL-1.1](LICENSES/CascadiaMono-OFL-1.1.txt). Served from the app's own origin. |
| QR Code Generator | [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) 2.0.4, [MIT](LICENSES/qrcode-generator-MIT.txt), copyright Kazuhiko Arase. Draws receiver invite QR codes in the browser. |
| xlsx-format | [xlsx-format](https://github.com/sebastian-software/xlsx-format) 2.5.0, [Apache-2.0](LICENSES/Apache-2.0.txt), [copyright notices](LICENSES/xlsx-format-NOTICE.txt). Writes the Heard workbook in the browser. |
| Marked | [Marked](https://github.com/markedjs/marked/tree/v18.4.4) 18.4.4, [MIT](https://github.com/markedjs/marked/blob/v18.4.4/LICENSE.md). Renders project Markdown at build time; not shipped to the browser. |

## Open licensing questions

- **AMBE+2:** The project plan identifies possible US patent exposure through approximately 2028.
  Verify applicable claims, dates and territories with legal counsel before a public launch.
- **TETRA speech codebook:** The [ETSI data notice](LICENSES/LicenseRef-ETSI-EN-300-395-2-data.txt)
  records unresolved redistribution and GPL compatibility questions in mbelib-neo. This is separate
  from the Apache-2.0 TETRA_crypto source.

Before distributing linked wasm binaries, review corresponding-source and relinking obligations for
the exact dependency revisions, patches and build scripts used to produce them.
