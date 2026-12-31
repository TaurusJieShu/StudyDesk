#!/usr/bin/env node
/**
 * Exports a clean, history-free public open-source snapshot of StudyDesk from
 * a git ref (default: HEAD) or the current working tree (--worktree), using an
 * explicit include/exclude whitelist and an automated privacy/red-line scanner.
 *
 * Usage:
 *   node scripts/export-public-source.mjs --out /tmp/studydesk-public [--ref HEAD] [--json]
 *   node scripts/export-public-source.mjs --worktree --out /tmp/studydesk-public [--json]
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..');

const ROOT_WHITELIST = new Set([
  '.gitignore',
  '.prettierignore',
  '.prettierrc',
  'CHANGELOG.md',
  'CONTRIBUTING.md',
  'LICENSE',
  'PRIVACY.md',
  'README.md',
  'README.zh-CN.md',
  'SECURITY.md',
  'THIRD_PARTY_NOTICES.md',
  'eslint.config.mjs',
  'package-lock.json',
  'package.json',
  'playwright.config.ts',
  'tsconfig.json',
  'tsconfig.main.json',
  'vite.config.ts',
  'vitest.config.ts'
]);

const DOCS_WHITELIST = new Set([
  'docs/Chrome扩展使用指南.md',
  'docs/Windows安装与使用指南.md',
  'docs/笔记写回约定.md',
  'docs/连接Agent.md'
]);

const BUILD_WHITELIST = new Set([
  'build/entitlements.mac.inherit.plist',
  'build/entitlements.mac.plist'
]);

const ALLOWED_DIR_PREFIXES = ['.github/', 'extension/', 'resources/', 'scripts/', 'src/', 'tests/'];

const EXCLUDED_EXACT = new Set([
  'report.md',
  'asr-format-cache.json',
  'electron-builder.win.json',
  'resources/ocr-macos',
  'resources/transcribe-macos'
]);

const EXCLUDED_PREFIXES = [
  '.build/',
  '.demo/',
  '.git/',
  '.npm-cache/',
  'dist/',
  'dist-app/',
  'docs/evidence/',
  'docs/handoff/',
  'node_modules/',
  'out/',
  'playwright-report/',
  'test-results/',
  'tests/fixtures/tmp/'
];

const MACH_O_MAGICS = new Set([
  0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca
]);

// Only these reviewed binary assets are permitted in a public snapshot.
const APPROVED_BINARY_PATHS = new Set([
  'resources/icons/StudyDesk.icns',
  'resources/icons/StudyDesk.ico',
  'resources/icons/StudyDesk-256.png',
  'tests/fixtures/course-fixture.mp4',
  ...['concept-4', 'concept-18', 'derivation-6', 'derivation-17'].map(
    (name) => `tests/fixtures/single-distill/${name}.png`
  ),
  ...[16, 32, 48, 128].map((size) => `extension/icons/icon${size}.png`),
  ...['20261224-224421-092f', '20261224-224420-2e9c', '20261224-224421-b13e'].map(
    (name) => `tests/fixtures/vault-sample/assets/2026-12-24/${name}.png`
  ),
  'tests/fixtures/vault-sample/audio/2026-12-24/20261224-224421-092f.wav'
]);
const BINARY_EXTENSIONS = new Set(
  '.png .jpg .jpeg .webp .gif .icns .ico .svgz .mov .mp4 .mkv .avi .webm .wav .mp3 .m4a .aac .flac .ogg .zip .tar .gz .bz2 .xz .7z .rar .dmg .pkg .exe .dll .so .dylib .bin .pdf .woff .woff2 .ttf .otf'.split(
    ' '
  )
);

// Never export mutable databases, logs, local secrets, or private evidence.
const FORBIDDEN_ARTIFACT_EXTENSIONS = new Set([
  '.db',
  '.sqlite',
  '.sqlite3',
  '.wal',
  '.shm',
  '.log'
]);
const FORBIDDEN_ARTIFACT_SUFFIXES = ['-wal', '-shm', '-journal'];
const FORBIDDEN_ARTIFACT_BASENAMES = new Set(['.env', 'config.yaml']);

export function normalizeRepoRelPath(relPath) {
  return String(relPath ?? '')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+/, '');
}

export function isForbiddenArtifactPath(rawRelPath) {
  const rel = normalizeRepoRelPath(rawRelPath);
  const base = path.posix.basename(rel).toLowerCase();
  if (rel.toLowerCase().split('/').includes('frame-feedback')) return true;
  if (base === 'dataset.jsonl' || base === 'summary.json') return true;
  if (FORBIDDEN_ARTIFACT_BASENAMES.has(base)) return true;
  if (base.startsWith('.env.')) return true;
  if (FORBIDDEN_ARTIFACT_SUFFIXES.some((suffix) => base.endsWith(suffix))) return true;
  return FORBIDDEN_ARTIFACT_EXTENSIONS.has(path.posix.extname(base));
}

export function isWhitelistedPublicPath(rawRelPath) {
  const rel = normalizeRepoRelPath(rawRelPath);
  if (!rel || rel.endsWith('/')) return false;
  const segments = rel.split('/');
  if (segments.some((seg) => seg === '.DS_Store' || seg === '..' || seg === '')) return false;
  if (EXCLUDED_EXACT.has(rel)) return false;
  if (EXCLUDED_PREFIXES.some((prefix) => rel.startsWith(prefix))) return false;
  if (isForbiddenArtifactPath(rel)) return false;
  if (BINARY_EXTENSIONS.has(path.extname(rel).toLowerCase()) && !APPROVED_BINARY_PATHS.has(rel))
    return false;

  if (ROOT_WHITELIST.has(rel)) return true;
  if (DOCS_WHITELIST.has(rel)) return true;
  if (BUILD_WHITELIST.has(rel)) return true;
  if (ALLOWED_DIR_PREFIXES.some((prefix) => rel.startsWith(prefix))) return true;
  return false;
}

export function isMachOBinaryFile(filePath) {
  let fd;
  try {
    const stat = fs.lstatSync(filePath);
    if (!stat.isFile() || stat.size < 4) return false;
    fd = fs.openSync(filePath, 'r');
    const header = Buffer.alloc(4);
    fs.readSync(fd, header, 0, 4, 0);
    return MACH_O_MAGICS.has(header.readUInt32BE(0));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

const MIN_EXTRA_REDLINE_TERM_LENGTH = 3;

/** True for NUL, other C0 controls, and DEL (never valid in a private term). */
export function hasControlCharacters(value) {
  for (let i = 0; i < String(value).length; i += 1) {
    const code = String(value).charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}

/** Split comma/newline separated release-only terms, trimming and de-duplicating. */
export function parseExtraRedlineTerms(raw) {
  const terms = [];
  const seen = new Set();
  for (const piece of String(raw ?? '').split(/[\r\n,]+/)) {
    const term = piece.trim();
    if (term.length < MIN_EXTRA_REDLINE_TERM_LENGTH) continue;
    if (hasControlCharacters(term)) continue;
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    terms.push(term);
  }
  return terms;
}

export function readExtraRedlineTermsFile(filePath, deps = {}) {
  const readFileSync = deps.readFileSync ?? fs.readFileSync;
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error('--extra-redline-file requires a non-empty path');
  }
  const resolved = path.resolve(filePath.trim());
  let text;
  try {
    text = readFileSync(resolved, 'utf8');
  } catch (error) {
    throw new Error(
      `Cannot read --extra-redline-file ${resolved}: ${error instanceof Error ? error.message : String(error)}`
    );
  }
  const terms = parseExtraRedlineTerms(text);
  if (terms.length === 0) {
    throw new Error(
      `--extra-redline-file ${resolved} contains no usable terms (minimum length ${MIN_EXTRA_REDLINE_TERM_LENGTH})`
    );
  }
  return terms;
}

