# Third-Party Notices

StudyDesk (学习台) is released under the MIT License (see [LICENSE](LICENSE)).
This file records the third-party software and font licenses that apply to the
components StudyDesk bundles in its installers, plus the license boundary for
optional external tools that are **not** bundled.

Last updated: 2026-12-27 (StudyDesk 0.7.8).

## 1. Desktop runtime: Electron and Chromium

StudyDesk is built on **Electron 45.8.2** (MIT) and its bundled **Chromium**
runtime (Chromium 156, Node.js 24.24.0, V8, SQLite). Electron is distributed
under the MIT License:

```text
Copyright (c) Electron contributors
Copyright (c) 2013-2020 GitHub Inc.

Permission is hereby granted, free of charge, to any person obtaining
a copy of this software and associated documentation files (the
"Software"), to deal in the Software without restriction, including
without limitation the rights to use, copy, modify, merge, publish,
distribute, sublicense, and/or sell copies of the Software, and to
permit persons to whom the Software is furnished to do so, subject to
the following conditions:

The above copyright notice and this permission notice shall be
included in all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

Chromium contains components under multiple open-source licenses (including
BSD-3-Clause, MIT, Apache-2.0, LGPL, and public-domain dedications). The
complete Chromium credit and license file is generated from
`node_modules/electron/dist/LICENSES.chromium.html` (about 5.6 MB) and **must
be shipped inside every distributed desktop package** (e.g.
`Contents/Resources/LICENSES.chromium.html` in macOS `.app` / `.dmg`) as
`LICENSES.chromium.html`. Do not remove it from distributed packages.

## 2. Main-process runtime npm dependencies (bundled)

The packaged app ships only these three runtime npm packages for the main
process (in addition to Electron itself).

### jpeg-js 0.4.4 — BSD-3-Clause

```text
Copyright (c) 2014, Eugene Ware
All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are met:

1. Redistributions of source code must retain the above copyright
   notice, this list of conditions and the following disclaimer.
2. Redistributions in binary form must reproduce the above copyright
   notice, this list of conditions and the following disclaimer in the
   documentation and/or other materials provided with the distribution.
3. Neither the name of Eugene Ware nor the names of its contributors
   may be used to endorse or promote products derived from this software
   without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY EUGENE WARE ''AS IS'' AND ANY
EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT LIMITED TO, THE IMPLIED
WARRANTIES OF MERCHANTABILITY AND FITNESS FOR A PARTICULAR PURPOSE ARE
DISCLAIMED. IN NO EVENT SHALL EUGENE WARE BE LIABLE FOR ANY
DIRECT, INDIRECT, INCIDENTAL, SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES
(INCLUDING, BUT NOT LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES;
LOSS OF USE, DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND
ON ANY THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE OF THIS
SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
```

### pngjs 7.0.0 — MIT

```text
pngjs original work Copyright (c) 2015 Luke Page & Original Contributors
pngjs derived work Copyright (c) 2012 Kuba Niegowski

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

### ws 8.23.4 — MIT

```text
Copyright (c) 2011 Einar Otto Stangvik <einaros@gmail.com>
Copyright (c) 2013 Arnout Kazemier and contributors
Copyright (c) 2016 Luigi Pinca and contributors

Permission is hereby granted, free of charge, to any person obtaining a copy of
this software and associated documentation files (the "Software"), to deal in
the Software without restriction, including without limitation the rights to
use, copy, modify, merge, publish, distribute, sublicense, and/or sell copies of
the Software, and to permit persons to whom the Software is furnished to do so,
subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS
FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR
COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER
IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN
CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
```

## 3. Renderer dependencies (bundled into `dist/renderer/`)

The renderer bundle is built with Vite. Vite emits the complete per-package
license texts to `dist/renderer/.vite/license.md`; that file is included with
the app resources in every packaged build. At StudyDesk 0.7.8 the renderer
bundles the following 46 packages, **all under the MIT License**:

| Package                                             | Version | Copyright                                                   |
| --------------------------------------------------- | ------- | ----------------------------------------------------------- |
| `ccount`                                            | 2.0.1   | Copyright (c) 2015 Titus Wormer                             |
| `decode-named-character-reference`                  | 1.3.0   | Copyright (c) Titus Wormer                                  |
| `devlop`                                            | 1.1.0   | Copyright (c) 2023 Titus Wormer                             |
| `escape-string-regexp`                              | 5.0.0   | Copyright (c) Sindre Sorhus                                 |
| `katex`                                             | 0.16.47 | Copyright (c) 2013-2020 Khan Academy and other contributors |
| `mdast-util-find-and-replace`                       | 3.0.5   | Copyright (c) Titus Wormer                                  |
| `mdast-util-from-markdown`                          | 2.1.0   | Copyright (c) Titus Wormer                                  |
| `mdast-util-gfm-autolink-literal`                   | 2.1.2   | Copyright (c) Titus Wormer                                  |
| `mdast-util-gfm-footnote`                           | 2.1.0   | Copyright (c) Titus Wormer                                  |
| `mdast-util-gfm-strikethrough`                      | 2.0.1   | Copyright (c) Titus Wormer                                  |
| `mdast-util-gfm-table`                              | 2.0.1   | Copyright (c) Titus Wormer                                  |
| `mdast-util-gfm-task-list-item`                     | 2.0.1   | Copyright (c) Titus Wormer                                  |
| `mdast-util-gfm`                                    | 3.1.0   | Copyright (c) Titus Wormer                                  |
| `mdast-util-math`                                   | 3.0.0   | Copyright (c) 2020 Titus Wormer                             |
| `mdast-util-to-string`                              | 4.0.0   | Copyright (c) 2015 Titus Wormer                             |
| `micromark-core-commonmark`                         | 2.0.4   | Copyright (c) Titus Wormer                                  |
| `micromark-extension-gfm-autolink-literal`          | 2.1.0   | Copyright (c) 2020 Titus Wormer                             |
| `micromark-extension-gfm-footnote`                  | 2.1.0   | Copyright (c) 2021 Titus Wormer                             |
| `micromark-extension-gfm-strikethrough`             | 2.1.0   | Copyright (c) 2020 Titus Wormer                             |
| `micromark-extension-gfm-table`                     | 2.1.2   | Copyright (c) Titus Wormer                                  |
| `micromark-extension-gfm-task-list-item`            | 2.1.0   | Copyright (c) 2020 Titus Wormer                             |
| `micromark-extension-gfm`                           | 3.0.0   | Copyright (c) 2020 Titus Wormer                             |
| `micromark-extension-math`                          | 3.1.0   | Copyright (c) 2020 Titus Wormer                             |
| `micromark-factory-destination`                     | 2.0.1   | Copyright (c) Titus Wormer                                  |
| `micromark-factory-label`                           | 2.0.1   | Copyright (c) Titus Wormer                                  |
| `micromark-factory-space`                           | 2.1.0   | Copyright (c) Titus Wormer                                  |
| `micromark-factory-title`                           | 2.0.1   | Copyright (c) Titus Wormer                                  |
| `micromark-factory-whitespace`                      | 2.0.1   | Copyright (c) Titus Wormer                                  |
| `micromark-util-character`                          | 2.1.1   | Copyright (c) Titus Wormer                                  |
| `micromark-util-chunked`                            | 2.0.1   | Copyright (c) Titus Wormer                                  |
| `micromark-util-classify-character`                 | 2.0.1   | Copyright (c) Titus Wormer                                  |
| `micromark-util-combine-extensions`                 | 2.0.1   | Copyright (c) Titus Wormer                                  |
| `micromark-util-decode-numeric-character-reference` | 2.0.2   | Copyright (c) Titus Wormer                                  |
| `micromark-util-decode-string`                      | 2.0.1   | Copyright (c) Titus Wormer                                  |
| `micromark-util-edit-map`                           | 1.0.0   | Copyright (c) Titus Wormer                                  |
| `micromark-util-html-tag-name`                      | 2.0.1   | Copyright (c) Titus Wormer                                  |
| `micromark-util-normalize-identifier`               | 2.0.1   | Copyright (c) Titus Wormer                                  |
| `micromark-util-resolve-all`                        | 2.0.1   | Copyright (c) Titus Wormer                                  |
| `micromark-util-subtokenize`                        | 2.1.0   | Copyright (c) Titus Wormer                                  |
| `micromark`                                         | 4.0.3   | Copyright (c) Titus Wormer                                  |
| `react-dom`                                         | 19.3.1  | Copyright (c) Meta Platforms, Inc. and affiliates           |
| `react`                                             | 19.3.1  | Copyright (c) Meta Platforms, Inc. and affiliates           |
| `scheduler`                                         | 0.28.0  | Copyright (c) Meta Platforms, Inc. and affiliates           |
| `unist-util-is`                                     | 6.0.1   | Copyright (c) 2015 Titus Wormer                             |
| `unist-util-stringify-position`                     | 4.0.0   | Copyright (c) 2016 Titus Wormer                             |
| `unist-util-visit-parents`                          | 6.1.0   | Copyright (c) Titus Wormer                                  |

The MIT License text that applies to these packages is:

```text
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

The full, unmodified per-package texts (including React and KaTeX) are emitted
by `npm run build:renderer` to `dist/renderer/.vite/license.md`.

## 4. KaTeX math fonts — SIL Open Font License 1.1

KaTeX bundles WOFF2/WOFF/TTF math fonts (`KaTeX_AMS-*`, `KaTeX_Caligraphic-*`,
`KaTeX_Fraktur-*`, `KaTeX_Main-*`, `KaTeX_Math-*`, `KaTeX_SansSerif-*`,
`KaTeX_Script-*`, `KaTeX_Size1-4`, `KaTeX_Typewriter-*`). These fonts are
derived from the Computer Modern, AMS Euler, and related TeX font families and
are distributed under the **SIL Open Font License, Version 1.1**. The
copyright notices embedded in the font files are:

```text
Copyright (c) 2009-2010 Design Science, Inc. (<www.mathjax.org>)
Copyright (c) 2014-2018 Khan Academy (<www.khanacademy.org>)
```

Upstream font credits include Computer Modern by Donald E. Knuth (TeX),
AMS Euler by Hermann Zapf and the American Mathematical Society, and the
KaTeX contributors who converted and packaged the fonts. The full license
follows:

```text
-----------------------------------------------------------
SIL OPEN FONT LICENSE Version 1.1 - 26 February 2007
-----------------------------------------------------------

PREAMBLE
The goals of the Open Font License (OFL) are to stimulate worldwide
development of collaborative font projects, to support the font creation
efforts of academic and linguistic communities, and to provide a free and
open framework in which fonts may be shared and improved in partnership
with others.

The OFL allows the licensed fonts to be used, studied, modified and
redistributed freely as long as they are not sold by themselves. The
fonts, including any derivative works, can be bundled, embedded,
redistributed and/or sold with any software provided that any reserved
names are not used by derivative works. The fonts and derivatives,
however, cannot be released under any other type of license. The
requirement for fonts to remain under this license does not apply
to any document created using the fonts or their derivatives.

DEFINITIONS
"Font Software" refers to the set of files released by the Copyright
Holder(s) under this license and clearly marked as such. This may
include source files, build scripts and documentation.

"Reserved Font Name" refers to any names specified as such after the
copyright statement(s).

"Original Version" refers to the collection of Font Software components as
distributed by the Copyright Holder(s).

"Modified Version" refers to any derivative made by adding to, deleting,
or substituting -- in part or in whole -- any of the components of the
Original Version, by changing formats or by porting the Font Software to a
new environment.

"Author" refers to any designer, engineer, programmer, technical
writer or other person who contributed to the Font Software.

PERMISSION & CONDITIONS
Permission is hereby granted, free of charge, to any person obtaining
a copy of the Font Software, to use, study, copy, merge, embed, modify,
redistribute, and sell modified and unmodified copies of the Font
Software, subject to the following conditions:

1) Neither the Font Software nor any of its individual components,
in Original or Modified Versions, may be sold by itself.

