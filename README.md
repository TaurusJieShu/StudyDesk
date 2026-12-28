# StudyDesk (学习台)

![StudyDesk Origami Fox](resources/icons/studydesk-fox.svg)

StudyDesk is a local-first, Paper-style desktop learning workbench for video
courses. Watch a course, capture key frames and audio, write foreground Markdown
notes, and let background distillation turn captured material into an
Obsidian-ready vault with knowledge search, coverage gap analysis and FSRS-4.5
flashcards.

StudyDesk is MIT licensed and designed to work without any account or API key.
External Agents connect through a zero-token local MCP bridge; optional
OpenAI-compatible AI and embedding endpoints can be enabled in Settings.

Current release: **0.7.8** — prepared for open-source distribution on
**macOS (Apple Silicon, macOS 14+)**. Windows packaging and adaptation are
currently deferred. See [CHANGELOG.md](CHANGELOG.md) for the full history.

## What's new in 0.7.8

- **macOS distribution & no-host-Node MCP** — packaged `.app` and `.dmg`
  builds (`npm run package:mac:dmg`, with `SHA256SUMS.txt`) use bottom-up
  ad-hoc signing (no `--deep`), declare `LSMinimumSystemVersion = 14.0`
  (`ocr-macos` compiled for macOS 14+, `transcribe-macos` gated to macOS 26+
  SpeechAnalyzer at runtime), and launch the 40-tool MCP server via the
  bundled Electron binary (`ELECTRON_RUN_AS_NODE=1`) with no host Node.js
  required.
- **Open-source governance** — added [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)
  (Electron/Chromium, runtime packages, KaTeX OFL fonts, `video-notes`
  attribution, optional external tool boundaries), [SECURITY.md](SECURITY.md),
  [PRIVACY.md](PRIVACY.md), [CHANGELOG.md](CHANGELOG.md) and GitHub issue
  templates.
- **Clean public source export** — `scripts/export-public-source.mjs` exports a
  whitelisted, history-free snapshot from a git ref and runs a privacy/red-line
  scanner. Tests now read the synthetic fixture in
  `tests/fixtures/vault-sample/` instead of internal evidence directories.

### Core capabilities

- **40-tool MCP surface** — the zero-token stdio server keeps all 26 existing
  tools and adds 14 Practice V3 (`practice_*`) tools for image/question
  ingestion, paper reading, grading, issue flow, blackboard batches and
  organization. The existing surface includes `get_task_coverage` (course coverage ratio,
  covered ranges, uncovered `gaps` and suggested backfill ranges),
  `get_flashcards_summary` (vault summary plus per-deck due counts),
  `list_due_flashcards` (due Obsidian cards with `front` / `back` /
  `sourceRelPath` / `sourceLine` / `anchorSeconds`) and `export_anki_tsv`
  (import-ready Anki TSV plus card count). Older/limited backends that return
  404 produce a clear structured tool error instead of crashing stdio.
- **Multi-client MCP launcher** — `node scripts/mcp.mjs --print-config
[claude|codex|cursor|generic]` emits ready-to-paste config in the right
  format (Codex TOML or `mcpServers` JSON). Every snippet is token-free; the
  launcher reads `receiverUrl` / `receiverToken` from the local `config.json`
  itself. `--check` prints a one-line human hint when StudyDesk is not running.
- **SQLite FTS5 knowledge search with CJK + PDF/PPT excerpts** — the local
  knowledge base indexes Vault notes, lesson Markdown, transcripts and
  PDF/PPT excerpts. Query tokenization uses CJK unigrams/bigrams/trigrams plus
  ASCII words, with hybrid embedding recall when configured; hits report
  `docId`, `page`, `anchorSeconds` and `matchedTerms`. If FTS5 is unavailable
  it falls back to keyword scanning without failing search.
- **Course coverage gap analysis and targeted backfill** — per-task coverage
  reports expose `coverageRatio` / percentage, covered ranges, ≥10s gaps
  (2s lead-in suggestion) and honest `null` when total duration is unknown.
  Targeted gap backfill reuses the original task/pack and auto-stops two
  seconds past the gap.
