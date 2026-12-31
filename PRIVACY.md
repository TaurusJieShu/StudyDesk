# Privacy Policy

StudyDesk (学习台) is a **local-first** desktop study workbench. Your course
material, notes, transcripts, screenshots, audio, and settings stay on your
computer. This document explains exactly what is stored, where it lives, and
when (if ever) data leaves your machine.

Last updated: 2026-12-31 (StudyDesk 0.7.11).

## Summary

- **No accounts, no telemetry, no analytics, no crash reporting, no automatic
  update checks.** StudyDesk does not contact any StudyDesk-operated server.
- All user data is stored locally in SQLite, the Vault folder, and local
  configuration files.
- Data leaves the machine **only** when you explicitly configure an
  OpenAI-compatible endpoint (AI pre-organize, remote ASR, embeddings) or when
  you explicitly run an optional external tool such as `yt-dlp`.
- You can delete all StudyDesk data by removing the directories listed below;
  uninstalling the app does not delete your Vault or user data.

## Where your data is stored

### Application data directory (`<userData>`)

| Platform              | Default `<userData>` path                                               |
| --------------------- | ----------------------------------------------------------------------- |
| macOS (Apple Silicon) | `~/Library/Application Support/StudyDesk`                               |
| Windows 11 x64        | `%APPDATA%\StudyDesk` (e.g. `C:\Users\<you>\AppData\Roaming\StudyDesk`) |
| Linux                 | `~/.config/StudyDesk`                                                   |

You can override it with the `STUDYDESK_USER_DATA` environment variable.
Inside `<userData>`:

- `store/studydesk.db` — the private SQLite database (WAL mode) holding captured
  cards, transcripts, tasks, evidence/issues, pipeline state, flashcard
  scheduling (FSRS-4.5), and the knowledge-base FTS index.
- `store/assets/<day>/` — captured course frames/screenshots (PNG/JPEG).
- `store/audio/<day>/` — captured or imported audio (WAV/other supported
  formats) used for transcription.
- `exports/` — optional material-pack exports you create, including
  `session.json`, `transcript.md`, `prompt.md`, and copied images.
- `drafts/` (or database records) — optional AI pre-organize drafts; drafts stay
  private until you explicitly publish them to the Vault.
- `config.json` — the local receiver URL and pairing token read by
  `scripts/mcp.mjs`.
- `studydesk.log` — local diagnostic log (event types and redacted metadata;
  tokens and API keys are never written).
- `Partitions/persist-course/` — the Electron session partition used by the
  embedded course view. It stores **course website login cookies and cache**
  locally so you stay logged in, in the same way a browser profile does.
- `demo/` — when running the packaged app's `--demo` mode, the synthetic demo
  store and vault copied here (never mixed with real data).

### Vault (finished notes)

- Default: `~/StudyDeskNotes` (macOS/Linux) or
  `C:\Users\<you>\StudyDeskNotes` (Windows).
- Override with `--vault=<path>`, the `STUDYDESK_VAULT` environment variable, or
  `vaultPath` in `config.yaml`.
- Contains only finished Markdown notes under `notes/<subject>/<course>/` plus
  the images those notes explicitly reference. The private capture store is
  never copied into the Vault.
- If you point the Vault at an Obsidian vault or a synced folder (iCloud,
  OneDrive, etc.), that folder's own sync/privacy rules apply to the notes and
  images you place there.

### User settings (`config.yaml`)

- Default: `~/.studydesk/config.yaml` (macOS/Linux) or
  `%USERPROFILE%\.studydesk\config.yaml` (Windows).
- Override the config directory with `STUDYDESK_CONFIG_DIR`.
- Holds optional AI/ASR/embedding endpoint settings (base URL, model name, API
  key), UI preferences, Vault path, and capture/transcription options.
- API keys are stored only in this local file. They are never logged, included
  in exports, or sent anywhere except as the `Authorization` header to the
  endpoint you configured.
- Legacy `settings.json` (in `<userData>`) is migrated automatically.

### Environment overrides

| Variable                | Purpose                                                    |
| ----------------------- | ---------------------------------------------------------- |
| `STUDYDESK_USER_DATA`   | Override `<userData>` (store, exports, logs, session data) |
| `STUDYDESK_VAULT`       | Override the Vault path                                    |
| `STUDYDESK_CONFIG_DIR`  | Override the `config.yaml` directory                       |
| `STUDYDESK_DEMO_DIR`    | Override the isolated `--demo` directory                   |
| `STUDYDESK_WHISPER_CLI` | Path to a user-installed `whisper-cli` binary              |
| `STUDYDESK_OCR_BIN`     | Path to an optional user-supplied OCR binary               |