2) Original or Modified Versions of the Font Software may be bundled,
redistributed and/or sold with any software, provided that each copy
contains the above copyright notice and this license. These can be
included either as stand-alone text files, human-readable headers or
in the appropriate machine-readable metadata fields within text or
binary files as long as those fields can be easily viewed by the user.

3) No Modified Version of the Font Software may use the Reserved Font
Name(s) unless explicit written permission is granted by the corresponding
Copyright Holder. This restriction only applies to the primary font name as
presented to the users.

4) The name(s) of the Copyright Holder(s) or the Author(s) of the Font
Software shall not be used to promote, endorse or advertise any
Modified Version, except to acknowledge the contribution(s) of the
Copyright Holder(s) and the Author(s) or with their explicit written
permission.

5) The Font Software, modified or unmodified, in part or in whole,
must be distributed entirely under this license, and must not be
distributed under any other license. The requirement for fonts to
remain under this license does not apply to any document created
using the Font Software.

TERMINATION
This license becomes null and void if any of the above conditions are
not met.

DISCLAIMER
THE FONT SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO ANY WARRANTIES OF
MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT
OF COPYRIGHT, PATENT, TRADEMARK, OR OTHER RIGHT. IN NO EVENT SHALL THE
COPYRIGHT HOLDER BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY,
INCLUDING ANY GENERAL, SPECIAL, INDIRECT, INCIDENTAL, OR CONSEQUENTIAL
DAMAGES, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING
FROM, OUT OF THE USE OR INABILITY TO USE THE FONT SOFTWARE OR FROM
OTHER DEALINGS IN THE FONT SOFTWARE.
```

## 5. Bundled `video-notes` skill

`resources/skills/video-notes/` (`SKILL.md`, `references/tools.md`,
`references/note-formats.md`) is a StudyDesk-authored Chinese adaptation
distributed under StudyDesk's MIT License (Copyright (c) 2026 StudyDesk
Contributors). Its workflow design was informed by the open-source project
[`HaleCapra/watch-video-like-human`](https://github.com/HaleCapra/watch-video-like-human)
(MIT License) and by VPM material-contract conventions. The skill files contain
StudyDesk's own wording; they do not reproduce third-party text verbatim.

## 6. Optional external tools (NOT bundled)

StudyDesk detects and invokes the following user-installed tools as separate
processes. They are **not** included in StudyDesk's installers. Because they
are separate programs, their licenses do not change StudyDesk's MIT license;
users who install them are responsible for complying with the respective
license.

| Tool                                  | License                                                           | Notes                                                                                                                                                                                                                                                                                         |
| ------------------------------------- | ----------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **FFmpeg / ffprobe**                  | LGPL-2.1-or-later (builds without `--enable-gpl`) or GPLv2+/GPLv3 | License depends entirely on how FFmpeg was compiled. Builds made with `--enable-gpl --enable-version3` (including typical Homebrew builds) are **GPLv3** and must **not** be redistributed inside StudyDesk's MIT installers. StudyDesk only invokes a user-provided executable by path/PATH. |
| **whisper.cpp (`whisper-cli`)**       | MIT License                                                       | Local ASR engine, installed on demand by the user (or configured via `STUDYDESK_WHISPER_CLI`). Not bundled.                                                                                                                                                                                   |
| **OpenAI Whisper GGML models**        | MIT License (OpenAI Whisper model weights)                        | Downloaded on demand (e.g. `ggml-large-v3-q5_0.bin`). Never bundled. StudyDesk validates model source/size/SHA-256 when a manifest entry is configured.                                                                                                                                       |
| **Poppler (`pdftoppm`, `pdftotext`)** | GPL-2.0-or-later / GPLv3                                          | Optional PDF rendering and text extraction. Invoked as an external process; not bundled.                                                                                                                                                                                                      |
| **LibreOffice (`soffice`)**           | MPL-2.0                                                           | Optional legacy `.ppt` / Office document conversion. Invoked as an external process; not bundled.                                                                                                                                                                                             |
| **yt-dlp**                            | Unlicense (public-domain dedication)                              | Optional public-video download helper. Invoked as an external process; not bundled.                                                                                                                                                                                                           |

On macOS, users commonly install these tools with Homebrew; on Windows, with
winget, Scoop, or manual downloads. StudyDesk never downloads or redistributes
FFmpeg builds on its own.

## 7. Development and test dependencies (not shipped)

Development-only dependencies in `package.json` (for example `vitest`, `vite`,
`eslint`, `prettier`, `typescript` under Apache-2.0, `@playwright/test` under
Apache-2.0, and `caniuse-lite` under CC-BY-4.0) are used to build and test the
project and are **not** included in the distributed installers. Electron is
listed as a dev dependency only to download the runtime; the runtime itself is
covered in Section 1.

## 8. Project assets and test fixtures

- UI icons and brand artwork in `resources/icons/` and `extension/icons/` are
  original StudyDesk artwork released under the MIT License.
- `tests/fixtures/vault-sample/`, `tests/fixtures/single-distill/`, and
  `tests/fixtures/course-fixture.mp4` are 100% synthetic fixtures generated for
  StudyDesk's test suite. They contain no third-party course recordings,
  screenshots, or personal data.
- The Chrome MV3 extension in `extension/` is original StudyDesk code under the
  MIT License and has no third-party runtime dependencies.

Questions about these notices can be raised through the repository issue
tracker (see [SECURITY.md](SECURITY.md) for security reports).