- **Obsidian-native flashcards + FSRS-4.5** — parse `front :: back`,
  bidirectional `front ::: back`, multi-line question/answer blocks and
  `==cloze==` directly from the Vault (Markdown stays the source of truth).
  FSRS-4.5 scheduling state lives in a sidecar SQLite DB, with Again / Hard /
  Good / Easy reviews, per-deck due queues and Anki TSV export with source
  anchor tags.
- **Vault attachment inline rendering** — previewing a finished note inlines
  vault-relative raster images (`png` / `jpg` / `jpeg` / `webp` / `gif`) as
  data URLs. Paths that escape the Vault are refused, SVG is deliberately not
  inlined, and fenced/inline code is left untouched.
- **Watch-course shortcuts** — hold `→` for a temporary 3.0x boost (release
  restores the previous rate), short-press `←` / `→` for ±5s, `J` / `L` for
  ±10s, `K` or Space for play/pause, `[` / `]` for rate steps, `\` to reset,
  `M` to mute and `T` for theater fit.
- **Chrome extension pairing and shortcuts** — the popup connection panel pairs
  the extension with the local receiver (`保存并检测` runs live health + token
  checks), shows pending audio upload retry, resolves precise Bilibili/MOOC
  lesson titles and exposes `Alt+Shift+S` (region capture), `Alt+Shift+R`
  (record) and `Alt+Shift+D` (auto-distill) globally.

## Privacy & reliability hardening (0.7.x)

- **Review ZIP no longer leaks the private foreground note** — `export_review_bundle` /
  `createReviewBundle` serialize `manifest.json` through a strict field whitelist;
  `foreground_note` (你的随堂手写稿) and `transcript.txt` are excluded by default.
  Only an explicit `include_foreground_note: true` includes it, and the bundle is then
  clearly marked as containing private text.
- **`list_packs` returns a directory summary only** — pack counts, coverage, state and a
  `has_foreground_note` boolean (plus char count), never the note text; call
  `get_manifest(pack)` explicitly when you need that lesson's `foreground_note`.
- **Versioned transcript paging** — every segment gets a content-addressed
  immutable `segment_id` (prepending new sentences never shifts it);
  `get_transcript` returns `transcript_version` + `cursor`; a cursor from an
  older revision returns `stale_cursor: true` instead of silently mis-paging.
  Backfilled transcripts also move `manifest.updated`.
- **Evidence must match the real frame time** — `record_evidence(assessment="visual_supported")`
  now verifies the artifact's actual `sampled_t` falls inside the claimed `[start, end]`
  (±0.5s); nearest-neighbour viewing still works but cannot masquerade as visual proof.
- **Precise frame selection** — `get_frame_at` / `get_frames` / `get_frame_region` accept
  `card_id` or `scene_index`; ties at the same second return `ties` / `candidate_card_ids`.
- **Scoped, versioned material export** — `export_material_pack` accepts
  `pack_id` / `course_url` / `include_all_day`; multi-lesson days refuse silent mixing.
  Exports now live in an immutable `… [<course-short-id>]/versions/vN` directory and switch
  the stable path atomically — old packages and user-added files are never deleted.
- **Timeline-consistent transcripts in exports** — material JSON/Markdown offset audio-window
  segments by `audioWindowStart` (captions are already absolute; unknown starts are marked).
- **Chrome MV3 extension hardening** — auto screenshots use `track: "distill"` + `sessionId`
  (manual captures stay `manual`), recording covers match tab + canonical lesson URL + freshness,
  recording uploads start/end positions and a stable `operationId` (idempotent across the WS →
  HTTP fallback), offscreen recording sessions have an `ownerId`/`starting` lock, and SPA
  lesson switches split auto-capture sessions with their own `cardIds`.
- **PDF / PPT hardening** — bbox-only text extraction (no fake page-prefix quotes), transactional
  excerpt saves, source-fingerprint detection with versioned render caches, presentation order
  from PPTX `sldIdLst`, bounded render concurrency with in-flight coalescing, honest
  password/corrupt/missing-tool error kinds, and Quick Look cover-only previews marked
  `previewOnly` + `pageCountUnknown`.
- **Packaged demo works without source or npm** — the `.app` bundles a lightweight synthetic
  read-only demo sample; `node scripts/mcp.mjs --demo` seeds it into a user-writable directory
  on first run (never into the `.app` bundle).

## Core workflow

StudyDesk keeps two tracks deliberately separate:

1. **Foreground study** — open a course page, press `S` to crop a frame, type a
   one-line note, press `A` to attach recent course audio, and write a Markdown
   note for the lesson. Saving to the Vault writes a clean
   `notes/<subject>/<course>/<lesson>.md` file and copies any referenced card
   screenshots into the course's `assets/` folder.
2. **Background distillation** — local video split or Web auto-capture samples
   pure video frames with scene-jump / hybrid / interval detection, records
   course audio, and runs Realtime or Offline ASR. Captures converge into a
   unified task queue and VPM-compatible packs.

Captured material stays in the private store. The Vault receives only finished
notes and the images those notes reference.

## Features

| Area                | What it does                                                                                                                                                                                                                                                                                                                                                                           |
| ------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Foreground notes    | Lesson-scoped Markdown workspace, manual `S`/`A` capture, save-to-Vault with embedded card images                                                                                                                                                                                                                                                                                      |
| Background distill  | Pure-frame capture, scene-jump/hybrid/interval modes, rolling audio windows, Realtime/Offline ASR                                                                                                                                                                                                                                                                                      |
| ASR options         | whisper.cpp (default local baseline), macOS SpeechAnalyzer (macOS 26+ only), or any OpenAI-compatible transcription API                                                                                                                                                                                                                                                                |
| OCR options         | Apple Vision OCR helper (macOS 14+ built-in `ocr-macos`); optional user-supplied `STUDYDESK_OCR_BIN` override                                                                                                                                                                                                                                                                          |
| AI pre-organize     | Optional OpenAI-compatible `/chat/completions` draft aligned with the `video-notes` discipline                                                                                                                                                                                                                                                                                         |
| Knowledge base      | SQLite FTS5 + CJK bigram/trigram search over Vault notes, lesson notes, transcripts and PDF/PPT excerpts (hits carry `docId`/`page`/`anchorSeconds`/`matchedTerms`); optional OpenAI-compatible embedding hybrid recall                                                                                                                                                                |
| Agent MCP           | 40 tools: 14 VPM-compatible pack tools + 7 StudyDesk tools (`read_session_material`, `write_note`, `write_note_asset`, `list_notes`, `export_material_pack`, `list_distill_tasks`, `mark_task_distilled`) + 4 learning tools (`get_task_coverage`, `get_flashcards_summary`, `list_due_flashcards`, `export_anki_tsv`) + `search_knowledge_base` + 14 Practice V3 tools (`practice_*`) |
| Coverage & backfill | Per-task coverage ratio, covered ranges, ≥10s gaps with 2s lead-in suggestions; targeted gap backfill reuses the original task/pack and auto-stops after the gap                                                                                                                                                                                                                       |
| Flashcards          | Obsidian-native cards (`::`, `:::`, multi-line Q/A, `==cloze==`) + FSRS-4.5 scheduling, due queue, Anki TSV export with source anchors                                                                                                                                                                                                                                                 |
| Video shortcuts     | Hold `→` for temporary 3.0x, `←`/`→` ±5s, `J`/`L` ±10s, `K`/Space play-pause, `[`/`]` rate steps, `\` reset, `M` mute, `T` theater                                                                                                                                                                                                                                                     |
| Vault rendering     | Vault-relative raster attachments (`png`/`jpg`/`jpeg`/`webp`/`gif`) are inlined into note previews; no SVG, no path escape, code blocks untouched                                                                                                                                                                                                                                      |
| Chrome MV3 bridge   | Unpacked extension for logged-in/DRM courses: local receiver pairing with live health/auth check, manual capture, pending audio retry, captions, precise lesson titles and global shortcuts (`Alt+Shift+S/R/D`)                                                                                                                                                                        |
| PDF / PPT           | Document reader with page rendering and region excerpts, indexed for knowledge search                                                                                                                                                                                                                                                                                                  |
| Practice            | Mistake evidence chain, frozen paper generation, attempt audit and spaced review (plugin UI redesign is deferred)                                                                                                                                                                                                                                                                      |
| Packaging           | macOS (Apple Silicon, macOS 14+) `.app` (`npm run package:mac`) and `.dmg` + `SHA256SUMS.txt` (`npm run package:mac:dmg`); Windows x64 portable ZIP (`npm run package:win`) plus NSIS installer and `SHA256SUMS-win.txt` when `makensis` is available                                                                                                                                  |

## Quick start

Requirements: **macOS (Apple Silicon, macOS 14+)**, plus Node.js 22.5+ with
`node:sqlite` (Node 26 tested) and npm when running from source. Packaged
`.app` / `.dmg` builds include Electron's embedded Node runtime for MCP and do
not require a host Node.js installation. No account, API key, or optional media
tool is required for the core notes workflow.

```bash
npm install
npm start
```

`npm start` builds the macOS speech helper (when available on macOS), the main
process and renderer, then launches Electron. Optional local tools unlock
additional features and are **not bundled** with StudyDesk:

- `ffmpeg` / `ffprobe` — local video split and audio conversion (macOS:
  Homebrew or manual build; Windows: winget/Scoop or manual ZIP; or point
  StudyDesk at a custom path). GPLv3 builds are never redistributed with
  StudyDesk.
- `whisper-cli` + a whisper.cpp model — local ASR baseline
  (`brew install whisper-cpp` on macOS; Windows: download a `whisper-cli.exe`
  build or use winget/Scoop; then `npm run setup:whisper`). Models are
  downloaded on demand with source/size/SHA-256 validation where a manifest
  entry is configured.
- `pdftoppm` / `pdftotext` (Poppler) — PDF/PPT rendering and text extraction
- `soffice` (LibreOffice) — optional legacy `.ppt` conversion
- `yt-dlp` — optional public video download for background distill

On first launch, paste a course URL into the welcome page. The course login
session is persisted in Electron's `persist:course` partition.

## Platform support

StudyDesk 0.7.8 primarily targets **macOS (Apple Silicon, macOS 14+)**.
End-to-end verification in this release has been performed on **macOS 27.3
(Apple Silicon)**; `LSMinimumSystemVersion` is set to `14.0` and `ocr-macos` is
compiled with `-target arm64-apple-macosx14.0`, while physical verification on
macOS 14/15 remains pending. **Windows x64 packaging** is supported through
`npm run package:win` and the `Build Windows x64` workflow; the Apple Speech
and Vision helpers are macOS-only and are not part of the Windows payload.

| Capability                             | macOS (Apple Silicon, macOS 14+)                                                                                                                                           |
| -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core app, capture, notes, MCP, KB      | Supported (packaged MCP uses bundled Electron `ELECTRON_RUN_AS_NODE=1`, no host Node.js required)                                                                          |
| Local OCR                              | **Apple Vision OCR built in** via `resources/ocr-macos` (compiled for macOS 14+). No API key required; optional `STUDYDESK_OCR_BIN`.                                       |
| System speech transcription            | **macOS SpeechAnalyzer only (macOS 26+)** via `resources/transcribe-macos` (runtime-gated; older macOS falls back cleanly).                                                |
| Local offline transcription            | whisper.cpp (`whisper-cli`) + model, installed on demand (`brew install whisper-cpp`, `npm run setup:whisper`).                                                            |
| Remote transcription / AI / embeddings | Optional OpenAI-compatible endpoints configured by the user; nothing is sent unless enabled.                                                                               |
| Local video split / transcode          | FFmpeg / ffprobe on demand (not bundled; GPLv3 builds are never redistributed).                                                                                            |
| PDF / PPT                              | Poppler on demand; macOS Quick Look cover previews for legacy `.ppt`; LibreOffice optional; `.pptx` pure-Node fallback.                                                    |
| Chrome MV3 extension                   | Manual unpacked load via `chrome://extensions` → Developer mode → Load unpacked → `extension/`. Chrome 116+.                                                               |
| Packaging & signing                    | `npm run package:mac` (`.app`) / `npm run package:mac:dmg` (`.dmg` + `SHA256SUMS.txt`). Bottom-up ad-hoc signed, unnotarized test pkg. Windows x64: `npm run package:win`. |

