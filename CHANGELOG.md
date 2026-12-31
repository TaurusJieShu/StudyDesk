# Changelog

All notable changes to StudyDesk (学习台) are recorded in this file. The
project follows [Semantic Versioning](https://semver.org/) for its release
versions.

## [0.7.11] — 2026-12-31

StudyDesk v0.7.11 adds the unified persistent batch prepare queue, removes the
default frame cap in favor of visual deduplication and video-time rate-scaled
sampling with optional pre-sampling, expands the MCP surface to **56 core tools**
(58 with local frame feedback), adds Bilibili multi-part N:1 shared finished
notes, introduces book-grade Markdown/PDF export, upgrades the gallery and
learning-stage native safe areas, and fixes GitHub Issues
[#26](https://github.com/TaurusJieShu/StudyDesk/issues/26)–[#35](https://github.com/TaurusJieShu/StudyDesk/issues/35).

### Highlights

- **Batch background prepare queue** — persistent unified queue with global
  2 / per-platform 1 downloads, 1 pipelined offline ASR worker, 1 muted
  zero-crosstalk hidden capture worker with foreground same-site yielding, and
  multi-select batch queueing from the Study Desk homepage and distill pool.
- **Unlimited default frames, rate-scaled sampling, and pre-sampling** —
  `max_frames = 0` by default (positive cap enables priority pooling), relying
  on visual deduplication and PiP/subtitle masking; playback-speed-adjusted
  video-time intervals with animated-card settle re-checks; `pre_sample: true`
  samples the first 5% (16–60s) before `continue_capture`.
- **MCP surface upgrade (56 core / 58 with frame feedback)** — adds
  `control_study_player` (±0.15s seek and side-effect-free JPEG grabs with
  optional `append_to_task_id`), guarded `remove_task` with configurable
  retention hours (default 1h, 0 = unlimited), managed `manage_vault` inside
  `notes/`, foreground `auto_capture` + `control_video_distill` / `cancel_task`
  wiring (zero-cookie `yt-dlp`), build fingerprints (`build` / `build_match`)
  on `get_app_status`, folder projection on `list_notes`, and pagination on
  `list_scenes`.
- **Bilibili multi-part N:1 shared notes** — independent per-part preparation
  merged back into one finished note with index-aligned `distill_task_ids` /
  `distill_pack_ids` / `distill_source_urls`, real part titles, and cross-part
  `[P2 04:15]` jumps.
- **Export Markdown / Export PDF** — Markdown export strips internal machine
  frontmatter and copies local `.assets/` images; PDF export uses muted native
  `printToPDF` with book-grade A4 layout, CJK typography, KaTeX, wrapped code,
  repeating table headers, and page numbers.
- **Gallery Agent marks & native safe areas** — distinguishes human vs. AI
  marks with reasons, same-frame jump, and one-click discard hiding; fixes
  narrow-sidebar Toast, floating bar, ZoomHud, and context-menu clipping over
  the native `WebContentsView`.

### Bug Fixes (Closes #26–#35)

- **#26** — Shared 284 visual deduplication and 20–60s slide-aligned audio
  chunking across URL downloads and local video splits.
- **#27** — Structured `APP_UNREACHABLE` MCP bridge errors on host disconnect
  or timeout while keeping `tools/list` offline-safe.
- **#28** — Persisted offline `atempo` 1× normalization in sidecars and exposed
  `playback_rate`, recorded audio duration, and video span in `get_transcript`
  and `coverage_note`.
- **#29** — Attributed `evidence_used` frames to `marked_by = "agent"` so true
  duplicates can be discarded with `duplicate_of`.
- **#30** — Generated zero-privacy `dist/build-info.json`, independent macOS
  `CFBundleVersion` / Windows 4-part versions, and `build` / `build_match` in
  `get_app_status`.
- **#31** — Per-hop `response_format` timeouts (15–300s configurable), format
  caching, per-endpoint serialization, 60s chunk cap, and timeout bisection for
  OpenAI-compatible ASR.
- **#32** — Auto-close capture gate on end/autoplay, active pause and
  idempotent sealing for foreground web distill, `cancel_task` /
  `control_video_distill` stop controls, and safe `v.douyin.com` expansion.
- **#33** — Anchored Douyin `/video/<id>` title and `coverage_note` media
  labels strictly to the active main video container and `videoId`.
- **#34** — Recursive depth-2 bisection (≥15s halves) and one-way local
  fallback (`local-whisper` / `macos-speech`) for remote HTTP 5xx/timeout,
  stable per-`chunkId` failure aggregation, atomic `.wav.meta.json` writes,
  strict half-open leaf bounds on checkpoint resume, and request-keyed
  checkpoint envelopes preserving per-leaf `fallbackEngine` and per-segment
  `source`.
- **#35** — Optional `allow_partial_asr: true` on `write_note` and
  `mark_task_distilled` to unblock completion when partial ASR fails while
  refusing zero-evidence silent tasks.

## [0.7.10] — 2026-12-31

StudyDesk v0.7.10 completes the single-video automated distillation MCP loop
(closing [#23](https://github.com/TaurusJieShu/StudyDesk/issues/23)), slims the
learning-stage right sidebar with a new Finished Notes tab, guarantees note
screenshot insertion with dual-focus shortcuts, restores 1× playback speed
before offline ASR, and hardens security, privacy, and stability across the
whole workbench.

### Single-video distillation MCP loop (#23)

- Added six core MCP tools (`get_app_status`, `start_video_distill`,
  `get_task`, `retry_task`, `cancel_task`, `read_note`), expanding the surface
  to **52 core tools** (54 when local useful-frame sample collection is enabled).
- Covers URL submission, task progress polling, checkpoint/failure retries,
  cancellation, and safe note reading end to end.
- `scripts/mcp.mjs --check` verifies live backend capabilities in real mode
  while keeping offline `--demo --check` registration verification intact.

### Learning stage and companion notes

- Slimmed the learning-stage right sidebar to **Companion | Finished |
  Excerpts** (伴看｜成品｜摘录).
- Added the Finished Notes tab to read previously distilled Markdown notes
  alongside the video, matching lessons and Bilibili parts precisely, with
  timestamp jump links, image lightbox preview, and multi-note switching.
- Fixed screenshot capture dropping cards without inserting them into companion
  notes; added fixed-width direct-insert buttons in the companion bar and
  dual-focus shortcuts (`⌘⇧S` / `Ctrl+Shift+S` to insert directly, `⌘⌥S` /
  `Ctrl+Alt+S` to crop and insert), bringing the shortcut reference to 36
  commands with zero conflicts.

### Offline ASR and distillation reliability

- Restored 2×/3× speed-recorded audio (including constant-speed single
  extension segments) to 1× via `ffmpeg` `atempo` prior to offline ASR.
- Fixed exit audio-tail persistence, cross-checkpoint deduplication, and manual
  frame-mark protection.

### Security, privacy, and stability

- Strictly isolated knowledge bases across upgrades and vault switches, with
  immediate embedding stop support.
- Redacted URL query parameters, OAuth `#access_token` fragments, logs, course
  titles, and Windows paths.
- Prevented duplicate main windows on cold start and added durable offline audio
  transaction persistence with restart catch-up/merge in the Chrome MV3
  extension.
- Hardened PDF/PPT keyboard paging draft safety and zoom anchor math, mistake
  practice V3 blackboard concurrency/overwrite safety/flush-on-leave/resume
  question restoration, flashcard deck switching isolation and incremental sync,
  editor click-column mapping, trailing `【series】` pool grouping, and
  thumbnail cache budget cleanup.

## [0.7.9] — 2026-12-30

StudyDesk v0.7.9 is the first public release with verified macOS and Windows
packages. It expands the local MCP surface to 46 core tools (48 when local
useful-frame sample collection is enabled), strengthens background
distillation, completes the study-desk workflow, adds frame feedback, and
brings a broad interface and Windows polish pass.

### Background distillation

- Resume interrupted distillation from its last checkpoint after closing or
  restarting the app, with one-click continue or finish-preparation actions.
- Replace the hard frame cap with a bounded priority pool that preserves
  coverage across `floor(K/2)` time buckets and adds portrait/landscape
  subtitle-band, danmaku, masked dHash, and non-subtitle structure deltas.
- Add 3× playback-speed debounce and eight quick speed presets that stay in
  sync across course switches.

### Study desk and distillation pool

- Add six local workbench MCP tools for study projects and desk items.
- Backfill real Bilibili and web-course titles asynchronously, including part
  titles; batch imports keep their order.
- Group and collapse queue rows, move multiple selections together, make the
  primary action open the lesson, and support recursive local-folder import
  that preserves directory structure.
- Surface concrete failure reasons with a `yt-dlp` preflight, rename the
  thin-line flask view to “Distillation Pool,” and allow free-form project
  filing and archiving.

### Frame value feedback

- Add minimal gallery/lightbox and multi-select soft marks for useful and
  discarded frames while preserving the original image, with one-step undo.
- Add exact same-image groups to `get_manifest`.
- Keep sample collection off by default; when disabled, `mark_frame_feedback`
  and `get_frame_feedback` are hidden from `tools/list`, so the surface remains
  46 core tools. Enabling collection exposes both for a 48-tool surface and
  supports read-only feedback lookup.

### Practice, settings, and performance

- Fix 15 high-frequency pain points in mistake-practice V3.
- Replace settings navigation with a searchable, grouped left-side layout in
  the style of modern developer tools.
- Add a four-state reference for 34 commands and `⌘⇧D` / `Ctrl+Shift+D`
  background-distillation shortcuts.
- Make the main and settings sidebars smoothly drag-resizable, add a 360px
  thumbnail cache, and reduce scrolling work toward 60fps.
- Allow a user-selected vault directory and fix erroneous vault locking.

### Windows

- Ship a Chinese MUI2-style NSIS installer with custom directory selection,
  desktop and Start-menu shortcuts, an uninstall entry, and launch-on-finish.
- Embed the seven-size origami-fox ICO in both the installer and the EXE PE
  resources.
- Add dynamic Windows title-bar (WCO) clearance, native font and scrollbar
  handling, cross-platform copy, and Node 24 compatibility.

### Distribution

- Publish an ad-hoc signed, unnotarized macOS 14+ arm64 DMG and unsigned
  Windows x64 NSIS/portable test packages. Both platforms show the operating
  system's normal first-launch warning; verify the official release channel and
  `SHA256SUMS` files before running.

## [0.7.8] — 2026-12-27

This is the first release prepared for open-source distribution on **macOS
(Apple Silicon, macOS 14+; verified on macOS 27.3)**. Windows packaging and
adaptation are currently deferred. It keeps the local-first architecture,
26-tool MCP surface, and offline study workflow, and adds macOS DMG packaging,
no-host-Node MCP launch (`ELECTRON_RUN_AS_NODE=1`), and the open-source
governance, privacy, security, and export tooling required for a clean public
source snapshot.

### License

- StudyDesk's own source, documentation, artwork, and bundled `video-notes`
  skill are now licensed under **GNU GPL-3.0-only** (the full GNU GPL v3 text
  is in `LICENSE`). Third-party components keep their original licenses, as
  recorded in `THIRD_PARTY_NOTICES.md`.

### Open-source readiness

- Added `THIRD_PARTY_NOTICES.md` covering Electron/Chromium, the three
  main-process runtime packages (`jpeg-js`, `pngjs`, `ws`), all 46 bundled
  renderer packages, KaTeX fonts under SIL OFL 1.1, the bundled `video-notes`
  skill attribution, and the license boundary for optional external tools
  (FFmpeg/ffprobe, whisper.cpp + OpenAI Whisper models, Poppler, LibreOffice,
  yt-dlp).
- Added `SECURITY.md` (loopback-only receiver, pairing-token storage and
  rotation, WebContentsView sandbox boundaries, vulnerability reporting) and
  `PRIVACY.md` (local storage paths on macOS/Windows, zero telemetry, explicit
  external-endpoint transfers, POSIX `0600` / Windows ACL credential
  protection).
- Added `.github/ISSUE_TEMPLATE/` bug report and configuration templates that
  collect OS, architecture, version, installation method, and redacted
  reproduction steps.
- Added `scripts/export-public-source.mjs`: exports a clean, history-free
  snapshot from a git ref using an explicit include/exclude whitelist, flips
  `private` to `false` only in the exported `package.json`, and runs a
  privacy/red-line scanner (personal paths/hostnames, private CIDR ranges,
  secrets, injected release-only vocabulary, excluded internal directories,
  runtime artifacts, Mach-O binaries) with a machine-readable file list and
  summary.
- Migrated the synthetic `vault-sample` fixtures from the internal evidence
  directory to `tests/fixtures/vault-sample/`; unit and E2E tests no longer
  depend on `docs/evidence/`. Test placeholder home directories were
  anonymized to `/Users/example` and `/home/example`.
- `scripts/compare-transcribers.mjs` now defaults to the synthetic fixture WAV
  (or `--wav <path>`) instead of an internal evidence recording, and writes to
  `dist/transcriber-compare/` by default.

### macOS distribution & no-host-Node MCP

- **macOS 14+ packaging & DMG:** `npm run package:mac` and `npm run package:mac:dmg`
  compile `ocr-macos` with `minos <= 14.0` (`STUDYDESK_REQUIRE_HELPERS=1`),
  gate `transcribe-macos` to macOS 26+ SpeechAnalyzer at runtime, stamp
  `LSMinimumSystemVersion = 14.0`, strip `.swift` sources and duplicate `.icns`,
  bundle `LICENSE`, `LICENSES.chromium.html`, `THIRD_PARTY_NOTICES.md`, and
  `LICENSE.vite.md`, sign Mach-O binaries bottom-up (no `--deep`; ad-hoc
  unnotarized test build by default, optional `STUDYDESK_SIGN_IDENTITY` with
  `build/entitlements.mac*.plist`), and emit a compressed `.dmg` plus
  `SHA256SUMS.txt`.
- **No-host-Node packaged MCP:** packaged builds reuse the bundled Electron
  binary with `ELECTRON_RUN_AS_NODE=1` for both the in-app self-check and
  copied MCP client snippets (`--print-config`), so end users do not need a
  separate Node.js installation. Windows packaging is deferred.
- **26-tool MCP surface:** 14 VPM-compatible pack tools, 7 StudyDesk
  write-back/task tools, 4 learning tools (`get_task_coverage`,
  `get_flashcards_summary`, `list_due_flashcards`, `export_anki_tsv`), and
  `search_knowledge_base`. Zero-token client configuration via
  `scripts/mcp.mjs --print-config`; older or minimal demo backends return a
  structured `FEATURE_ROUTE_UNAVAILABLE` error instead of crashing.
- **Local knowledge base:** SQLite FTS5 with CJK unigram/bigram/trigram
  tokenization and ASCII words, optional OpenAI-compatible embedding hybrid
  recall, and keyword fallback when FTS5 is unavailable.
- **Coverage gap analysis and backfill:** per-task coverage ratio, covered
  ranges, ≥10s gaps with 2s lead-in suggestions, and targeted backfill.
- **Obsidian-native flashcards + FSRS-4.5:** `front :: back`, bidirectional
  `front ::: back`, multi-line Q/A, and `==cloze==` parsing with sidecar
  scheduling and Anki TSV export.
- **Review-bundle privacy:** `foreground_note` and transcript are excluded from
  review ZIPs unless explicitly requested; `list_packs` never returns note
  text; `export_material_pack` uses non-destructive versioned directories.
- **Versioned transcript paging and precise frame selection:** content-addressed
  immutable `segment_id`s, stale-cursor detection, `card_id` / `scene_index`
  tie-breaking, and `record_evidence` frame-time validation.
- **Vault attachment rendering, watch-course shortcuts, and Chrome MV3
  extension pairing** (manual unpacked load; not published to the Chrome Web
  Store).
- **Packaged demo without source or npm:** the packaged app carries a built-in
  synthetic demo sample and seeds it into a user-writable directory on first
  `--demo` run.

### Security and privacy

- Receiver listens on `127.0.0.1` only, enforces origin allow-listing and
  constant-time pairing-token comparison, and caps request payloads and
  concurrency.
- Pairing token is generated from 18 random bytes, stored only in the local
  user-data `config.json` (`0600` on POSIX), never logged, and can be rotated
  from **Settings → 连接 Agent** with immediate hot-swap.
- The embedded course page runs in a sandboxed `WebContentsView` with
  `contextIsolation`, no Node integration, no preload, and an isolated
  `persist:course` session partition.
- Zero telemetry, zero built-in secrets, no Keychain access, no `sudo`, and
  redacted diagnostics.

### Known platform boundaries

- **macOS platform boundaries:** current packaged builds target macOS Apple
  Silicon (`LSMinimumSystemVersion = 14.0`, verified on macOS 27.3; physical
  macOS 14/15 verification pending). Apple Vision OCR requires macOS 14+;
  SpeechAnalyzer transcription requires macOS 26+ (runtime-gated; earlier
  versions fall back to whisper.cpp or OpenAI-compatible ASR). Windows
  packaging and adaptation are deferred.
- **Optional tools are not bundled:** FFmpeg/ffprobe, whisper.cpp and Whisper
  models, Poppler, LibreOffice, and yt-dlp must be installed or configured by
  the user.
- **Chrome extension:** manual unpacked load via `chrome://extensions`
  (Developer mode); not available on the Chrome Web Store. DRM-protected
  courses cannot play in the embedded Chromium view and require the extension
  in your own browser.
- **PDF/PPT:** macOS Quick Look previews are macOS-only; `.pptx` has a pure
  Node text-card fallback; legacy `.ppt` needs LibreOffice.
- **Coverage is sampled:** packs contain sampled frames and windowed audio
  transcripts, not continuous video or a complete transcript.
- **Distribution signing:** local macOS builds use bottom-up ad-hoc signing and
  are unnotarized internal test packages (macOS Gatekeeper will prompt on first
  launch of a downloaded DMG/app); public release builds require an Apple
  Developer ID certificate and notarization.
- **Practice UI redesign** remains deferred; the backend is present.

## [0.7.5] — 2026-12-24

- 26-tool MCP surface (4 learning tools added), multi-client MCP launcher
  (`--print-config`), SQLite FTS5 CJK knowledge search, coverage gap analysis
  and targeted backfill, Obsidian-native flashcards with FSRS-4.5, Vault
  attachment inline rendering, watch-course shortcuts, and Chrome extension
  pairing improvements.

## [0.7.0] — 2026-12-20

- Privacy and reliability hardening: review-bundle field whitelist,
  directory-only `list_packs`, versioned transcript paging, frame-time
  evidence validation, precise frame selection, scoped material export,
  timeline-consistent transcripts, Chrome MV3 hardening, PDF/PPT hardening,
  and packaged demo support without a source tree.

## Earlier versions

- 0.1–0.6: local-first capture store, Vault write-back, VPM-compatible packs,
  web capture, transcription bridges, video distillation, PDF/PPT excerpts,
  and the practice module.
