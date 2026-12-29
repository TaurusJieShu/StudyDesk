<p align="center">
  <img src="resources/icons/studydesk-fox.svg" width="76" alt="StudyDesk" />
</p>

<h1 align="center">StudyDesk</h1>

<p align="center">
  <strong>Local-first study workbench for video courses, Markdown notes, and deliberate practice.</strong>
</p>

<p align="center">
  <a href="LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0--only-blue?style=flat-square" alt="License: GPL-3.0-only" /></a>
  <img src="https://img.shields.io/badge/macOS-14%2B%20arm64-black?style=flat-square" alt="macOS 14+ arm64" />
  <img src="https://img.shields.io/badge/Windows-x64-0078D4?style=flat-square" alt="Windows x64" />
  <img src="https://img.shields.io/badge/MCP-46%20core%20tools-6f42c1?style=flat-square" alt="46 core MCP tools" />
</p>

<p align="center"><strong>English</strong> · <a href="./README.zh-CN.md">简体中文</a></p>

StudyDesk (学习台) is a desktop learning workbench for people who learn from
video courses. It combines a course viewing desk, capture and transcription,
background video distillation, an Obsidian-native Markdown vault, a fast
mistake-practice flow, and a local MCP server that external agents can connect
to without API keys.

Everything is local-first: your notes and attachments remain ordinary files in
your own vault, captured material stays in the app data directory, and nothing
is sent anywhere unless you explicitly configure a remote endpoint or invoke an
optional external tool.

Current release: **0.7.9**. See [CHANGELOG.md](CHANGELOG.md) for the full
history.

## What's new in v0.7.9

- **More resilient background distillation** — interrupted jobs resume from
  their last checkpoint, a bounded priority pool balances coverage across the
  video, and eight quick speed presets stay in sync when you switch courses.
- **A stronger study desk** — six new local workbench MCP tools, real page and
  part titles for web courses, ordered batch import, grouped and collapsible
  lists, open-first primary actions, recursive folder import with structure,
  visible failure reasons with `yt-dlp` preflight, and free-form project
  filing and archiving.
- **Frame value feedback loop** — optional, off-by-default soft marks for useful
  and discarded frames keep the original image and support undo; when enabled,
  two additional MCP tools make the 46-tool core surface a 48-tool surface.
- **Mistake practice V3 and a faster interface** — 15 common practice-flow
  fixes, a searchable grouped settings page, a four-state shortcut reference,
  drag-resizable sidebars, a 360px thumbnail cache, smoother 60fps scrolling,
  and a fully user-selected vault directory.
- **A substantially better Windows build** — a Chinese NSIS installer with
  custom location, shortcuts, uninstall entry, and launch-on-finish; the fox
  ICO embedded in the installer and EXE; dynamic Windows title-bar clearance;
  native font and scrollbar handling; and Node 24 compatibility.

## Why StudyDesk

- **Study desk homepage** — see what is waiting to be studied and distilled,
  follow project progress, and avoid distilling the same video twice.
- **Dual-track video study** — study in the built-in course stage or log in with
  the Chrome MV3 extension; capture frames and audio, write foreground notes,
  and let background distillation organize the rest.
- **Plain Markdown vault** — finished notes are normal Markdown with
  vault-relative image attachments, ready for Obsidian and owned entirely by
  you.
- **Fast mistake practice** — quick multiple-choice drills, flexible tags, a
  fullscreen questioning flow, and a blackboard for reviewing batches of
  mistakes side by side.
- **46-tool local MCP server** — connect Claude, Codex, or another external
  agent directly; the server needs no host Node.js when using a packaged build
  and never puts a token in your client configuration.

## Core capabilities

### Study desk homepage

The homepage is the working desk: it lists lessons waiting to be studied and
videos waiting to be distilled, shows progress across study projects, and marks
videos that have already been distilled so the same material is not processed
twice. Finished work flows into the vault; background work flows into the task
queue.

### Dual-track video study and distillation

The built-in course stage and the Chrome MV3 extension support two tracks
deliberately kept apart:

1. **Foreground study** — open a course, crop a key frame, type a one-line
   note, attach recent course audio, and save a clean lesson note into the
   vault.
2. **Background distillation** — split a local video or auto-capture a web
   course, sample pure frames, record rolling audio windows, run local or
   configured ASR, and converge captures into a task queue and VPM-compatible
   material packs.

Video distillation offers six content profiles (slides, talking head, short
action, code demo, long lecture, and audio only), each with tuned
scene/hybrid/interval detection for local and web sources. It supports local
whisper.cpp transcription, optional user-configured OpenAI-compatible ASR,
macOS Vision OCR for on-screen text, and adapters for common information-flow
course platforms.
Optional tools such as FFmpeg, whisper.cpp, Poppler, LibreOffice, and yt-dlp are
never bundled; StudyDesk invokes a user-installed executable when configured.

### Obsidian-native vault

Finished notes are plain Markdown under `notes/<subject>/<course>/`, with
images copied to vault-relative `assets/` directories. Markdown remains the
single source of truth:

- Vault-relative raster images render directly in note previews.
- Flashcard syntax (`front :: back`, bidirectional `:::`, multi-line Q/A, and
  `==cloze==`) is parsed directly from the vault.
- Knowledge search indexes notes, lesson Markdown, transcripts, and PDF/PPT
  excerpts with SQLite FTS5 and CJK-aware tokenization.
- FSRS-4.5 review state lives in a sidecar database; review in-app or export
  Anki TSV with source anchors.