See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for the license boundary
of every optional external tool.

## Build the macOS `.app` and `.dmg`

```bash
npm run package:mac      # dist-app/StudyDesk.app
npm run package:mac:dmg  # dist-app/StudyDesk.app + StudyDesk-<ver>-macos-arm64.dmg + SHA256SUMS.txt
open dist-app/StudyDesk.app
```

`package:mac` / `package:mac:dmg` run `STUDYDESK_REQUIRE_HELPERS=1 npm run build`
(enforcing `ocr-macos` `minos <= 14.0` and `transcribe-macos` `minos <= 26.0`),
render the canonical Origami Fox SVG into `resources/icons/StudyDesk.icns`, and
assemble `dist-app/StudyDesk.app`:

- Copies the already-installed `node_modules/electron/dist/Electron.app` with
  `cp -R` (no network, symlinks and frameworks preserved).
- Renames `Contents/MacOS/Electron` to `StudyDesk` and patches
  `Contents/Info.plist` (`io.studydesk.desktop`, `LSMinimumSystemVersion = 14.0`,
  version read from `package.json`, icon, microphone/audio capture usage strings).
- Installs `StudyDesk.icns`, removes `default_app.asar`, and copies a clean
  runtime payload into `Contents/Resources/app/` (built `dist/`, `resources/`
  without `.swift` sources or duplicate `.icns`, `extension/`, runtime
  scripts/docs, and only `jpeg-js`, `pngjs`, `ws`).