/**
 * Resolve the release-only private vocabulary from the environment, a local
 * file, and explicit API terms. Terms are never logged or echoed in results.
 */
export function resolveExtraRedlineTerms(options = {}) {
  const env = options.env ?? process.env;
  const terms = [
    ...parseExtraRedlineTerms(env.STUDYDESK_REDLINE_EXTRA_TERMS ?? ''),
    ...(options.extraRedlineFile ? readExtraRedlineTermsFile(options.extraRedlineFile) : []),
    ...(Array.isArray(options.extraTerms) ? options.extraTerms : [])
  ];
  return parseExtraRedlineTerms(terms.join('\n'));
}

export function buildRedlineRules(options = {}) {
  const extraTerms = parseExtraRedlineTerms(
    (Array.isArray(options.extraTerms) ? options.extraTerms : []).join('\n')
  );
  // Escape regex metacharacters only (a `\b` in the template stays a word
  // boundary; digits and hyphens are legitimate literal content).
  const escapeLiteral = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  // This scanner's own source names its generic default directory. Release
  // vocabularies may include that name, so mask it here with neutral breaks
  // instead of exempting the file (real-path and injected-term rules still
  // catch any other occurrence). A context-word split stays portable to
  // Windows ESM and never weakens the scan of exported source.
  const vaultName = ['StudyDesk', 'Vault'].join('');
  const vaultNamePattern = vaultName.split('').join('[\'"]?');

  const rules = [
    {
      id: 'personal-home-path',
      regex:
        /(?:\/Users\/|\/home\/)(?!(?:example|you|me|fictional|x)(?:\/|\b))(?=[A-Za-z])[^/\s'"`<>]+((?:\/)[^\s'"`<>]*|(?=$|[\s'"`<>]))/
    },
    {
      id: 'windows-home-path',
      regex: /C:\\Users\\(?!(?:example|you|\$|<)(?:\\|\b))[^\\\s'"`<>]+\\/i
    },
    {
      id: 'real-vault-path',
      regex: new RegExp(
        `(?:\\/Users\\/|\\/home\\/|C:\\\\Users\\\\)(?!(?:example|you|me|fictional|x)(?:[/\\\\]|\\b))[^/\\\\\\s'"\`<>]+[/\\\\]${vaultNamePattern}(?:[/\\\\]|\\b)`,
        'i'
      )
    },
    { id: 'local-hostname', regex: /(?:@|https?:\/\/)[a-z0-9][a-z0-9-]*\.local\b/i },
    // Tailscale CGNAT (the shared address space / 10) is private infrastructure; reject it
    // together with RFC1918 while allowing loopback and RFC5737 doc ranges.
    // The second octet spans 64-127; escaped dots keep this source non-literal.
    {
      id: 'private-cgnat-ip',
      regex: new RegExp(
        `\\b${[1, 0, 0].join('')}\\.(?:6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\.\\d{1,3}\\.\\d{1,3}(?!\\d)`
      )
    },
    { id: 'private-rfc1918-ip', regex: /\b192\.168\.\d{1,3}\.\d{1,3}(?!\d)/ },
    { id: 'private-rfc1918-ip', regex: /\b10\.\d{1,3}\.\d{1,3}\.\d{1,3}(?!\d)/ },
    {
      id: 'private-rfc1918-ip',
      regex: /\b172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}(?!\d)/
    },
    {
      id: 'personal-watch-history',
      regex:
        /https?:\/\/[^\s'"`]*(?:bilibili\.com\/(?:feed\/history|history)|youtube\.com\/feed\/history|myactivity\.google\.com)/i
    },
    {
      id: 'internal-directory',
      regex: /(?:\/tmp\/|[A-Z]:\\Temp\\)[^\s'"`]+[/\\](?:evidence|handoff|\.studydesk)[/\\]/i
    },
    { id: 'private-key-material', regex: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
    {
      id: 'hardcoded-token-like',
      regex: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/
    },
    {
      id: 'hardcoded-bearer-token',
      regex: /\bBearer\s+(?!<|\$\{|EXAMPLE\b|example\b)[A-Za-z0-9._~+/=-]{20,}/
    }
  ];
  // Release machines inject private vocabulary via STUDYDESK_REDLINE_EXTRA_TERMS
  // or --extra-redline-file. The term itself is never echoed in a violation.
  for (const term of extraTerms) {
    rules.push({
      id: 'injected-private-term',
      regex: new RegExp(escapeLiteral(term), 'i')
    });
  }
  return rules;
}

function walkFiles(rootDir, baseDir = rootDir, acc = []) {
  for (const entry of fs.readdirSync(baseDir, { withFileTypes: true })) {
    const abs = path.join(baseDir, entry.name);
    if (entry.isSymbolicLink()) {
      acc.push(normalizeRepoRelPath(path.relative(rootDir, abs)));
      continue;
    }
    if (entry.isDirectory()) {
      walkFiles(rootDir, abs, acc);
    } else if (entry.isFile()) {
      acc.push(normalizeRepoRelPath(path.relative(rootDir, abs)));
    }
  }
  return acc;
}

function listGitRefFiles(repoRoot, ref) {
  const out = execFileSync('git', ['-C', repoRoot, 'ls-tree', '-r', '-z', '--name-only', ref], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
    timeout: 30_000,
    windowsHide: true
  });
  return out
    .split('\0')
    .map((item) => normalizeRepoRelPath(item))
    .filter(Boolean);
}

function readGitRefBlob(repoRoot, ref, relPath) {
  return execFileSync('git', ['-C', repoRoot, 'show', `${ref}:${relPath}`], {
    maxBuffer: 64 * 1024 * 1024,
    timeout: 30_000,
    windowsHide: true
  });
}

function listWorktreeFiles(repoRoot) {
  const results = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = normalizeRepoRelPath(path.relative(repoRoot, abs));
      if (
        entry.isDirectory() &&
        EXCLUDED_PREFIXES.some((prefix) => `${rel}/` === prefix || rel.startsWith(prefix))
      ) {
        continue;
      }
      if (entry.isDirectory()) {
        walk(abs);
      } else if (entry.isFile()) {
        results.push(rel);
      }
    }
  };
  walk(repoRoot);
  return results.sort();
}