## Zero telemetry

- StudyDesk has **no analytics, crash-reporting, usage-tracking, advertising,
  or update-check code**. It does not generate a device ID or installation ID.
- The only network listeners are local loopback sockets (`127.0.0.1`) for the
  in-app receiver and the optional `--demo` server.
- MCP and Chrome-extension traffic stays on `127.0.0.1`.
- The optional MCP `--read-artifact` helper reads only from the local loopback
  receiver.

## When data can leave your machine

Nothing is sent anywhere by default. Data is transmitted **only** in the
following cases, all initiated by you:

1. **OpenAI-compatible AI pre-organize** — if you enable an LLM endpoint in
   **Settings → AI 模型与蒸馏**, StudyDesk sends the relevant lesson material
   (captured transcript text, your foreground note, and prompt instructions) to
   the base URL you configured to generate a **private draft**. No draft is
   written to the Vault until you review and confirm it.
2. **OpenAI-compatible remote ASR** — if you select a remote transcription
   endpoint, the captured **audio** for that lesson is sent to the endpoint you
   configured for transcription.
3. **OpenAI-compatible embeddings** — if you enable embedding-based hybrid
   knowledge search, StudyDesk sends text chunks from your Vault notes,
   transcripts, and excerpts to the configured embedding endpoint.
4. **Optional external tools** — if you install and run `yt-dlp`, it contacts
   the public video site you specify. FFmpeg, whisper.cpp, Poppler, and
   LibreOffice operate on local files only (unless you pass a remote input
   yourself).
5. **Opening external links** — clicking an `http(s)` link in the app opens it
   in your default browser; that browser's privacy policy applies.

StudyDesk does not proxy, log, or retain data sent to endpoints you configure.
Please review the privacy policy of whichever AI/ASR/embedding provider you
choose.

## Credential and file-permission protection

- **POSIX (macOS/Linux):** `config.json` (receiver pairing token) and
  `config.yaml` (including any API keys) are written atomically with `0600`
  permissions; the `~/.studydesk` config directory uses `0700`. Captured
  database rows and temp files also use `0600` where the OS supports it.
- **Windows:** NTFS ACLs govern access. Credential files live under the current
  user's `%APPDATA%\StudyDesk` and `%USERPROFILE%\.studydesk`, which inherit the
  user-profile ACL (current user, SYSTEM, and Administrators). StudyDesk never
  shares these files across users or machines. If you need stricter isolation,
  run StudyDesk under a dedicated Windows account or tighten the folder ACL
  with `icacls`.
- Pairing tokens are 36 random hex characters, compared in constant time, and
  can be rotated at any time from **Settings → 连接 Agent**.
- Diagnostics and error messages redact tokens, API keys, and personal absolute
  paths before being shown or logged.

## Data retention and deletion

StudyDesk keeps data until you delete it. To remove everything:

1. Quit StudyDesk.
2. Delete `<userData>` (`~/Library/Application Support/StudyDesk` on macOS,
   `%APPDATA%\StudyDesk` on Windows, `~/.config/StudyDesk` on Linux).
3. Delete `~/.studydesk` (or `%USERPROFILE%\.studydesk` on Windows) if you want
   to remove settings and API keys.
4. Delete your Vault folder (`~/StudyDeskNotes` or your configured path) if you
   also want to remove finished notes. Back up anything you want to keep first.

Uninstalling the app leaves your Vault and user data in place by design.
Deleting a capture task or note in the app removes it from the local store; any
copies you exported or synced elsewhere are outside StudyDesk's control.

## Children and sensitive data

StudyDesk is a general-purpose study tool and does not knowingly collect
personal information from anyone, including children. Because the app is
local-first, you control what course material you capture. Avoid capturing
content you are not authorized to record, and follow your institution's and
course platform's terms.

## Changes to this policy

Material changes will be recorded in [CHANGELOG.md](CHANGELOG.md) and reflected
in this file. Because StudyDesk has no telemetry or accounts, this policy
describes software behavior rather than data collection by a company.

## Contact

For privacy questions that do not contain sensitive data, open a GitHub issue.
For security vulnerabilities, follow [SECURITY.md](SECURITY.md).