- Signs every nested helper, framework, helper app, and the outer bundle
  **bottom-up** with `codesign --force --sign -` (never `--deep`; ad-hoc only
  by default — no developer certificate, no notarization, no keychain access).
  Optional `STUDYDESK_SIGN_IDENTITY` + `build/entitlements.mac*.plist` are
  supported when a Developer ID certificate is available.
- Bundles the compiled demo modules (`dist/entities/vpm/demoPack.js` +
  `demoSample.js`) so the packaged app can run `--demo` with a built-in
  synthetic sample — no source tree, test fixtures or `npm` needed.
- Ships `LICENSE`, `THIRD_PARTY_NOTICES.md`, `LICENSES.chromium.html`, and
  `LICENSE.vite.md` in `Contents/Resources/` so third-party notices travel with
  the app.

`dist-app/` is gitignored. Without an Apple Developer ID certificate and
notarization, macOS Gatekeeper will warn on first launch of a downloaded `.dmg`
/ `.app` (internal test build). For public distribution, sign and notarize it
with your own Apple Developer identity.

## Optional AI pre-organize

Open **Settings → AI 模型与蒸馏**, enable the OpenAI-compatible LLM, and fill in
the base URL, model and API key. Settings live in `config.yaml` (default
`~/.studydesk/config.yaml` on macOS/Linux or `%USERPROFILE%\.studydesk\config.yaml`
on Windows, created with `0600` permissions on POSIX; legacy `settings.json` is
migrated) and are never logged or printed. The receiver connection fields
(`receiverUrl` / `receiverToken`) stay in the user-data `config.json` read by
the MCP launcher.