export function scanExportedTree(outDir, options = {}) {
  const root = path.resolve(outDir);
  const files = walkFiles(root).sort();
  const violations = [];
  const extraTerms = resolveExtraRedlineTerms(options);
  const rules = buildRedlineRules({ extraTerms });

  for (const rel of files) {
    const abs = path.join(root, rel);
    if (isForbiddenArtifactPath(rel)) {
      violations.push({
        file: rel,
        rule: 'forbidden-artifact-path',
        detail: `Forbidden database/log/env/config artifact exported: ${rel}`
      });
      continue;
    }
    if (!isWhitelistedPublicPath(rel)) {
      violations.push({
        file: rel,
        rule: 'non-whitelisted-path',
        detail: `Excluded path exported: ${rel}`
      });
      continue;
    }
    const stat = fs.lstatSync(abs);
    if (stat.isSymbolicLink()) {
      violations.push({
        file: rel,
        rule: 'symlink-disallowed',
        detail: `Symlink not allowed: ${rel}`
      });
      continue;
    }
    if (isMachOBinaryFile(abs)) {
      violations.push({
        file: rel,
        rule: 'mach-o-binary',
        detail: `Compiled Mach-O binary found: ${rel}`
      });
      continue;
    }
    let buf;
    try {
      buf = fs.readFileSync(abs);
    } catch (error) {
      violations.push({
        file: rel,
        rule: 'read-error',
        detail: error instanceof Error ? error.message : String(error)
      });
      continue;
    }
    // Every exported file is scanned byte-by-byte, including approved binary
    // assets: strip NULs so text embedded in images/videos is still inspected.
    const text = buf.includes(0) ? buf.toString('latin1').replace(/\0/g, '') : buf.toString('utf8');
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i += 1) {
      // Report every rule a line trips: a leaked path can also contain a
      // release-injected private term, and both facts matter to the reviewer.
      for (const rule of rules) {
        if (rule.regex.test(lines[i])) {
          violations.push({
            file: rel,
            line: i + 1,
            rule: rule.id,
            detail: `Matched red-line rule ${rule.id} at ${rel}:${i + 1}`
          });
        }
      }
    }
  }

  const pkgPath = path.join(root, 'package.json');
  if (!fs.existsSync(pkgPath)) {
    violations.push({
      file: 'package.json',
      rule: 'missing-package-json',
      detail: 'Missing package.json'
    });
  } else {
    try {
      const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
      if (pkg.private !== false) {
        violations.push({
          file: 'package.json',
          rule: 'package-still-private',
          detail: `Expected exported package.json private=false, got ${String(pkg.private)}`
        });
      }
    } catch (error) {
      violations.push({
        file: 'package.json',
        rule: 'invalid-package-json',
        detail: error instanceof Error ? error.message : String(error)
      });
    }
  }

  const requiredDocs = [
    'LICENSE',
    'README.md',
    'CONTRIBUTING.md',
    'THIRD_PARTY_NOTICES.md',
    'SECURITY.md',
    'PRIVACY.md',
    'CHANGELOG.md'
  ];
  for (const required of requiredDocs) {
    if (!fs.existsSync(path.join(root, required))) {
      violations.push({
        file: required,
        rule: 'missing-required-file',
        detail: `Missing required open-source file: ${required}`
      });
    }
  }

  return { ok: violations.length === 0, fileCount: files.length, files, violations };
}