### Fast mistake practice

The practice flow is built for speed: quick multiple-choice sessions, flexible
tags for mistakes, a fullscreen questioning state that keeps you in flow, and a
blackboard where batches of mistakes can be compared and worked through side by
side. Every attempt keeps an evidence chain back to the captured material.

### 46-tool local MCP server

StudyDesk exposes 46 core tools over a zero-token local stdio server:

- 14 VPM-compatible material-pack tools;
- 7 note writeback and task tools;
- `search_knowledge_base`;
- 4 learning tools for task coverage, flashcard summaries, due cards, and Anki
  export;
- 14 `practice_*` tools for practice ingestion, papers, grading, issues, and
  blackboard batches;
- 6 local workbench tools for study projects and desk items.

When **Settings → Local useful-frame sample library → Collect useful-frame
samples** is enabled, two additional tools (`mark_frame_feedback` and
`get_frame_feedback`) appear, bringing the surface to 48 tools. When the
setting is off, those tools are hidden from `tools/list`.

The launcher reads the receiver URL and pairing token from local
`config.json`, so client configuration snippets never contain a secret. A
packaged app uses its bundled Electron binary with `ELECTRON_RUN_AS_NODE=1`
and requires no host Node.js.

## Download and install

Packaged builds are currently **unsigned test packages**. Your operating system
will show a warning on first launch; verify that you obtained the package from
the project's official release channel before choosing to run it.

### macOS 14+ (Apple Silicon)

macOS packages are ad-hoc signed and not notarized. Download the DMG from the
official release channel, drag `StudyDesk.app` into Applications, and confirm
the Gatekeeper prompt after verifying the package source.

### Windows x64

Windows builds are produced as a portable ZIP and, when NSIS is available, an
installer. The packages are not code-signed, so Windows SmartScreen may prompt
on first launch; verify the source and `SHA256SUMS-win.txt` before running.

### Build from source

Requirements: Node.js 22.5+ with `node:sqlite` (Node 26 tested) and npm. A host
Node.js installation is not required by packaged builds.

```bash
npm install
npm start
```

Create a macOS app or DMG:

```bash
npm run package:mac
npm run package:mac:dmg
```

Create a Windows package:

```bash
npm run package:win
```

## MCP quick start

```bash
npm run mcp        # start the 46-core-tool MCP stdio server
npm run mcp:check  # live self-check without printing secrets
```

Print a ready-to-paste client configuration:

```bash
node scripts/mcp.mjs --print-config claude
node scripts/mcp.mjs --print-config codex
node scripts/mcp.mjs --print-config cursor
node scripts/mcp.mjs --print-config generic
```

See [docs/连接Agent.md](docs/连接Agent.md) for client snippets and
[docs/笔记写回约定.md](docs/笔记写回约定.md) for the writeback contract.

## Chrome extension

The MV3 extension in `extension/` is for courses that require your browser's
own login session. Load it unpacked from `chrome://extensions` (Developer mode
→ Load unpacked), pair it with the local receiver in the popup connection
panel, and use the global capture shortcuts. The token stays in extension-local
storage and is never placed in a URL. See
[docs/Chrome扩展使用指南.md](docs/Chrome扩展使用指南.md).

## Privacy

- No accounts, telemetry, analytics, crash reporting, or automatic update
  checks.
- User data lives in local SQLite, the vault folder, and local configuration
  files.
- Data leaves the machine only when you explicitly enable an
  OpenAI-compatible endpoint or invoke an optional external tool.
- API keys stay in local configuration and are never logged, exported, or sent
  anywhere except to the endpoint you configured.
- StudyDesk never reads the macOS Keychain, Chrome cookie databases, or `.env`
  files, and never runs `security` or `sudo`.

See [PRIVACY.md](PRIVACY.md) for storage locations and [SECURITY.md](SECURITY.md)
for vulnerability reporting.

## Development quality gates

```bash
npm run typecheck
npx tsc -p tsconfig.main.json --noEmit
npm run lint
npm run format:check
npm test
```

The unit suite includes privacy/red-line export checks that build a clean
whitelisted snapshot and verify that no personal paths, private addresses,
credentials, or internal evidence files are present.

## Project layout

```text
src/
  shared/       Typed IPC/API contracts, settings, URL canonicalization
  entities/     Store, cards, transcripts, vault, VPM packs, image processing
  core/         Microkernel, event bus, route registry, task/annotation/KB stores
  plugins/      web-capture · transcriber · video-distill · vault-mcp · pdf-ppt · practice · flashcards
  main/         Electron lifecycle, receiver, MCP runtime, packaging helpers
  preload/      Narrow contextBridge API
  renderer/     React UI (presentation and interaction only)
scripts/        Build, icons, packaging, MCP launcher, demo pack, public export
extension/      Chrome MV3 bridge
resources/      Welcome page, Origami Fox icon, macOS helper sources
docs/           Agent connection, writeback, Chrome extension, Windows guides
tests/          Vitest unit tests and silent Playwright end-to-end tests
```

## Third-party notices

Electron, Chromium, runtime packages, bundled renderer packages, KaTeX fonts,
and optional external tools keep their own licenses. The complete inventory and
license boundaries are in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
StudyDesk does not change the license of any third-party component.

## License

StudyDesk's own source code, documentation, artwork, and bundled `video-notes`
skill are licensed under **GNU GPL-3.0-only**. The full license text is in
[LICENSE](LICENSE). Third-party components remain under their original
licenses as described in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