When a distill task has transcripts or a foreground note, StudyDesk can POST
`<baseUrl>/chat/completions` with a 45-second timeout. The system prompt follows
the `video-notes` discipline: honest extraction only, never invent content
outside captured transcripts/notes, preserve `[待证]` for gaps, incorporate the
user's foreground Markdown points, and return clean Markdown.

The result is saved as a **private draft in the app data directory** (not in
the Vault) and marked as AI-organized (`organized_by: "ai-draft"`). Review it in
the queue and explicitly publish/confirm before anything is written to the
Vault as a finished note; existing finished notes are never overwritten
without confirmation, and a collision uses the suffix `-AI预整理`. If the LLM is
not configured, StudyDesk returns a clear message and the zero-key external
Agent MCP path remains available.

## Vault, private store and knowledge base

- **Vault** (default `~/StudyDeskNotes`): only finished notes under
  `notes/<subject>/<course>/`, plus images explicitly referenced by those notes.
  Override with `--vault=<path>`, `STUDYDESK_VAULT`, or `config.json`.
- **Review bundles**: exported ZIPs contain `manifest.json` (field whitelist),
  transcript, scenes, evidence, issues and referenced images. The private
  `foreground_note` is excluded by default; `list_packs` never returns note text.
- **Private store** (`~/Library/Application Support/StudyDesk/store/`):
  `studydesk.db` (SQLite WAL), `assets/<day>/` screenshots and `audio/<day>/`
  audio. Override user data with `STUDYDESK_USER_DATA`.
