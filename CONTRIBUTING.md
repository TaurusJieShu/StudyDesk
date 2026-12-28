# Contributing to StudyDesk

Thanks for helping improve StudyDesk. This guide covers the architecture, the
frontend/backend boundary, and the non-negotiable security and licensing rules.

## Development setup

```bash
npm install
npm start
```

`npm install` prepares the local Electron binary through `postinstall`; the app
itself needs no API keys or accounts. Optional local tools (`ffmpeg`, `ffprobe`,
`whisper-cli`, `pdftoppm`, `pdftotext`, `yt-dlp`) unlock local video split, ASR
and PDF/PPT excerpts.

Before opening a pull request, run:

```bash
npm run format && npm run typecheck && npm run lint && npm run format:check
npm test
npm run build:main
```

For end-to-end coverage, run the silent Playwright suite:

```bash
npm run e2e
```

E2E launches Electron with `STUDYDESK_E2E_SILENT=1`: the window stays hidden,
speaker output is muted, and every run uses isolated temporary user-data and
vault directories. Never point tests at your real vault or real app data.

## Architecture map

StudyDesk is a local-first Electron app built around a small microkernel
(`src/core/kernel.ts`) and six plugins under `src/plugins/`:

| Plugin          | Responsibility                                                                                |
| --------------- | --------------------------------------------------------------------------------------------- |
| `web-capture`   | Course webview controls, pure-frame capture, Chrome MV3 bridge, annotations                   |
| `transcriber`   | Realtime/offline ASR bridge: whisper.cpp, macOS Speech, OpenAI-compatible transcription       |
| `video-distill` | Local video split, scene-jump/hybrid/interval auto-capture, task queue, optional AI pre-draft |
| `vault-mcp`     | VPM-compatible pack provider, Vault writeback bridge, 22-tool MCP surface                     |
| `pdf-ppt`       | PDF/PPT reading, page rendering and region excerpts                                           |
| `practice`      | Mistake evidence chain, frozen paper generation, attempt audit and spaced review scheduling   |

Core boundaries:

- `src/shared/**` holds the typed IPC/API contracts, DTOs, settings and URL
  canonicalization shared by main, preload and renderer.
- `src/preload/**` exposes a narrow, typed `window.studydesk` bridge via
  `contextBridge`. Keep it minimal; do not expose raw Node or Electron APIs.
- `src/renderer/**` is presentation and interaction only. It must not import
  `src/main/**`, `src/core/**`, `src/plugins/**` or Node built-ins.
- `src/main/**`, `src/core/**`, `src/plugins/**` and `src/entities/**` own the
  private store, Vault writes, receiver HTTP API, MCP bridge and packaging.
- The private capture store (SQLite + screenshots + audio) never enters the
  Vault. The Vault receives finished Markdown notes and the images those notes
  explicitly reference.

## Frontend/backend contract

1. Add or change channels in `src/shared/ipc.ts` and the public API in
   `src/shared/api.ts` first.
2. Implement the main-process handler and the preload method together.
3. Keep renderer state derived from the contract; never reach into main-process
   modules or filesystem paths from the renderer.
4. Preserve existing channels and DTO shapes unless the change is explicitly
   coordinated across both sides.
5. Do not edit `src/renderer/**` and `src/plugins/practice/**` in backend-only
   changes; keep PRs scoped to avoid file overlap.

## Security and environment rules

- **Zero built-in secrets.** Never commit API keys, tokens, cookies, `.env`
  files, user vaults, or generated user data.
- **Do not read sensitive host stores.** The app and tests must never read the
  macOS Keychain, Chrome cookie databases, `.env` files, or run `security` or
  `sudo`.
- **Local-first by default.** External AI/embedding endpoints are opt-in via
  Settings; local ASR and keyword KB search work without any network.
- **Hard timeouts.** Every subprocess and HTTP request must carry an explicit
  timeout of at most 45 seconds.
- **macOS packaging is local and ad-hoc.** `npm run package:mac` must not
  download anything. It assembles from the installed
  `node_modules/electron/dist/Electron.app` and signs only with
  `codesign --force --deep --sign -` (or remains unsigned). Never use developer
  certificates, notarization, or keychain identities.
- **Silent tests.** Electron E2E runs with `STUDYDESK_E2E_SILENT=1`, a hidden
  window, and zero speaker audio.
- **License-compatible dependencies only.** StudyDesk itself is licensed under
  GPL-3.0-only; keep third-party runtime and development dependencies license
  compatible, preserve their notices, and do not copy code with incompatible
  terms.
- **No renderer/backend leakage.** The renderer never receives secrets or
  arbitrary filesystem access; Vault paths are validated before reads/writes.

## Commits and pull requests

- Use Conventional Commits (`feat(...)`, `fix(...)`, `docs(...)`, `test(...)`,
  `chore(...)`).
- Keep changes focused and include tests for behavior changes.
- Run the full gate before committing:

```bash
npm run format && npm run typecheck && npm run lint && npm run format:check && npm test
```

- Do not commit `dist/`, `dist-app/`, `node_modules/`, `.build/`, local
  `.vault/`/`.demo/` directories, or user data. `resources/icons/StudyDesk.icns`
  is generated by `npm run icon:mac` and is intentionally tracked for packaging.

## License

By contributing, you agree that your contributions are licensed under the GNU
General Public License version 3 only (GPL-3.0-only), as stated in `LICENSE`.
