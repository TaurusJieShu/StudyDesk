# Security Policy

StudyDesk is a local-first desktop application. This document describes its
security model, the boundaries you can rely on, and how to report a
vulnerability responsibly.

## Supported versions

| Version | Supported |
| ------- | --------- |
| 0.7.x   | Yes       |
| < 0.7   | No        |

Security fixes are prepared on the latest 0.7.x release line. Pre-release
builds and local development checkouts are not supported for production use.

## Security model and boundaries

### Local loopback listener only

- The receiver HTTP/WebSocket server binds **`127.0.0.1` only** (default port
  `47821`; if that port is occupied, the app picks a random loopback port and
  writes the actual URL to `config.json`). It never binds `0.0.0.0` or an
  external interface.
- Browser-origin checks allow only: requests without an `Origin` header (local
  tools such as `scripts/mcp.mjs` and tests), `chrome-extension://` origins
  (the bundled Chrome MV3 extension), and `http://127.0.0.1` / `http://localhost`
  origins. Other web origins are rejected.
- HTTP/WS uploads are bounded: a single request is capped at 64 MiB, concurrent
  request memory is budgeted, and oversized payloads are rejected with a clear
  `413` JSON response instead of being buffered without limit.
- `GET /api/health` is the only unauthenticated route. Every other route
  requires the local pairing token (see below).

### Pairing token storage and rotation

- On first launch StudyDesk generates a **pairing token** from 18 random bytes
  (36 lowercase hex characters). It is stored only in
  `<userData>/config.json` — on macOS
  `~/Library/Application Support/StudyDesk/config.json`, on Windows
  `%APPDATA%\StudyDesk\config.json`, on Linux `~/.config/StudyDesk/config.json`.
- On POSIX systems `config.json` is written atomically with `0600` permissions
  (the app's settings directory uses `0700`). On Windows the file inherits the
  current user's NTFS profile ACL from `%APPDATA%`; see [PRIVACY.md](PRIVACY.md)
  for credential-protection details.
- Clients present the token in the `X-Studydesk-Token` request header or as
  `Authorization: Bearer <token>`. The receiver compares tokens with
  `crypto.timingSafeEqual` after length normalization.
- The token is **never** printed to logs, written into MCP client configs, or
  placed in documentation. `scripts/mcp.mjs` reads `config.json` itself and
  passes the token to the MCP child process through an environment variable.
- **Rotation:** open **Settings → 连接 Agent** and choose **轮换本机配对令牌**
  (rotate pairing token). A new 36-hex token is generated, persisted atomically
  with `0600`, and hot-swapped into the running receiver; the old token stops
  working immediately. After rotation, update the Chrome extension's saved
  token and any manually maintained client configuration. Rotation events log
  only a timestamp, never token characters.
- The demo server (`--demo`) is separate: it generates a fresh random token for
  each process and binds a random loopback port; it never reads or writes real
  app data.

### WebContentsView sandboxing and renderer isolation

- The embedded course page runs in its own `WebContentsView` with
  `sandbox: true`, `contextIsolation: true`, `nodeIntegration: false`, an
  isolated persistent session partition (`persist:course`), and no preload
  script. Course pages cannot reach Node.js, Electron APIs, or StudyDesk's
  main-process modules.
- The main application window uses `contextIsolation: true`,
  `nodeIntegration: false`, and a narrow typed `contextBridge` preload
  (`src/preload/app.ts`). The renderer is presentation-only and never receives
  raw Node/Electron APIs, filesystem access, or secrets.
- New-window requests from app windows are denied; external `http(s)` links are
  opened in the system browser instead of inside Electron. The course view only
  navigates its own view to `http(s)` URLs and keeps the app chrome separate.
- Renderer/browser permission requests are allow-listed to the capabilities the
  app actually uses (`fullscreen`, `media`, `mediaKeySystem`, `display-capture`,
  `clipboard-sanitized-write`). Other permissions are denied.
- The renderer never receives `receiverToken` except through explicit pairing
  actions in the main process; logs and error messages are redacted
  (`src/shared/sanitizeError.ts`) so tokens and personal paths do not leak into
  diagnostics.

### Secrets and external endpoints

- StudyDesk ships with **zero built-in secrets, accounts, or telemetry**.
- Optional AI/ASR/embedding endpoints are configured by the user in
  `config.yaml` (`~/.studydesk/config.yaml` on macOS/Linux, `%USERPROFILE%\.studydesk\config.yaml`
  on Windows). API keys live only in that local file (written with `0600` on
  POSIX) and are never logged or included in exports.
- Network requests leave the machine only when the user explicitly configures
  an OpenAI-compatible endpoint, or when the user explicitly runs an optional
  external tool (e.g. `yt-dlp`). Local ASR, OCR, Vault, SQLite search, and MCP
  work offline.
- MCP clients are configured without tokens. The launcher's
  `--read-artifact <id> <sha256>` helper accepts only local loopback responses,
  refuses redirects, validates the artifact ID/hash format, and verifies the
  SHA-256 before writing image bytes.

### External tools

FFmpeg/ffprobe, whisper.cpp, Poppler, LibreOffice, and yt-dlp are optional
external programs that StudyDesk invokes with explicit timeouts. They are not
bundled and run with the privileges of the current user; StudyDesk does not
sandbox them. Only install tools from trusted sources. See
[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for their license boundaries.

## Reporting a vulnerability

Please **do not** open a public issue for a suspected vulnerability or include
exploit details, tokens, personal paths, or private course material in a public
report.

1. Go to the repository's **Security** tab and choose **Report a vulnerability**
   (GitHub private vulnerability reporting / Security Advisory). This keeps the
   report private between you and the maintainers.
2. Include:
   - the StudyDesk version (from `package.json`, **About**, or the installer
     name) and the platform/architecture (e.g. macOS Apple Silicon, Windows 11
     x64);
   - a concise description of the issue and its impact;
   - reproduction steps or a minimal proof of concept using synthetic data;
   - any suggested mitigation or fix.
3. Redact `receiverToken`, API keys, personal paths, hostnames, and real course
   content before submitting. If logs are needed, reproduce with synthetic
   fixtures.

### What to expect

- We aim to acknowledge a report within **3 business days**.
- We will confirm the scope, reproduce the issue, and share a remediation plan
  and coordinated disclosure timeline when the report is valid.
- Please allow reasonable time for a fix and release before public disclosure.
- There is currently no bug bounty program. We are happy to credit reporters in
  the release notes if you wish.

### Out of scope

- Attacks that require local administrator/root privileges or physical access
  to an unlocked machine, or a malicious process already running as the same
  OS user (it can read the same user-data directory).
- Issues in third-party tools (FFmpeg, whisper.cpp, Poppler, LibreOffice,
  yt-dlp), browser extensions, or upstream Electron/Chromium components that
  are not caused by StudyDesk's integration. Report those upstream; we will
  track and update bundled Electron versions as needed.
- Denial of service from intentionally oversized local files where the app
  already documents size limits and fails safely.
- Social engineering, phishing, or attacks against GitHub itself.

## Hardening checklist for users

- Keep StudyDesk and Electron updated; download builds only from the official
  release page and verify published SHA-256 checksums.
- Do not expose the local receiver port through port forwarding, proxies, or
  firewall rules.
- Rotate the pairing token if you suspect it was copied; re-pair the Chrome
  extension afterwards.
- Keep your OS account protected with a screen lock and full-disk encryption,
  and restrict access to `~/Library/Application Support/StudyDesk` (macOS) or
  `%APPDATA%\StudyDesk` (Windows).