- **Vault attachments**: when a finished note is previewed, vault-relative
  raster images are inlined as data URLs so figures render without file access.
  Only `png` / `jpg` / `jpeg` / `webp` / `gif` are inlined; `svg`, paths outside
  the Vault and images inside code spans/fences are skipped.
- **Knowledge base**: indexes Vault notes, lesson notes, transcripts and
  PDF/PPT excerpts in SQLite with an FTS5 index. CJK runs are tokenized into
  unigrams/overlapping bigrams/trigrams and ASCII words are indexed as-is;
  leading YAML frontmatter is stripped before chunking. Both the UI search and
  MCP `search_knowledge_base` return clean prose snippets, with `docId` /
  `page` / `anchorSeconds` / `matchedTerms` where applicable. Embeddings are
  optional and use the configured OpenAI-compatible endpoint for hybrid recall.
- **Flashcards**: Markdown in the Vault is the single source of truth
  (`front :: back`, bidirectional `:::` , multi-line question/answer blocks,
  `==cloze==`). FSRS-4.5 scheduling state and the review audit log live in the
  sidecar SQLite DB; due cards can be reviewed in-app or through MCP, and
  exported as Anki TSV.

## MCP and Chrome extension

```bash
npm run mcp        # start the MCP stdio server
npm run mcp:check  # live self-check: 40 tools, packs, pagination, real image
```

The MCP launcher reads `receiverUrl` / `receiverToken` from the local
`config.json` automatically (and re-reads it once when the app restarts on a
new port); client configs never contain a token. `--print-config
[claude|codex|cursor|generic]` emits a ready-to-paste snippet in the client's
format (Codex TOML or `mcpServers` JSON) with an absolute Node path, the data
directory and no token. When the app is not running, `--check` prints a
one-line human hint and exits non-zero; `--demo --check` runs fully offline.

The 40 tools are the 14 VPM-compatible pack tools, the 7 note writeback / task
tools, `search_knowledge_base`, the 4 v0.7.5 learning tools, and the 14
Practice V3 (`practice_*`) tools:

- `get_task_coverage(task_id)` — coverage percentage, covered ranges, uncovered
  `gaps` and suggested backfill ranges for a distill task.
- `get_flashcards_summary(sync?)` — Vault flashcard totals and per-deck due
  counts; `sync: true` re-scans the Vault first.
- `list_due_flashcards(deck?, limit?, include_new?, sync?)` — due cards with
  `front`, `back`, `sourceRelPath`, `sourceLine` and `anchorSeconds` for
  Feynman-style quizzing.
- `export_anki_tsv(deck?, include_source_anchor?)` — import-ready Anki TSV plus
  card count.

New routes that are not mounted (for example in the minimal `--demo` server)
return a structured `{ ok: false, status: 404, code: "FEATURE_ROUTE_UNAVAILABLE" }`
tool error without crashing the stdio process. See
[docs/连接Agent.md](docs/连接Agent.md) and
[docs/笔记写回约定.md](docs/笔记写回约定.md) for client snippets, the VPM
contract and writeback rules.

Packaged app demo (no source tree, npm, or host Node.js required):

```bash
ELECTRON_RUN_AS_NODE=1 \
  /Applications/StudyDesk.app/Contents/MacOS/StudyDesk \
  /Applications/StudyDesk.app/Contents/Resources/app/scripts/mcp.mjs --demo --check
```

When running from a source checkout with Node.js installed, `node scripts/mcp.mjs --demo --check`
works directly. First run copies the embedded synthetic sample into a user-writable demo
store (`~/Library/Application Support/StudyDesk/demo/studydesk` on macOS); it
never writes inside the `.app` bundle. In a source checkout the same command
uses `.demo/studydesk`.

The Chrome MV3 extension lives in `extension/` and connects to the local
receiver (popup **连接配置** → receiver URL + local token → **保存并检测**,
live `/api/health` + `/api/tasks` checks). It pairs with the zero-token MCP
discipline: the token stays in `chrome.storage.local` and is never logged or
put in URLs. Global shortcuts: `Alt+Shift+S` region capture, `Alt+Shift+R`
record, `Alt+Shift+D` auto-distill. Load it unpacked from
`chrome://extensions`; see
[docs/Chrome扩展使用指南.md](docs/Chrome扩展使用指南.md).

