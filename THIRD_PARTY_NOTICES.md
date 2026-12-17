# Third-Party Software Notices & Licenses

This document lists the third-party software, libraries, tools, and referenced algorithms used in the **rail-map** project.

---

## 1. Web Viewer & Cloudflare Worker Runtime

The browser client (`worker/public/*`) and Cloudflare Worker (`worker/src/index.ts`) have **zero third-party runtime npm dependencies** and bundle no external JavaScript/CSS frameworks, map SDKs, or external CDN assets. They rely solely on standard Web APIs (HTML5 Canvas 2D, WebGL, Fetch, Web Crypto API). Train-list position-source icons are in-repo SVG paths adapted from Lucide (see below).

### Lucide Icons (`worker/public/icons.svg`)
- **Upstream**: https://github.com/lucide-icons/lucide
- **Usage**: In-repo SVG sprite symbols `crosshair`, `route`, `radar`, and `locate-fixed` are used as the position-source icons in the train list. `crosshair` is derived from the Feather project (https://github.com/feathericons/feather).
- **License**: **ISC License** (Lucide); **MIT License** for `crosshair` (Feather, Copyright (c) 2013-present Cole Bemis)

```text
ISC License

Copyright (c) 2026 Lucide Icons and Contributors

Permission to use, copy, modify, and/or distribute this software for any
purpose with or without fee is hereby granted, provided that the above
copyright notice and this permission notice appear in all copies.

THE SOFTWARE IS PROVIDED "AS IS" AND THE AUTHOR DISCLAIMS ALL WARRANTIES
WITH REGARD TO THIS SOFTWARE INCLUDING ALL IMPLIED WARRANTIES OF
MERCHANTABILITY AND FITNESS. IN NO EVENT SHALL THE AUTHOR BE LIABLE FOR
ANY SPECIAL, DIRECT, INDIRECT, OR CONSEQUENTIAL DAMAGES OR ANY DAMAGES
WHATSOEVER RESULTING FROM LOSS OF USE, DATA OR PROFITS, WHETHER IN AN
ACTION OF CONTRACT, NEGLIGENCE OR OTHER TORTIOUS ACTION, ARISING OUT OF
OR IN CONNECTION WITH THE USE OR PERFORMANCE OF THIS SOFTWARE.
```

```text
The MIT License (MIT)

Copyright (c) 2013-present Cole Bemis

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

---

## 2. Referenced Algorithms & Mod Data Compatibility

### Minecraft Transit Railway (MTR) — `RailMath` Curve Geometry
- **Upstream**: https://github.com/Minecraft-Transit-Railway/Minecraft-Transit-Railway (MTR 4.0.5)
- **Usage**: Horizontal rail curve calculation logic (`QUADRATIC` and `TWO_RADII` from `org.mtr.core.data.RailMath`) was ported to Python in `generator/extract_overlay.py` so rendered 2D/3D track curves and live train paths match in-game MTR4 rails.
- **License**: **MIT License**

```text
MIT License

Copyright (c) 2021 LogisticsCraft

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

### Minecraft / Create / FTB Chunks (Data Format Interoperability)
- `generator/render_regions.py` and `generator/extract_overlay.py` read world save data (Anvil `.mca` region files, NBT, and SNBT files) using Python's standard library only.
- No source code, textures, or binary assets from Minecraft, Create, or FTB Chunks are included or redistributed in this repository. All product names and trademarks belong to their respective owners (Mojang AB, The Creators of Create, FTB Team).

---

## 3. Offline Tile Generator & Sync Pipeline (`dependencies`)

These packages are executed **offline on the build/generation host only** and are **not** bundled into or distributed by the web viewer or Cloudflare Worker.

| Package | License | Role | Upstream |
|---|---|---|---|
| `sharp` | **Apache-2.0** | Image compositing, pyramid downsampling, and WebP tile encoding | https://github.com/lovell/sharp |
| `@img/sharp-libvips-*` (`libvips` & bundled image codecs) | **LGPL-3.0-or-later** (plus MIT / BSD / MPL-2.0 codecs) | Native image processing engine used dynamically by `sharp` (offline build-time only; not redistributed in web output) | https://github.com/libvips/libvips |
| `@jsquash/jxl` | **Apache-2.0** (wraps `libjxl`, **BSD-3-Clause**) | WebAssembly JPEG XL tile encoder | https://github.com/jamsinclair/jSquash |
| `@aws-sdk/client-s3` | **Apache-2.0** | S3-compatible upload client for Cloudflare R2 tile & live snapshot sync | https://github.com/aws/aws-sdk-js-v3 |

---

## 4. Development & Deployment Tooling (`devDependencies`)

| Package | License | Role | Upstream |
|---|---|---|---|
| `wrangler` | **MIT OR Apache-2.0** | Cloudflare Workers CLI & local dev/deploy tool | https://github.com/cloudflare/workers-sdk |
| `@cloudflare/workers-types` | **MIT OR Apache-2.0** | TypeScript type definitions for Cloudflare Workers | https://github.com/cloudflare/workerd |
| `typescript` | **Apache-2.0** | Static type checking (`npm run typecheck`) | https://github.com/microsoft/TypeScript |

---

## 5. Transitive Dependency License Audit Summary

All transitive npm dependencies installed in `node_modules` use permissive open-source licenses (`MIT`, `Apache-2.0`, `ISC`, `BSD-2-Clause`, `BSD-3-Clause`, `0BSD`, `Unlicense`), with the sole weak-copyleft component being `@img/sharp-libvips-*` (`LGPL-3.0-or-later`, used strictly offline during tile generation). Zero GPL or AGPL packages are used.