export function exportPublicSource(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? REPO_ROOT);
  const mode = options.mode === 'worktree' ? 'worktree' : 'git-ref';
  const ref = options.ref ?? 'HEAD';
  if (!options.outDir) {
    throw new Error('exportPublicSource requires --out <dir> (outDir)');
  }
  const outDir = path.resolve(options.outDir);
  // Validate release-only vocabulary before writing the snapshot.
  const extraTerms = resolveExtraRedlineTerms(options);

  const candidates =
    mode === 'worktree' ? listWorktreeFiles(repoRoot) : listGitRefFiles(repoRoot, ref);
  const included = [];
  const excluded = [];
  for (const rel of candidates) {
    if (isWhitelistedPublicPath(rel)) included.push(rel);
    else excluded.push(rel);
  }
  included.sort();
  excluded.sort();

  fs.rmSync(outDir, { recursive: true, force: true });
  fs.mkdirSync(outDir, { recursive: true });

  for (const rel of included) {
    const dest = path.join(outDir, rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    let content =
      mode === 'worktree'
        ? fs.readFileSync(path.join(repoRoot, rel))
        : readGitRefBlob(repoRoot, ref, rel);

    if (rel === 'package.json') {
      const pkg = JSON.parse(content.toString('utf8'));
      pkg.private = false;
      content = Buffer.from(`${JSON.stringify(pkg, null, 2)}\n`, 'utf8');
    }

    fs.writeFileSync(dest, content);
    if (mode === 'worktree') {
      const srcMode = fs.statSync(path.join(repoRoot, rel)).mode & 0o777;
      if (srcMode & 0o111) fs.chmodSync(dest, 0o755);
    } else if (rel.endsWith('.mjs') || rel.endsWith('.sh')) {
      const textStart = content.subarray(0, 32).toString('utf8');
      if (textStart.startsWith('#!')) fs.chmodSync(dest, 0o755);
    }
  }

  const scan = scanExportedTree(outDir, { extraTerms });
  return {
    ok: scan.ok,
    mode,
    ref: mode === 'worktree' ? null : ref,
    outDir,
    includedCount: included.length,
    excludedCount: excluded.length,
    includedFiles: included,
    violations: scan.violations
  };
}