## Architecture

```text
src/
  shared/       Typed IPC/API contracts, settings, URL canonicalization
  entities/     Store, cards, transcripts, Vault, VPM packs, image processing
  core/         Microkernel, event bus, route registry, task/annotation/KB stores
  plugins/      web-capture · transcriber · video-distill · vault-mcp · pdf-ppt · practice · flashcards
  main/         Electron lifecycle, PATH enrichment, receiver, packaging helpers
  preload/      Narrow contextBridge API
  renderer/     React UI (presentation and interaction only)
scripts/        Build, icon, macOS packager, MCP launcher, demo pack
extension/      Chrome MV3 bridge
resources/      Welcome page, Origami Fox icon, macOS speech helper source
docs/           Product, architecture, agent connection and writeback guides
tests/          Vitest unit tests and silent Playwright E2E
```

## Scripts

| Command                           | Purpose                                                                                    |
| --------------------------------- | ------------------------------------------------------------------------------------------ |
| `npm start`                       | Build and launch the development app                                                       |
| `npm run build:main`              | Compile main/preload/shared/entities with TypeScript                                       |
| `npm run typecheck`               | Strict TypeScript checks for renderer and main                                             |
| `npm run lint`                    | ESLint                                                                                     |
| `npm run format` / `format:check` | Prettier                                                                                   |
| `npm test`                        | Vitest unit tests                                                                          |
| `npm run e2e`                     | Silent Playwright + Electron end-to-end suite                                              |
| `npm run icon:mac`                | Render the Origami Fox SVG and build `StudyDesk.icns`                                      |
| `npm run package:mac`             | Build (with strict Swift helpers), generate icon and assemble `dist-app/StudyDesk.app`     |
| `npm run package:mac:dmg`         | Build `.app`, create `StudyDesk-<ver>-macos-arm64.dmg` and write `dist-app/SHA256SUMS.txt` |
| `npm run export:public`           | Export a clean whitelisted public source snapshot and run the privacy/red-line scanner     |
| `npm run mcp` / `mcp:check`       | Start / self-check the 40-tool MCP server                                                  |
| `npm run demo:pack`               | Seed an isolated demo store (falls back to built-in synthetic sample)                      |

## Security and privacy

- Local-first: no built-in secrets, accounts or telemetry. API keys are opt-in
  and stored only in the local settings file.
- StudyDesk never reads the macOS Keychain, Chrome cookie databases or `.env`
  files, and never runs `security` or `sudo`.
- Every subprocess and HTTP request has an explicit hard timeout of at most 45
  seconds.
- `package:mac` performs zero network downloads and uses ad-hoc signing only.
- Electron E2E runs silently (`STUDYDESK_E2E_SILENT=1`, hidden window, muted
  speaker output) with isolated temporary data directories.
- Public exports can inject a release-only private vocabulary without adding
  it to git: `STUDYDESK_REDLINE_EXTRA_TERMS` (comma/newline separated) or
  `node scripts/export-public-source.mjs ... --extra-redline-file <path>`.
  Matches fail the export, and violation messages never echo the term.

## Known limitations

- Captured packs contain sampled frames and windowed transcripts, not full
  continuous video or a complete transcript. Manifests and notes must state
  coverage gaps honestly and preserve `[待证]` where material is missing.
- Coverage gap analysis only counts gaps of at least 10 seconds and reports a
  `null` ratio when the course duration is unknown; it never guesses. The
  minimal `--demo` server does not mount `/api/tasks/:id/coverage` or
  `/api/flashcards/*`, so MCP calls to those routes return a structured 404
  error by design.
- Knowledge search uses Node's built-in `node:sqlite` FTS5 when available and
  falls back to keyword scanning otherwise; embeddings remain optional.
- DRM courses cannot play in Electron's bundled Chromium; use the Chrome MV3
  extension in your own browser for those courses.
- The packaged `.app` is ad-hoc signed for local use and is not notarized.
- The Practice plugin's backend exists, but its UI redesign is deferred.

## License

MIT — see [LICENSE](LICENSE).