function parseCliArgs(argv) {
  const opts = {
    mode: 'git-ref',
    ref: 'HEAD',
    outDir: '',
    json: false,
    help: false,
    extraRedlineFile: ''
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--json') opts.json = true;
    else if (arg === '--worktree') opts.mode = 'worktree';
    else if (arg === '--extra-redline-file' && argv[i + 1]) {
      opts.extraRedlineFile = argv[i + 1];
      i += 1;
    } else if (arg.startsWith('--extra-redline-file=')) {
      opts.extraRedlineFile = arg.slice('--extra-redline-file='.length);
    } else if (arg === '--ref' && argv[i + 1]) {
      opts.ref = argv[i + 1];
      i += 1;
    } else if (arg === '--out' && argv[i + 1]) {
      opts.outDir = argv[i + 1];
      i += 1;
    }
  }
  return opts;
}

function main() {
  const opts = parseCliArgs(process.argv.slice(2));
  if (process.argv.includes('--extra-redline-file') && !opts.extraRedlineFile) {
    console.error('[export:public] --extra-redline-file requires a path');
    process.exit(1);
  }
  if (opts.help || !opts.outDir) {
    console.log(
      'Usage: node scripts/export-public-source.mjs --out <dir> [--ref HEAD | --worktree] [--json] [--extra-redline-file <path>]'
    );
    process.exit(opts.help ? 0 : 1);
  }
  const result = exportPublicSource(opts);
  if (opts.json) {
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } else {
    console.log(
      `[export:public] mode=${result.mode}${result.ref ? ` ref=${result.ref}` : ''} -> ${result.outDir}`
    );
    console.log(
      `[export:public] exported ${result.includedCount} files (excluded ${result.excludedCount})`
    );
    if (result.ok) {
      console.log('[export:public] red-line scan passed: 0 violations');
    } else {
      console.error(`[export:public] red-line scan FAILED: ${result.violations.length} violations`);
      for (const v of result.violations) {
        console.error(`  - [${v.rule}] ${v.detail}`);
      }
    }
  }
  if (!result.ok) process.exit(1);
}

const isMain =
  process.argv[1] &&
  fs.existsSync(process.argv[1]) &&
  fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url));

if (isMain) {
  main();
}
