#!/usr/bin/env node
/**
 * StudyDesk one-click release core logic.
 *
 * Two flows are implemented here (the thin CLI wrapper lives in
 * scripts/release.mjs):
 *
 *  - release:local  refresh the ad-hoc macOS app at /Applications/StudyDesk.app
 *                   and run an isolated install smoke test.
 *  - release:public publish a versioned GitHub release (dry-run by default,
 *                   optional --draft, optional Windows CI hand-off).
 *
 * Every side effect is dependency-injected so the whole flow can be exercised
 * offline in unit tests without touching /Applications, git remotes or gh.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import {
  buildRedlineRules,
  exportPublicSource,
  parseExtraRedlineTerms
} from './export-public-source.mjs';

export const DEFAULT_NEUTRAL_IDENTITY = Object.freeze({
  name: 'StudyDesk Release',
  email: 'release@studydesk.dev'
});
export const HARD_SMOKE_LIMIT_MS = 60_000;
export const DEFAULT_SMOKE_TIMEOUT_MS = 55_000;
export const SMOKE_PATH = '/usr/bin:/bin:/usr/sbin:/sbin';
export const REQUIRED_CORE_MCP_TOOLS = Object.freeze([
  'read_session_material',
  'write_note',
  'list_notes',
  'export_material_pack',
  'list_distill_tasks',
  'mark_task_distilled',
  'list_packs',
  'get_manifest',
  'list_scenes',
  'get_transcript',
  'get_frame_at',
  'record_evidence',
  'export_review_bundle',
  'search_knowledge_base',
  'practice_overview',
  'practice_get_blackboard',
  'desk_list_projects',
  'desk_update_item'
]);
export const MIN_MCP_TOOL_COUNT = 46;
export const RELEASE_STAGE_DIR = '.release-stage';

const RELEASE_VERSION_RE = /^\d+\.\d+\.\d+$/;
const LOCAL_TAG_RE = /^v\d+\.\d+\.\d+\.\d+$/;
const NPM_COMMAND = process.platform === 'win32' ? 'npm.cmd' : 'npm';

export class ReleaseError extends Error {
  constructor(message, { exitCode = 1, details = [] } = {}) {
    super(message);
    this.name = 'ReleaseError';
    this.exitCode = exitCode;
    this.details = details;
  }
}

// ---------------------------------------------------------------------------
// Version helpers
// ---------------------------------------------------------------------------

export function parseSemver(raw) {
  if (typeof raw !== 'string' || !RELEASE_VERSION_RE.test(raw)) return null;
  const [major, minor, patch] = raw.split('.').map((part) => Number.parseInt(part, 10));
  if (![major, minor, patch].every((value) => Number.isFinite(value) && value >= 0)) return null;
  return { major, minor, patch };
}

export function compareSemver(left, right) {
  const a = parseSemver(left);
  const b = parseSemver(right);
  if (!a || !b) throw new ReleaseError(`无法比较版本号：${String(left)} / ${String(right)}`);
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1;
  }
  return 0;
}

export function validateReleaseVersion(raw) {
  if (typeof raw !== 'string' || !raw) {
    throw new ReleaseError('缺少 --version <x.y.z>（例如 --version 0.7.9）');
  }
  const value = raw;
  if (!RELEASE_VERSION_RE.test(value)) {
    throw new ReleaseError(
      `版本号必须严格为 x.y.z（^\\d+\\.\\d+\\.\\d+$），收到：${JSON.stringify(raw)}`
    );
  }
  return value;
}

export function isValidLocalTag(raw) {
  return typeof raw === 'string' && LOCAL_TAG_RE.test(raw);
}

export function localVersionLabel(pkgVersion, localTag) {
  if (localTag) return localTag;
  return `v${pkgVersion}+local`;
}

/**
 * `--version` must be strictly greater than package.json, or equal (with a
 * reminder). Downgrades are rejected.
 */
export function classifyVersionChange(currentVersion, nextVersion) {
  const current = parseSemver(currentVersion);
  const next = parseSemver(nextVersion);
  if (!current || !next) {
    throw new ReleaseError(
      `版本号格式非法：当前 ${JSON.stringify(currentVersion)}，目标 ${JSON.stringify(nextVersion)}`
    );
  }
  const cmp = compareSemver(currentVersion, nextVersion);
  if (cmp > 0) {
    throw new ReleaseError(
      `目标版本 ${nextVersion} 低于当前 package.json 版本 ${currentVersion}，拒绝降级发布`
    );
  }
  if (cmp === 0) {
    return {
      ok: true,
      relation: 'same',
      currentVersion,
      nextVersion,
      warning: `目标版本 ${nextVersion} 与当前 package.json 版本相同：将不会产生版本号变更提交（重新发布场景请确认远端 tag 处理）`
    };
  }
  let relation = 'patch';
  if (next.major > current.major) relation = 'major';
  else if (next.minor > current.minor) relation = 'minor';
  return {
    ok: true,
    relation,
    currentVersion,
    nextVersion,
    warning: ''
  };
}

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------

export function parseCloseIssues(raw) {
  if (raw == null || raw === '') return [];
  if (typeof raw !== 'string') {
    throw new ReleaseError(
      `--close-issues 需要逗号分隔的 Issue 编号，收到：${JSON.stringify(raw)}`
    );
  }
  const values = raw
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
  if (values.length === 0) return [];
  const issues = [];
  const seen = new Set();
  for (const value of values) {
    if (!/^[1-9]\d*$/.test(value)) {
      throw new ReleaseError(`--close-issues 包含非法 Issue 编号：${JSON.stringify(value)}`);
    }
    const number = Number.parseInt(value, 10);
    if (!Number.isSafeInteger(number)) {
      throw new ReleaseError(`--close-issues 编号超出范围：${value}`);
    }
    if (seen.has(number)) continue;
    seen.add(number);
    issues.push(number);
  }
  return issues;
}

function readOptionValue(argv, index, flag) {
  const value = argv[index + 1];
  if (value === undefined || value === '' || value.startsWith('--')) {
    throw new ReleaseError(`${flag} 需要一个参数值`);
  }
  return value;
}

export function parseReleaseLocalArgs(argv = []) {
  const opts = {
    dryRun: false,
    skipTests: false,
    allowDirty: false,
    localTag: '',
    help: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') opts.dryRun = true;
    else if (arg === '--skip-tests') opts.skipTests = true;
    else if (arg === '--allow-dirty') opts.allowDirty = true;
    else if (arg === '--local-tag') {
      opts.localTag = readOptionValue(argv, i, '--local-tag');
      i += 1;
    } else if (arg.startsWith('--local-tag=')) {
      opts.localTag = arg.slice('--local-tag='.length);
    } else if (arg === '--') {
      // npm may forward a bare separator; ignore it.
    } else {
      throw new ReleaseError(`release:local 不支持的参数：${arg}`);
    }
  }
  if (opts.localTag && !isValidLocalTag(opts.localTag)) {
    throw new ReleaseError(
      `--local-tag 必须形如 v0.7.9.1（^v\\d+\\.\\d+\\.\\d+\\.\\d+$），收到：${JSON.stringify(opts.localTag)}`
    );
  }
  return opts;
}

export function parseReleasePublicArgs(argv = [], { platform = process.platform } = {}) {
  const opts = {
    version: '',
    dryRun: false,
    execute: false,
    draft: false,
    winMode: platform === 'win32' ? 'local' : 'ci',
    closeIssues: [],
    notesFile: '',
    remote: '',
    branch: 'main',
    help: false
  };
  let sawDryRun = false;
  let sawExecute = false;
  let sawWinMode = false;
  let rawCloseIssues = '';
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--dry-run') {
      opts.dryRun = true;
      sawDryRun = true;
    } else if (arg === '--execute') {
      opts.execute = true;
      sawExecute = true;
    } else if (arg === '--draft') opts.draft = true;
    else if (arg === '--version') {
      opts.version = readOptionValue(argv, i, '--version');
      i += 1;
    } else if (arg.startsWith('--version=')) {
      opts.version = arg.slice('--version='.length);
    } else if (arg === '--win-mode') {
      opts.winMode = readOptionValue(argv, i, '--win-mode');
      sawWinMode = true;
      i += 1;
    } else if (arg.startsWith('--win-mode=')) {
      opts.winMode = arg.slice('--win-mode='.length);
      sawWinMode = true;
    } else if (arg === '--close-issues') {
      rawCloseIssues = readOptionValue(argv, i, '--close-issues');
      i += 1;
    } else if (arg.startsWith('--close-issues=')) {
      rawCloseIssues = arg.slice('--close-issues='.length);
    } else if (arg === '--notes-file') {
      opts.notesFile = readOptionValue(argv, i, '--notes-file');
      i += 1;
    } else if (arg.startsWith('--notes-file=')) {
      opts.notesFile = arg.slice('--notes-file='.length);
    } else if (arg === '--remote') {
      opts.remote = readOptionValue(argv, i, '--remote');
      i += 1;
    } else if (arg.startsWith('--remote=')) {
      opts.remote = arg.slice('--remote='.length);
    } else if (arg === '--branch') {
      opts.branch = readOptionValue(argv, i, '--branch');
      i += 1;
    } else if (arg.startsWith('--branch=')) {
      opts.branch = arg.slice('--branch='.length);
    } else if (arg === '--') {
      // npm may forward a bare separator; ignore it.
    } else {
      throw new ReleaseError(`release:public 不支持的参数：${arg}`);
    }
  }
  if (opts.help) return opts;
  if (sawDryRun && sawExecute) {
    throw new ReleaseError('--dry-run 与 --execute 不能同时使用（默认即 dry-run）');
  }
  opts.dryRun = !opts.execute;
  if (!sawWinMode && platform !== 'win32') opts.winMode = 'ci';
  if (!['ci', 'local', 'skip'].includes(opts.winMode)) {
    throw new ReleaseError(
      `--win-mode 仅支持 ci | local | skip，收到：${JSON.stringify(opts.winMode)}`
    );
  }
  if (!opts.version) {
    throw new ReleaseError('缺少必填参数 --version <x.y.z>（例如 --version 0.7.9）');
  }
  opts.version = validateReleaseVersion(opts.version);
  if (!opts.branch || /\s/.test(opts.branch) || opts.branch.startsWith('-')) {
    throw new ReleaseError(`--branch 非法：${JSON.stringify(opts.branch)}`);
  }
  opts.closeIssues = parseCloseIssues(rawCloseIssues);
  if (opts.draft && opts.execute && opts.winMode === 'skip') {
    // Valid combination: Draft Release with no Windows assets.
  }
  return opts;
}

export function localUsage() {
  return `StudyDesk 本机快速刷新（release:local）

用法：
  npm run release:local -- [--dry-run] [--skip-tests] [--allow-dirty] [--local-tag v0.7.9.1]

说明：
  --dry-run         完整演练但跳过写入 /Applications/StudyDesk.app
  --skip-tests      跳过 npm test（默认不跳过）
  --allow-dirty     允许脏工作树（默认要求干净）
  --local-tag      本地展示标签（v0.x.x.x，可选；不改变包内版本号）
`;
}

export function publicUsage() {
  return `StudyDesk 公开双端正式发版（release:public）

用法：
  npm run release:public -- --version <x.y.z> [--draft] [--win-mode ci|local|skip]
    [--close-issues 16,17] [--notes-file <path>] [--remote origin] [--branch main]
    [--execute]

安全默认：
  默认 --dry-run：只校验、打包到临时目录并打印完整计划与 Release Notes，绝不 push / gh release。
  只有显式 --execute 才会 git commit/tag/push 与创建 GitHub Release。

选项：
  --version <x.y.z>      必填，严格语义化版本号，需 >= 当前 package.json 版本
  --draft                发布 GitHub Draft Release（Windows CI 附件挂齐后再 --draft=false）
  --win-mode ci|local|skip
                         macOS 默认 ci（GitHub Actions 追加 Windows 产物）；Windows 本机默认 local
  --close-issues a,b     仅 --execute 且非 --draft 时在发布后关闭指定 Issue；否则只预览
  --notes-file <path>    自定义 Release Notes（默认按上一个 v* tag 到 HEAD 自动生成）
  --remote <name>        公开远端名（默认自动检测 origin/首个远端）
  --branch <name>        公开分支名（默认 main）
`;
}

// ---------------------------------------------------------------------------
// Version sync (single source of truth = package.json)
// ---------------------------------------------------------------------------

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function jsonVersionTarget(file, { required = true } = {}) {
  return {
    file,
    required,
    apply(content, nextVersion, currentVersion) {
      const before = JSON.parse(content);
      if (typeof before.version !== 'string' || !RELEASE_VERSION_RE.test(before.version)) {
        throw new ReleaseError(`${file} 缺少合法 version 字段`);
      }
      if (currentVersion && before.version !== currentVersion) {
        throw new ReleaseError(
          `${file} 版本号漂移：期望 ${currentVersion}，实际 ${before.version}`
        );
      }
      const after = content.replace(
        /^(\s*"version":\s*")([^"]+)(")/m,
        (match, prefix, _old, suffix) => `${prefix}${nextVersion}${suffix}`
      );
      const parsed = JSON.parse(after);
      if (parsed.version !== nextVersion) {
        throw new ReleaseError(`${file} 版本号替换失败`);
      }
      const normalized = { ...parsed, version: before.version };
      if (JSON.stringify(normalized) !== JSON.stringify(before)) {
        throw new ReleaseError(`${file} 同步版本号时意外改动了其他字段`);
      }
      return { after, oldVersion: before.version, occurrences: 1 };
    }
  };
}

function packageLockTarget() {
  return {
    file: 'package-lock.json',
    required: true,
    apply(content, nextVersion, currentVersion) {
      const before = JSON.parse(content);
      const oldVersion = before.version;
      if (typeof oldVersion !== 'string') {
        throw new ReleaseError('package-lock.json 缺少顶层 version 字段');
      }
      if (currentVersion && oldVersion !== currentVersion) {
        throw new ReleaseError(
          `package-lock.json 版本号漂移：期望 ${currentVersion}，实际 ${oldVersion}`
        );
      }
      let remaining = 0;
      if (before.version === oldVersion) remaining += 1;
      if (before.packages?.['']?.version === oldVersion) remaining += 1;
      let replaced = 0;
      const after = content.replace(/^(\s*"version":\s*")([^"]+)(")/gm, (match, p, ver, s) => {
        if (ver === oldVersion && replaced < remaining) {
          replaced += 1;
          return `${p}${nextVersion}${s}`;
        }
        return match;
      });
      if (replaced !== remaining || remaining === 0) {
        throw new ReleaseError('package-lock.json 未找到预期的根版本号行');
      }
      const parsed = JSON.parse(after);
      const withoutVersions = (doc) => {
        const clone = JSON.parse(JSON.stringify(doc));
        delete clone.version;
        if (clone.packages?.['']) delete clone.packages[''].version;
        return JSON.stringify(clone);
      };
      if (withoutVersions(parsed) !== withoutVersions(before)) {
        throw new ReleaseError('package-lock.json 同步版本号时意外改动了其他字段');
      }
      if (parsed.version !== nextVersion || parsed.packages?.['']?.version !== nextVersion) {
        throw new ReleaseError('package-lock.json 根版本号同步失败');
      }
      return { after, oldVersion, occurrences: replaced };
    }
  };
}

function textPatternTarget(file, patterns, { required = true } = {}) {
  return {
    file,
    required,
    apply(content, nextVersion, currentVersion) {
      let after = content;
      let oldVersion = null;
      let occurrences = 0;
      for (const { regex, expected = 1 } of patterns) {
        let hits = 0;
        after = after.replace(regex, (match, old) => {
          hits += 1;
          oldVersion = old;
          return match.replace(old, nextVersion);
        });
        if (hits !== expected) {
          throw new ReleaseError(
            `${file} 的版本号模式匹配 ${hits} 次（期望 ${expected} 次），可能存在版本漂移`
          );
        }
        if (currentVersion && oldVersion !== currentVersion) {
          throw new ReleaseError(`${file} 版本号漂移：期望 ${currentVersion}，实际 ${oldVersion}`);
        }
        occurrences += hits;
      }
      return { after, oldVersion, occurrences };
    }
  };
}

const TEST_VERSION_PIN_FILES = [
  'tests/unit/v075ChromeExt.test.ts',
  'tests/unit/v075AstraR5DistillShell.test.ts',
  'tests/unit/v075CaptionOutlineGuide.test.ts',
  'tests/unit/v075McpUpgrade.test.ts',
  'tests/e2e/live-chrome-ext-bridge.spec.ts'
];

export const VERSION_SYNC_TARGETS = [
  jsonVersionTarget('package.json'),
  packageLockTarget(),
  jsonVersionTarget('extension/manifest.json'),
  textPatternTarget('scripts/mcp-guide.mjs', [
    { regex: /export const STUDYDESK_SERVER_VERSION = '(\d+\.\d+\.\d+)';/ }
  ]),
  textPatternTarget('scripts/notes-mcp-server.mjs', [
    { regex: /serverInfo: \{ name: 'studydesk-notes', version: '(\d+\.\d+\.\d+)' \}/ }
  ]),
  textPatternTarget('scripts/mcp.mjs', [
    { regex: /clientInfo: \{ name: 'studydesk-mcp-check', version: '(\d+\.\d+\.\d+)' \}/ }
  ]),
  textPatternTarget('README.md', [{ regex: /Current release: \*\*(\d+\.\d+\.\d+)\*\*\./ }]),
  textPatternTarget('README.zh-CN.md', [{ regex: /当前版本：\*\*(\d+\.\d+\.\d+)\*\*。/ }]),
  textPatternTarget('PRIVACY.md', [{ regex: /\(StudyDesk (\d+\.\d+\.\d+)\)\./ }]),
  textPatternTarget('THIRD_PARTY_NOTICES.md', [
    { regex: /\(StudyDesk (\d+\.\d+\.\d+)\)\./ },
    { regex: /At StudyDesk (\d+\.\d+\.\d+) the renderer/ }
  ]),
  textPatternTarget('.github/ISSUE_TEMPLATE/bug_report.yml', [
    { regex: /placeholder: '(\d+\.\d+\.\d+)'/ }
  ]),
  ...TEST_VERSION_PIN_FILES.map((file) => ({
    file,
    relative: true,
    required: true,
    apply(content, nextVersion, currentVersion) {
      const regex = new RegExp(`(?<![0-9.])${escapeRegExp(currentVersion)}(?![0-9.])`, 'g');
      let hits = 0;
      const after = content.replace(regex, () => {
        hits += 1;
        return nextVersion;
      });
      if (hits === 0) {
        throw new ReleaseError(`${file} 未找到当前版本 ${currentVersion} 的测试断言`);
      }
      return { after, oldVersion: currentVersion, occurrences: hits };
    }
  }))
];

export function readPackageVersion(repoRoot, fsImpl = fs) {
  const pkgPath = path.join(repoRoot, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(fsImpl.readFileSync(pkgPath, 'utf8'));
  } catch (error) {
    throw new ReleaseError(
      `无法读取 ${pkgPath}：${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (typeof pkg.version !== 'string' || !RELEASE_VERSION_RE.test(pkg.version)) {
    throw new ReleaseError(`package.json version 非法：${JSON.stringify(pkg.version)}`);
  }
  return pkg.version;
}

export function planVersionSync({
  repoRoot,
  currentVersion,
  nextVersion,
  targets = VERSION_SYNC_TARGETS,
  fsImpl = fs
}) {
  validateReleaseVersion(nextVersion);
  const current = currentVersion ?? readPackageVersion(repoRoot, fsImpl);
  const changes = [];
  const missing = [];
  const problems = [];
  if (current === nextVersion) {
    return {
      ok: true,
      unchanged: true,
      currentVersion: current,
      nextVersion,
      changes,
      missing,
      problems
    };
  }
  for (const target of targets) {
    const abs = path.join(repoRoot, target.file);
    if (!fsImpl.existsSync(abs)) {
      if (target.required !== false) missing.push(target.file);
      continue;
    }
    const before = fsImpl.readFileSync(abs, 'utf8');
    try {
      const result = target.apply(before, nextVersion, current);
      if (!result || result.after === before) {
        problems.push(`${target.file}：未找到可同步的版本号`);
        continue;
      }
      changes.push({
        file: target.file,
        before,
        after: result.after,
        oldVersion: result.oldVersion ?? current,
        newVersion: nextVersion,
        occurrences: result.occurrences ?? 1
      });
    } catch (error) {
      problems.push(`${target.file}：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return {
    ok: missing.length === 0 && problems.length === 0,
    unchanged: false,
    currentVersion: current,
    nextVersion,
    changes,
    missing,
    problems
  };
}

export function assertVersionSyncPlan(plan) {
  if (plan.ok) return plan;
  const details = [...plan.missing.map((file) => `缺少同步目标：${file}`), ...plan.problems];
  throw new ReleaseError('版本号同步计划校验失败，已中止发布', { details });
}

export function applyVersionSync({ repoRoot, plan, fsImpl = fs }) {
  assertVersionSyncPlan(plan);
  const written = [];
  for (const change of plan.changes) {
    const abs = path.join(repoRoot, change.file);
    fsImpl.mkdirSync(path.dirname(abs), { recursive: true });
    fsImpl.writeFileSync(abs, change.after, 'utf8');
    written.push(change.file);
  }
  return written;
}

/** Validate the sync plan in a throwaway copy so dry-run never touches the worktree. */
export function verifyVersionSyncInTempDir({
  repoRoot,
  nextVersion,
  currentVersion,
  targets = VERSION_SYNC_TARGETS,
  fsImpl = fs,
  tmpDir = os.tmpdir()
}) {
  const tempRoot = fsImpl.mkdtempSync(path.join(tmpDir, 'studydesk-version-sync-'));
  try {
    for (const target of targets) {
      const source = path.join(repoRoot, target.file);
      if (!fsImpl.existsSync(source)) continue;
      const dest = path.join(tempRoot, target.file);
      fsImpl.mkdirSync(path.dirname(dest), { recursive: true });
      fsImpl.copyFileSync(source, dest);
    }
    const plan = planVersionSync({
      repoRoot: tempRoot,
      currentVersion,
      nextVersion,
      targets,
      fsImpl
    });
    assertVersionSyncPlan(plan);
    const written = applyVersionSync({ repoRoot: tempRoot, plan, fsImpl });
    const pkg = JSON.parse(fsImpl.readFileSync(path.join(tempRoot, 'package.json'), 'utf8'));
    const manifest = JSON.parse(
      fsImpl.readFileSync(path.join(tempRoot, 'extension', 'manifest.json'), 'utf8')
    );
    if (pkg.version !== nextVersion || manifest.version !== nextVersion) {
      throw new ReleaseError('临时目录版本号同步验证失败：package.json / manifest.json 未对齐');
    }
    const rerun = planVersionSync({
      repoRoot: tempRoot,
      currentVersion: nextVersion,
      nextVersion,
      targets,
      fsImpl
    });
    if (!rerun.unchanged) {
      throw new ReleaseError('临时目录版本号同步验证失败：二次同步仍有变更');
    }
    return { ok: true, checkedFiles: written, tempRoot };
  } finally {
    fsImpl.rmSync(tempRoot, { recursive: true, force: true });
  }
}

function firstChangedLine(before, after) {
  const beforeLines = before.split('\n');
  const afterLines = after.split('\n');
  const length = Math.max(beforeLines.length, afterLines.length);
  for (let i = 0; i < length; i += 1) {
    if (beforeLines[i] !== afterLines[i]) {
      return {
        line: i + 1,
        before: beforeLines[i] ?? '',
        after: afterLines[i] ?? ''
      };
    }
  }
  return null;
}

export function renderVersionSyncPreview(plan, { maxFiles = 200 } = {}) {
  const lines = [];
  if (plan.unchanged) {
    lines.push(`  版本号无需同步：${plan.currentVersion}（目标相同）`);
    return lines;
  }
  lines.push(
    `  版本号同步：${plan.currentVersion} → ${plan.nextVersion}（${plan.changes.length} 个文件）`
  );
  for (const change of plan.changes.slice(0, maxFiles)) {
    lines.push(`  - ${change.file}（${change.occurrences} 处）`);
    const diff = firstChangedLine(change.before, change.after);
    if (diff) {
      lines.push(`      - ${diff.before.trim().slice(0, 140)}`);
      lines.push(`      + ${diff.after.trim().slice(0, 140)}`);
    }
  }
  if (plan.changes.length > maxFiles) {
    lines.push(`  … 其余 ${plan.changes.length - maxFiles} 个文件已省略`);
  }
  return lines;
}

// ---------------------------------------------------------------------------
// Git / remote helpers
// ---------------------------------------------------------------------------

export function parseGitLogOutput(text) {
  return String(text ?? '')
    .split('\x1e')
    .map((record) => record.trim())
    .filter(Boolean)
    .map((record) => {
      const parts = record.split('\x1f');
      const [hash, authorName, authorEmail, committerName, committerEmail] = parts;
      const message = parts.slice(5).join('\x1f').trim();
      return {
        hash: hash ?? '',
        authorName: authorName ?? '',
        authorEmail: authorEmail ?? '',
        committerName: committerName ?? '',
        committerEmail: committerEmail ?? '',
        message
      };
    });
}

export function collectCommits(exec, repoRoot, range) {
  const format = '%H%x1f%an%x1f%ae%x1f%cn%x1f%ce%x1f%B%x1e';
  const result = exec('git', ['-C', repoRoot, 'log', `--format=${format}`, range, '--'], {
    timeoutMs: 60_000
  });
  if (result.status !== 0) {
    throw new ReleaseError(
      `git log ${range} 失败：${(result.stderr || result.stdout || '').trim().slice(0, 400)}`
    );
  }
  return parseGitLogOutput(result.stdout);
}

export function pickPreviousTag(tags) {
  const candidates = (Array.isArray(tags) ? tags : [])
    .map((tag) => String(tag).trim())
    .filter((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => compareSemver(a.slice(1), b.slice(1)));
  return candidates[candidates.length - 1] ?? null;
}

export function resolvePreviousTag(exec, repoRoot) {
  const result = exec('git', ['-C', repoRoot, 'tag', '--merged', 'HEAD', '--list', 'v*'], {
    timeoutMs: 15_000
  });
  if (result.status !== 0) return null;
  return pickPreviousTag((result.stdout ?? '').split(/\r?\n/));
}

export function redactUrlCredentials(rawUrl) {
  const text = String(rawUrl ?? '').trim();
  if (!text) return '';
  return text.replace(/^(https?:\/\/)([^/@\s]+)@/i, '$1').replace(/^(ssh:\/\/)([^/@\s]+)@/i, '$1');
}

export function parseGitHubRepoSlug(rawUrl) {
  const text = String(rawUrl ?? '').trim();
  if (!text) return null;
  const patterns = [
    /^https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i,
    /^git@github\.com:([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i,
    /^ssh:\/\/git@github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i
  ];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) return `${match[1]}/${match[2]}`;
  }
  return null;
}

export function resolveRemoteInfo(exec, repoRoot, { remote = '', branch = 'main' } = {}) {
  const list = exec('git', ['-C', repoRoot, 'remote'], { timeoutMs: 15_000 });
  const remotes = (list.status === 0 ? list.stdout : '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const chosen = remote || (remotes.includes('origin') ? 'origin' : (remotes[0] ?? 'origin'));
  let url = '';
  let exists = false;
  if (remotes.includes(chosen)) {
    const getUrl = exec('git', ['-C', repoRoot, 'remote', 'get-url', chosen], {
      timeoutMs: 15_000
    });
    if (getUrl.status === 0) {
      url = (getUrl.stdout ?? '').trim();
      exists = Boolean(url);
    }
  }
  const safeUrl = redactUrlCredentials(url);
  const repoSlug = parseGitHubRepoSlug(url);
  return {
    remote: chosen,
    branch,
    exists,
    url: safeUrl,
    rawUrl: url,
    repoSlug,
    remotes
  };
}

export function resolveCommitScanRanges(exec, repoRoot, { previousTag, remote, branch }) {
  const ranges = new Set();
  ranges.add(previousTag ? `${previousTag}..HEAD` : 'HEAD');
  if (remote) {
    const ref = `refs/remotes/${remote}/${branch}`;
    const exists = exec('git', ['-C', repoRoot, 'rev-parse', '--verify', '--quiet', ref], {
      timeoutMs: 15_000
    });
    ranges.add(exists.status === 0 ? `${ref}..HEAD` : 'HEAD');
  } else {
    ranges.add('HEAD');
  }
  return [...ranges];
}

// ---------------------------------------------------------------------------
// Redline / compliance hard gates
// ---------------------------------------------------------------------------

export function collectRuntimeRedlineTerms({ username = '', hostname = '' } = {}) {
  const filtered = [username, hostname]
    .map((value) => String(value ?? '').trim())
    .filter((value) => value.length >= 3)
    .filter((value) => !/^(?:localhost|localhost\.localdomain)$/i.test(value));
  return parseExtraRedlineTerms(filtered.join('\n'));
}

export function scanCommitHeaders(commits, { extraTerms = [], username = '', rules } = {}) {
  const activeRules = rules ?? buildRedlineRules({ extraTerms });
  const normalizedUsername = String(username ?? '')
    .trim()
    .toLowerCase();
  const violations = [];
  for (const commit of commits) {
    const fields = [
      ['author-name', commit.authorName],
      ['author-email', commit.authorEmail],
      ['committer-name', commit.committerName],
      ['committer-email', commit.committerEmail],
      ['message', commit.message ?? commit.subject]
    ];
    for (const [field, rawValue] of fields) {
      const value = String(rawValue ?? '');
      if (!value) continue;
      for (const rule of activeRules) {
        if (rule.regex.test(value)) {
          violations.push({ hash: commit.hash ?? '', rule: rule.id, field });
        }
      }
      if (normalizedUsername && value.toLowerCase().includes(normalizedUsername)) {
        violations.push({ hash: commit.hash ?? '', rule: 'local-username', field });
      }
    }
  }
  return violations;
}

export function scanTextForRedlines(text, { extraTerms = [], username = '', rules } = {}) {
  const activeRules = rules ?? buildRedlineRules({ extraTerms });
  const normalizedUsername = String(username ?? '')
    .trim()
    .toLowerCase();
  const violations = [];
  const lines = String(text ?? '').split(/\r?\n/);
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index] ?? '';
    for (const rule of activeRules) {
      if (rule.regex.test(line)) {
        violations.push({ line: index + 1, rule: rule.id });
      }
    }
    if (normalizedUsername && line.toLowerCase().includes(normalizedUsername)) {
      violations.push({ line: index + 1, rule: 'local-username' });
    }
  }
  return violations;
}

export function validateLicenseCompliance({ repoRoot, fsImpl = fs }) {
  const problems = [];
  const licensePath = path.join(repoRoot, 'LICENSE');
  if (!fsImpl.existsSync(licensePath)) {
    problems.push('仓库根目录缺少 LICENSE');
  } else {
    const text = fsImpl.readFileSync(licensePath, 'utf8');
    const isGpl3 =
      /GNU GENERAL PUBLIC LICENSE/.test(text) &&
      /Version 3, 29 June 2007/.test(text) &&
      text.includes('END OF TERMS AND CONDITIONS');
    if (!isGpl3) problems.push('LICENSE 不是 GNU GPL-3.0 全文');
  }
  try {
    const pkg = JSON.parse(fsImpl.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    if (pkg.license !== 'GPL-3.0-only') {
      problems.push(`package.json license 应为 GPL-3.0-only，实际 ${JSON.stringify(pkg.license)}`);
    }
  } catch {
    problems.push('无法读取 package.json 校验 license 字段');
  }
  try {
    const lock = JSON.parse(fsImpl.readFileSync(path.join(repoRoot, 'package-lock.json'), 'utf8'));
    const rootLicense = lock.packages?.['']?.license;
    if (rootLicense && rootLicense !== 'GPL-3.0-only') {
      problems.push(`package-lock.json 根 license 应为 GPL-3.0-only，实际 ${rootLicense}`);
    }
  } catch {
    // package-lock is optional for the license check
  }
  return { ok: problems.length === 0, problems };
}

export function runPublicExportGate({ repoRoot, outDir, extraTerms = [] }) {
  const result = exportPublicSource({
    repoRoot,
    mode: 'worktree',
    outDir,
    extraTerms
  });
  return {
    ok: result.ok,
    fileCount: result.includedCount,
    excludedCount: result.excludedCount,
    violations: result.violations
  };
}

// ---------------------------------------------------------------------------
// Release notes generation
// ---------------------------------------------------------------------------

const COMMIT_TYPE_PATTERNS = [
  ['feat', /^feat(?:\(([^)]+)\))?(!)?:\s*(.+)$/i],
  ['fix', /^fix(?:\(([^)]+)\))?(!)?:\s*(.+)$/i],
  ['perf', /^perf(?:\(([^)]+)\))?(!)?:\s*(.+)$/i],
  ['refactor', /^refactor(?:\(([^)]+)\))?(!)?:\s*(.+)$/i],
  ['docs', /^docs(?:\(([^)]+)\))?(!)?:\s*(.+)$/i],
  ['test', /^test(?:\(([^)]+)\))?(!)?:\s*(.+)$/i],
  ['ci', /^ci(?:\(([^)]+)\))?(!)?:\s*(.+)$/i],
  ['build', /^build(?:\(([^)]+)\))?(!)?:\s*(.+)$/i],
  ['chore', /^chore(?:\(([^)]+)\))?(!)?:\s*(.+)$/i],
  ['style', /^style(?:\(([^)]+)\))?(!)?:\s*(.+)$/i],
  ['revert', /^revert(?:\(([^)]+)\))?(!)?:\s*(.+)$/i]
];

const CATEGORY_ORDER = ['feat', 'fix', 'perf', 'refactor', 'docs', 'maintenance'];

const CATEGORY_LABELS = {
  feat: { en: 'Features', zh: '新功能' },
  fix: { en: 'Fixes', zh: '修复' },
  perf: { en: 'Performance', zh: '性能' },
  refactor: { en: 'Refactoring', zh: '重构' },
  docs: { en: 'Documentation', zh: '文档' },
  maintenance: { en: 'Tests & Maintenance', zh: '测试与维护' }
};

export function categorizeCommit(message) {
  const firstLine = String(message ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
  if (!firstLine) return { skip: true, reason: 'empty' };
  if (/^Merge\s/i.test(firstLine)) return { skip: true, reason: 'merge' };
  if (/^chore\(release\)/i.test(firstLine)) return { skip: true, reason: 'release-chore' };
  for (const [type, pattern] of COMMIT_TYPE_PATTERNS) {
    const match = pattern.exec(firstLine);
    if (!match) continue;
    const scope = (match[1] ?? '').trim();
    const breaking = Boolean(match[2]);
    const subject = (match[3] ?? '').trim();
    const category = ['feat', 'fix', 'perf', 'refactor', 'docs'].includes(type)
      ? type
      : 'maintenance';
    return { skip: false, type, category, scope, breaking, subject: subject || firstLine };
  }
  return {
    skip: false,
    type: 'other',
    category: 'maintenance',
    scope: '',
    breaking: false,
    subject: firstLine
  };
}

export function sanitizeCommitSubject(subject) {
  let text = String(subject ?? '').trim();
  text = text.replace(/(?:\/Users\/|\/home\/)[^\s'"`<>]+/g, '[local-path]');
  text = text.replace(/[A-Za-z]:\\Users\\[^\s'"`<>]+/g, '[local-path]');
  text = text.replace(
    /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-[A-Za-z0-9_-]{20,})\b/g,
    '[redacted]'
  );
  text = text.replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{16,}/gi, 'Bearer [redacted]');
  text = text.replace(/\b\d{1,3}(?:\.\d{1,3}){3}\b/g, (match) => {
    const octets = match.split('.').map((part) => Number.parseInt(part, 10));
    if (octets.some((value) => !Number.isFinite(value) || value > 255)) return match;
    const isPrivate =
      octets[0] === 10 ||
      (octets[0] === 192 && octets[1] === 168) ||
      (octets[0] === 172 && octets[1] >= 16 && octets[1] <= 31) ||
      (octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127) ||
      (octets[0] === 169 && octets[1] === 254);
    return isPrivate ? '[private-ip]' : match;
  });
  text = text.replace(/\s+/g, ' ').trim();
  if (text.length > 160) text = `${text.slice(0, 157)}…`;
  return text;
}

function formatBullet(commit) {
  const parsed = categorizeCommit(commit.message);
  if (parsed.skip) return null;
  const subject = sanitizeCommitSubject(parsed.subject);
  if (!subject) return null;
  const scope = parsed.scope ? `**${sanitizeCommitSubject(parsed.scope)}**: ` : '';
  const breaking = parsed.breaking ? '**Breaking:** ' : '';
  return `${breaking}${scope}${subject}`;
}

export function generateReleaseNotes({
  version,
  previousTag = null,
  commits = [],
  closeIssues = [],
  repoSlug = null,
  date = null,
  extraTerms = [],
  username = ''
}) {
  const releaseDate = date ?? new Date().toISOString().slice(0, 10);
  const rules = buildRedlineRules({ extraTerms });
  const groups = Object.fromEntries(CATEGORY_ORDER.map((category) => [category, []]));
  const seen = new Set();
  let omitted = 0;

  for (const commit of commits) {
    const message = commit.message ?? commit.subject ?? '';
    if (!String(message).trim()) continue;
    const redline = scanCommitHeaders(
      [
        {
          hash: commit.hash ?? '',
          authorName: commit.authorName,
          authorEmail: commit.authorEmail,
          committerName: commit.committerName,
          committerEmail: commit.committerEmail,
          message
        }
      ],
      { extraTerms, username, rules }
    );
    if (redline.some((violation) => violation.field === 'message')) {
      omitted += 1;
      continue;
    }
    const parsed = categorizeCommit(message);
    if (parsed.skip) continue;
    const bullet = formatBullet(commit);
    if (!bullet) continue;
    const key = `${parsed.category}:${bullet}`;
    if (seen.has(key)) continue;
    seen.add(key);
    groups[parsed.category].push(bullet);
  }

  const total = CATEGORY_ORDER.reduce((sum, category) => sum + groups[category].length, 0);
  const counts = CATEGORY_ORDER.reduce((acc, category) => {
    acc[category] = groups[category].length;
    return acc;
  }, {});
  const compareUrl = repoSlug
    ? previousTag
      ? `https://github.com/${repoSlug}/compare/${previousTag}...v${version}`
      : `https://github.com/${repoSlug}/releases/tag/v${version}`
    : '';
  const issueLines = closeIssues.map((issue) =>
    repoSlug
      ? `- Closes [#${issue}](https://github.com/${repoSlug}/issues/${issue})`
      : `- Closes #${issue}`
  );
  const issueLinesZh = closeIssues.map((issue) =>
    repoSlug
      ? `- 关闭 [#${issue}](https://github.com/${repoSlug}/issues/${issue})`
      : `- 关闭 #${issue}`
  );

  const lines = [`# StudyDesk v${version}`, '', `**Release date / 发布日期:** ${releaseDate}`, ''];

  const renderSection = (language) => {
    const zh = language === 'zh';
    if (zh) {
      lines.push(
        `本次发布 v${version}，共包含 ${total} 项面向开源用户的变更（新功能 ${counts.feat} · 修复 ${counts.fix} · 性能 ${counts.perf} · 重构 ${counts.refactor} · 文档 ${counts.docs} · 测试与维护 ${counts.maintenance}）。`,
        ''
      );
    }
    if (total === 0) {
      lines.push(
        zh ? '### 维护更新' : '### Maintenance',
        zh ? '- 内部质量与维护改进。' : '- Internal quality and maintenance improvements.',
        ''
      );
    }
    for (const category of CATEGORY_ORDER) {
      const items = groups[category];
      if (items.length === 0) continue;
      lines.push(`### ${CATEGORY_LABELS[category][language]}`, '');
      for (const item of items) lines.push(`- ${item}`);
      lines.push('');
    }
    if (omitted > 0) {
      lines.push(
        zh
          ? `_已省略 ${omitted} 条包含内部/敏感信息的提交。_`
          : `_${omitted} internal-sensitive commit(s) omitted._`,
        ''
      );
    }
    if (closeIssues.length > 0) {
      lines.push(
        zh ? '### 关联 Issue' : '### Closed Issues',
        '',
        ...(zh ? issueLinesZh : issueLines),
        ''
      );
    }
    if (compareUrl) {
      lines.push(zh ? `**完整变更**：${compareUrl}` : `**Full Changelog**: ${compareUrl}`, '');
    }
  };

  lines.push('## English', '');
  renderSection('en');
  lines.push('## 简体中文', '');
  renderSection('zh');
  return `${lines.join('\n').trimEnd()}\n`;
}

// ---------------------------------------------------------------------------
// Windows workflow / icon / archive validation
// ---------------------------------------------------------------------------

export function validateWindowsReleaseWorkflow(yamlText) {
  const text = String(yamlText ?? '');
  const code = text
    .split('\n')
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => line.replace(/\s+#.*$/, ''))
    .join('\n');
  const problems = [];
  const require = (condition, message) => {
    if (!condition) problems.push(message);
  };
  require(/^name:\s*Build Windows x64\s*$/m.test(
    code
  ), 'workflow name should stay "Build Windows x64"');
  require(/^on:\s*$/m.test(code), 'missing top-level "on:" trigger block');
  require(/^\s{2}workflow_dispatch:\s*$/m.test(code), 'missing workflow_dispatch trigger');
  require(/^\s{6}release_tag:\s*$/m.test(
    code
  ), 'workflow_dispatch should expose release_tag input');
  require(/^\s{2}push:\s*$/m.test(code), 'missing push trigger');
  require(/^\s{4}tags:\s*$/m.test(code), 'push trigger should filter tags');
  require(/^\s{6}-\s*['"]?v\*['"]?\s*$/m.test(code), 'push trigger should match v* tags');
  require(/^permissions:\s*$/m.test(code), 'missing permissions block');
  require(/^\s{2}contents:\s*write\s*$/m.test(code), 'workflow needs contents: write');
  require(!/\bgh\s+release\s+create\b/.test(
    code
  ), 'must not call gh release create (conflicts with existing Draft Release)');
  require(!/\bgh\s+release\s+edit\b[^\n]*--draft[=\s]+false/.test(
    code
  ), 'must not auto-publish a draft release');
  require(code.includes(
    'gh release upload $tag @assets --clobber'
  ), 'release upload should use gh release upload $tag @assets --clobber');
  require(/gh\s+release\s+view\s+\$tag/.test(
    code
  ), 'release upload must first verify the release exists');
  require(/INPUT_RELEASE_TAG/.test(
    code
  ), 'workflow_dispatch release_tag should be wired via INPUT_RELEASE_TAG');
  require(code.includes(
    'StudyDesk-*-win-x64-portable.zip'
  ), 'workflow should upload the portable ZIP');
  require(code.includes('StudyDesk-Setup-*-x64.exe'), 'workflow should upload the NSIS installer');
  require(code.includes('SHA256SUMS-windows.txt'), 'workflow should upload SHA256SUMS-windows.txt');
  require(/for\s*\([^)]*\$attempt/.test(code) &&
    /Start-Sleep\s+-Seconds\s+\d+/.test(
      code
    ), 'workflow should retry/wait briefly for the tag-triggered release to exist');
  return problems;
}

export function parseIcoSizes(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 6 + 16 * 7) {
    throw new ReleaseError('ICO 文件损坏或过小');
  }
  if (buffer.readUInt16LE(0) !== 0 || buffer.readUInt16LE(2) !== 1) {
    throw new ReleaseError('ICO 头部非法（期望 type=1）');
  }
  const count = buffer.readUInt16LE(4);
  if (count < 1 || count > 64) throw new ReleaseError(`ICO 图像数量非法：${count}`);
  if (buffer.length < 6 + 16 * count) throw new ReleaseError('ICO 目录被截断');
  const sizes = [];
  for (let index = 0; index < count; index += 1) {
    const at = 6 + index * 16;
    const width = buffer[at] === 0 ? 256 : buffer[at];
    const height = buffer[at + 1] === 0 ? 256 : buffer[at + 1];
    const length = buffer.readUInt32LE(at + 8);
    const offset = buffer.readUInt32LE(at + 12);
    if (!width || width !== height || offset < 6 + 16 * count || offset + length > buffer.length) {
      throw new ReleaseError(`ICO 第 ${index + 1} 项尺寸/偏移非法`);
    }
    sizes.push(width);
  }
  return sizes.sort((a, b) => a - b);
}

export function assertSevenSizeIco(buffer) {
  const sizes = parseIcoSizes(buffer);
  const expected = [16, 24, 32, 48, 64, 128, 256];
  if (sizes.join(',') !== expected.join(',')) {
    throw new ReleaseError(
      `Windows ICO 应包含 7 个尺寸（${expected.join('/')}），实际 ${sizes.join('/')}`
    );
  }
  return sizes;
}

function pngDimensionsFromBuffer(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 24) return null;
  if (buffer.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') return null;
  if (buffer.toString('ascii', 12, 16) !== 'IHDR') return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

export function validateWindowsIconAssets(repoRoot, fsImpl = fs) {
  const problems = [];
  for (const size of [16, 32, 48, 128]) {
    const iconPath = path.join(repoRoot, 'extension', 'icons', `icon${size}.png`);
    if (!fsImpl.existsSync(iconPath)) {
      problems.push(`缺少 extension/icons/icon${size}.png`);
      continue;
    }
    const dims = pngDimensionsFromBuffer(fsImpl.readFileSync(iconPath));
    if (!dims || dims.width !== size || dims.height !== size) {
      problems.push(`extension/icons/icon${size}.png 不是 ${size}x${size} PNG`);
    }
  }
  const png256 = path.join(repoRoot, 'resources', 'icons', 'StudyDesk-256.png');
  if (!fsImpl.existsSync(png256)) {
    problems.push('缺少 resources/icons/StudyDesk-256.png');
  } else {
    const dims = pngDimensionsFromBuffer(fsImpl.readFileSync(png256));
    if (!dims || dims.width !== 256 || dims.height !== 256) {
      problems.push('resources/icons/StudyDesk-256.png 不是 256x256 PNG');
    }
  }
  const icoPath = path.join(repoRoot, 'resources', 'icons', 'StudyDesk.ico');
  if (!fsImpl.existsSync(icoPath)) {
    problems.push('缺少 resources/icons/StudyDesk.ico');
  } else {
    try {
      assertSevenSizeIco(fsImpl.readFileSync(icoPath));
    } catch (error) {
      problems.push(
        `resources/icons/StudyDesk.ico 校验失败：${error instanceof Error ? error.message : String(error)}`
      );
    }
  }
  return { ok: problems.length === 0, problems };
}

export function inspectZipCentralDirectory(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 22) {
    throw new ReleaseError('ZIP 文件过小或不是 Buffer');
  }
  let eocd = -1;
  const lowest = Math.max(0, buffer.length - 22 - 0xffff);
  for (let offset = buffer.length - 22; offset >= lowest; offset -= 1) {
    if (buffer.readUInt32LE(offset) === 0x06054b50) {
      const commentLength = buffer.readUInt16LE(offset + 20);
      if (offset + 22 + commentLength === buffer.length) {
        eocd = offset;
        break;
      }
    }
  }
  if (eocd < 0) throw new ReleaseError('ZIP 缺少 EOCD 记录');
  const entryCount = buffer.readUInt16LE(eocd + 10);
  const centralSize = buffer.readUInt32LE(eocd + 12);
  const centralOffset = buffer.readUInt32LE(eocd + 16);
  if (centralOffset + centralSize > eocd) throw new ReleaseError('ZIP 中央目录越界');
  const entries = [];
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index += 1) {
    if (cursor + 46 > centralOffset + centralSize || buffer.readUInt32LE(cursor) !== 0x02014b50) {
      throw new ReleaseError(`ZIP 中央目录第 ${index + 1} 项损坏`);
    }
    const flags = buffer.readUInt16LE(cursor + 8);
    const nameLength = buffer.readUInt16LE(cursor + 28);
    const extraLength = buffer.readUInt16LE(cursor + 30);
    const commentLength = buffer.readUInt16LE(cursor + 32);
    const nameStart = cursor + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > centralOffset + centralSize) throw new ReleaseError('ZIP 中央目录文件名越界');
    const nameBuffer = buffer.subarray(nameStart, nameEnd);
    if (nameBuffer.includes(0)) throw new ReleaseError('ZIP 条目名包含 NUL');
    const name = nameBuffer.toString('utf8');
    if (name.includes('\uFFFD')) throw new ReleaseError(`ZIP 条目名不是合法 UTF-8：${name}`);
    entries.push({ name, utf8Flag: (flags & 0x0800) !== 0 });
    cursor = nameEnd + extraLength + commentLength;
    if (cursor > centralOffset + centralSize) throw new ReleaseError('ZIP 中央目录项越界');
  }
  return {
    entryCount,
    entries,
    allUtf8Flagged: entries.every((entry) => entry.utf8Flag)
  };
}

// ---------------------------------------------------------------------------
// Release plans (pure, used by dry-run output and tests)
// ---------------------------------------------------------------------------

export function buildLocalReleasePlan({
  pkgVersion,
  localTag = '',
  dryRun = false,
  skipTests = false,
  commit = ''
}) {
  const label = localVersionLabel(pkgVersion, localTag);
  return {
    mode: 'local',
    dryRun,
    localLabel: label,
    commit,
    steps: [
      {
        id: 'preflight',
        title: '前置检查（StudyDesk 仓库 / git 工作树 / macOS）',
        commands: ['git status --porcelain']
      },
      {
        id: 'gates',
        title: '质量门禁',
        commands: [
          'npm run typecheck',
          'npm run build',
          ...(skipTests ? [] : ['npm test -- --maxWorkers=4'])
        ]
      },
      {
        id: 'package',
        title: '纯 ad-hoc 打包与验签',
        commands: [
          'APPLE_SIGN_IDENTITY=- STUDYDESK_NOTARIZE=0 npm run package:mac',
          'codesign --verify --deep --strict dist-app/StudyDesk.app',
          'codesign -dv --verbose=4 dist-app/StudyDesk.app  # 必须为 Signature=adhoc'
        ]
      },
      {
        id: 'install',
        title: dryRun
          ? '原子替换 /Applications/StudyDesk.app（dry-run 跳过）'
          : '温和退出旧实例并原子替换 /Applications/StudyDesk.app',
        commands: dryRun
          ? []
          : [
              '/usr/bin/ditto dist-app/StudyDesk.app /Applications/.StudyDesk.app.staging-<ts>',
              'mv /Applications/StudyDesk.app /Applications/.StudyDesk.app.backup-<ts>',
              'mv /Applications/.StudyDesk.app.staging-<ts> /Applications/StudyDesk.app',
              'rm -rf dist-app'
            ]
      },
      {
        id: 'smoke',
        title: '隔离安装版静默冒烟（硬超时 ≤60s）',
        commands: [
          'HOME/TMPDIR/STUDYDESK_USER_DATA/STUDYDESK_VAULT/STUDYDESK_CONFIG_DIR 全部指向临时目录',
          'PATH=/usr/bin:/bin:/usr/sbin:/sbin',
          'GET /api/health → 200 · GET /api/kb/status → 200',
          'MCP --check（≥46 工具、核心工具齐全）· MCP --demo --check',
          'SIGTERM → 退出码 0 · 真实用户目录零触碰'
        ]
      },
      { id: 'summary', title: '一屏总结（commit / 本机版本 / .app SHA256 / 冒烟结果）' }
    ]
  };
}

export function buildPublicReleasePlan({
  version,
  currentVersion,
  relation,
  draft = false,
  winMode = 'ci',
  closeIssues = [],
  dryRun = true,
  notesFile = '',
  remote = 'origin',
  branch = 'main'
}) {
  const tag = `v${version}`;
  const closePreview = closeIssues.length
    ? `预览关闭 Issue：${closeIssues.map((issue) => `#${issue}`).join(', ')}（仅 --execute 且非 --draft 时执行）`
    : '不自动关闭任何 Issue';
  return {
    mode: 'public',
    dryRun,
    version,
    currentVersion,
    relation,
    tag,
    draft,
    winMode,
    closeIssues,
    notesFile,
    remote,
    branch,
    steps: [
      {
        id: 'version',
        title: `版本号校验与同步规划（${currentVersion} → ${version}，${relation}）`,
        commands: dryRun
          ? ['临时目录验证版本号同步，不改工作树']
          : [
              `git -c user.name=StudyDesk Release -c user.email=release@studydesk.dev commit -m "chore(release): ${tag}" -- <version-sync-files>`
            ]
      },
      {
        id: 'gates',
        title: '全仓门禁',
        commands: ['npm run typecheck', 'npm run build', 'npm test -- --maxWorkers=4']
      },
      {
        id: 'redline',
        title: '脱敏与开源合规硬门禁',
        commands: [
          'scripts/export-public-source.mjs（worktree 导出 + 敏感信息扫描）',
          'git log 提交头扫描（author/committer/commit message）',
          'LICENSE = GNU GPL-3.0 且 package.json license = GPL-3.0-only'
        ]
      },
      {
        id: 'macos-build',
        title: 'macOS 端构建与产物核验',
        commands: [
          'APPLE_SIGN_IDENTITY=- STUDYDESK_NOTARIZE=0 npm run package:mac:dmg',
          'codesign --verify --deep --strict dist-app/StudyDesk.app',
          `生成 SHA256SUMS-macos.txt（StudyDesk-${version}-macos-arm64.dmg）`
        ]
      },
      {
        id: 'windows-build',
        title:
          winMode === 'ci'
            ? 'Windows 端：GitHub Actions CI（离线核验 workflow + 图标 + 打包单测）'
            : winMode === 'local'
              ? 'Windows 端：本机 npm run package:win'
              : 'Windows 端：跳过（--win-mode skip）',
        commands:
          winMode === 'ci'
            ? [
                '校验 .github/workflows/build-windows.yml（tag / workflow_dispatch / Draft 追加上传）',
                '校验 7 尺寸 ICO + PNG 图标资源',
                'npm test -- tests/unit/windowsPackagingAcceptance.test.ts tests/unit/windowsPackagingAndFaultInjection.test.ts'
              ]
            : winMode === 'local'
              ? [
                  'npm run package:win',
                  'node scripts/package-win.mjs --verify-release-artifacts',
                  '生成 SHA256SUMS-windows.txt'
                ]
              : []
      },
      {
        id: 'notes',
        title: notesFile
          ? `Release Notes：使用自定义文件 ${notesFile}`
          : `Release Notes：按上一个 v* tag..HEAD 自动生成（${RELEASE_STAGE_DIR}/${tag}/RELEASE_NOTES.md）`
      },
      {
        id: 'publish',
        title: dryRun ? '发布执行（dry-run：仅打印计划，绝不 git push / gh release）' : '发布执行',
        commands: [
          `git tag ${tag}`,
          `git push ${remote} HEAD:refs/heads/${branch}`,
          `git push ${remote} refs/tags/${tag}`,
          `gh release create ${tag} <macOS DMG + SHA256SUMS-macos.txt${winMode === 'local' ? ' + Windows 产物' : ''}> --title "StudyDesk ${tag}" --notes-file ${RELEASE_STAGE_DIR}/${tag}/RELEASE_NOTES.md${draft ? ' --draft' : ''} --verify-tag`,
          ...(draft ? [`gh release edit ${tag} --draft=false  # Windows CI 附件挂齐后执行`] : []),
          closePreview
        ]
      }
    ]
  };
}

// ---------------------------------------------------------------------------
// macOS app replacement helpers
// ---------------------------------------------------------------------------

export function sha256File(filePath, fsImpl = fs) {
  const hash = crypto.createHash('sha256');
  const fd = fsImpl.openSync(filePath, 'r');
  try {
    const chunk = Buffer.alloc(1024 * 1024);
    let bytesRead = 0;
    while ((bytesRead = fsImpl.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      hash.update(chunk.subarray(0, bytesRead));
    }
  } finally {
    fsImpl.closeSync(fd);
  }
  return hash.digest('hex');
}

export function sha256Text(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

export function findStudyDeskProcesses(exec, appsDir = '/Applications') {
  const appBundle = path.join(appsDir, 'StudyDesk.app');
  const mainBinary = path.join(appBundle, 'Contents', 'MacOS', 'StudyDesk');
  const bundlePrefix = `${appBundle}${path.sep}`;
  const result = exec('/bin/ps', ['-axo', 'pid=,command='], { timeoutMs: 15_000 });
  if (result.status !== 0) return [];
  const pids = [];
  for (const line of (result.stdout ?? '').split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const command = match[2].trim();
    const executable = command.split(/\s+/)[0] ?? '';
    if (executable === mainBinary || executable.startsWith(bundlePrefix)) {
      if (pid !== process.pid) pids.push(pid);
    }
  }
  return pids;
}

export async function stopRunningStudyDesk({
  exec,
  appsDir = '/Applications',
  kill = process.kill.bind(process),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  timeoutMs = 5_000,
  dryRun = false,
  log = () => undefined
}) {
  const pids = findStudyDeskProcesses(exec, appsDir);
  if (pids.length === 0) return { stopped: [], remaining: [] };
  if (dryRun) {
    log(`dry-run：检测到运行中的 StudyDesk（PIDs: ${pids.join(', ')}），跳过退出与替换`);
    return { stopped: [], remaining: pids, skipped: true };
  }
  log(`温和退出运行中的 StudyDesk（PIDs: ${pids.join(', ')}）`);
  for (const pid of pids) {
    try {
      kill(pid, 'SIGTERM');
    } catch {
      // Process may have exited between scan and signal.
    }
  }
  const deadline = Date.now() + timeoutMs;
  let remaining = pids;
  while (remaining.length > 0 && Date.now() < deadline) {
    remaining = remaining.filter((pid) => {
      try {
        kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    });
    if (remaining.length > 0) await sleep(150);
  }
  if (remaining.length > 0) {
    log(`StudyDesk 未在 ${timeoutMs}ms 内退出，向原 PID 发送 SIGKILL：${remaining.join(', ')}`);
    for (const pid of remaining) {
      try {
        kill(pid, 'SIGKILL');
      } catch {
        // ignore
      }
    }
    await sleep(150);
  }
  return {
    stopped: pids,
    remaining: remaining.filter((pid) => {
      try {
        kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    })
  };
}

export function replaceAppAtomically({
  sourceApp,
  targetApp,
  exec,
  copyApp,
  fsImpl = fs,
  renameSync = fs.renameSync,
  log = () => undefined
}) {
  const parent = path.dirname(targetApp);
  const base = path.basename(targetApp);
  const stamp = `${process.pid}-${Date.now()}`;
  const staging = path.join(parent, `.${base}.staging-${stamp}`);
  const backup = path.join(parent, `.${base}.backup-${stamp}`);
  fsImpl.mkdirSync(parent, { recursive: true });
  const copy =
    copyApp ??
    ((src, dest) => {
      const result = exec('/usr/bin/ditto', [src, dest], { timeoutMs: 180_000 });
      if (result.status !== 0) {
        throw new ReleaseError(
          `ditto 复制 .app 失败：${(result.stderr || result.stdout || '').trim().slice(0, 400)}`
        );
      }
    });
  fsImpl.rmSync(staging, { recursive: true, force: true });
  log(`暂存新版本到同盘目录：${staging}`);
  copy(sourceApp, staging);
  if (!fsImpl.existsSync(staging)) {
    throw new ReleaseError(`暂存目录未生成：${staging}`);
  }
  const hadOld = fsImpl.existsSync(targetApp);
  let movedOld = false;
  try {
    if (hadOld) {
      log(`备份旧版本：${targetApp} → ${backup}`);
      renameSync(targetApp, backup);
      movedOld = true;
    }
    renameSync(staging, targetApp);
    if (movedOld) fsImpl.rmSync(backup, { recursive: true, force: true });
    return { ok: true, replaced: true, hadOld, staging, backup };
  } catch (error) {
    try {
      if (fsImpl.existsSync(staging)) fsImpl.rmSync(staging, { recursive: true, force: true });
      if (movedOld && !fsImpl.existsSync(targetApp) && fsImpl.existsSync(backup)) {
        renameSync(backup, targetApp);
        log('替换失败，已回滚旧版本');
      }
    } catch {
      // rollback best effort
    }
    throw error instanceof ReleaseError
      ? error
      : new ReleaseError(
          `原子替换 ${targetApp} 失败：${error instanceof Error ? error.message : String(error)}`
        );
  }
}

// ---------------------------------------------------------------------------
// Isolated install smoke test (hard timeout <= 60s)
// ---------------------------------------------------------------------------

export function snapshotRealUserDirs(homeDir, fsImpl = fs) {
  const candidates = [
    path.join(homeDir, 'Library', 'Application Support', 'StudyDesk'),
    path.join(homeDir, 'Library', 'Caches', 'io.studydesk.desktop'),
    path.join(homeDir, 'Library', 'Preferences', 'io.studydesk.desktop.plist'),
    path.join(homeDir, '.studydesk')
  ];
  return candidates.map((dir) => {
    try {
      const stat = fsImpl.lstatSync(dir);
      let entries = [];
      if (stat.isDirectory()) entries = fsImpl.readdirSync(dir).sort();
      return {
        path: dir,
        exists: true,
        isDirectory: stat.isDirectory(),
        mtimeMs: stat.mtimeMs,
        size: stat.size,
        entries
      };
    } catch {
      return { path: dir, exists: false };
    }
  });
}

function smokeEnv({ tmpRoot, tmpHome, tmpUserData, tmpVault, tmpConfig, tmpTmp }) {
  return {
    HOME: tmpHome,
    USER: 'studydesk-smoke',
    LOGNAME: 'studydesk-smoke',
    TMPDIR: tmpTmp,
    PATH: SMOKE_PATH,
    LANG: 'en_US.UTF-8',
    STUDYDESK_E2E_SILENT: '1',
    STUDYDESK_USER_DATA: tmpUserData,
    STUDYDESK_VAULT: tmpVault,
    STUDYDESK_CONFIG_DIR: tmpConfig,
    STUDYDESK_RECEIVER_PORT: '0',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    TMP: tmpTmp,
    TEMP: tmpTmp,
    CWD: tmpRoot
  };
}

export function parseMcpCheckOutput(output) {
  const text = String(output ?? '');
  const countMatch = /MCP 工具：(\d+)\s*个/.exec(text);
  if (!countMatch) {
    throw new ReleaseError(`MCP 自检输出缺少工具数量：\n${text.slice(-800)}`);
  }
  const toolCount = Number.parseInt(countMatch[1], 10);
  const listMatch = /MCP 工具：\d+\s*个[^\n]*?✓（([^）]+)）/.exec(text);
  const tools = listMatch
    ? listMatch[1]
        .split(',')
        .map((item) => item.trim())
        .filter(Boolean)
    : [];
  return { toolCount, tools, text };
}

export function assertMcpToolCoverage({ toolCount, tools, label }) {
  if (toolCount < MIN_MCP_TOOL_COUNT) {
    throw new ReleaseError(
      `${label}：MCP 工具数应 ≥ ${MIN_MCP_TOOL_COUNT}（47 或开启样本收集后 48），实际 ${toolCount}`
    );
  }
  if (tools.length === 0) {
    throw new ReleaseError(`${label}：MCP 自检输出缺少工具清单`);
  }
  const missing = REQUIRED_CORE_MCP_TOOLS.filter((name) => !tools.includes(name));
  if (missing.length > 0) {
    throw new ReleaseError(`${label}：MCP 缺少核心工具：${missing.join(', ')}`);
  }
}

export async function runIsolatedSmokeTest({ appPath, deps = {}, log = () => undefined }) {
  const fsImpl = deps.fsImpl ?? fs;
  const timeoutMs = Math.min(
    Number.isFinite(deps.smokeTimeoutMs) ? deps.smokeTimeoutMs : DEFAULT_SMOKE_TIMEOUT_MS,
    HARD_SMOKE_LIMIT_MS
  );
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const remainingMs = () => deadline - Date.now();
  const realHome = deps.homeDir ?? os.homedir();
  const tmpBase = deps.tmpDir ?? os.tmpdir();
  const tmpRoot = fsImpl.mkdtempSync(path.join(tmpBase, 'studydesk-smoke-'));
  const tmpHome = path.join(tmpRoot, 'home');
  const tmpUserData = path.join(tmpRoot, 'userdata');
  const tmpVault = path.join(tmpRoot, 'vault');
  const tmpConfig = path.join(tmpRoot, 'config');
  const tmpTmp = path.join(tmpRoot, 'tmp');
  for (const dir of [tmpHome, tmpUserData, tmpVault, tmpConfig, tmpTmp]) {
    fsImpl.mkdirSync(dir, { recursive: true });
  }
  const realBefore = snapshotRealUserDirs(realHome, fsImpl);
  const appExecutable = path.join(appPath, 'Contents', 'MacOS', 'StudyDesk');
  const appPayload = path.join(appPath, 'Contents', 'Resources', 'app');
  const mcpScript = path.join(appPayload, 'scripts', 'mcp.mjs');
  if (!fsImpl.existsSync(appExecutable)) {
    throw new ReleaseError(`冒烟失败：找不到可执行文件 ${appExecutable}`);
  }
  if (!fsImpl.existsSync(mcpScript)) {
    throw new ReleaseError(`冒烟失败：找不到打包版 MCP 脚本 ${mcpScript}`);
  }
  const env = smokeEnv({ tmpRoot, tmpHome, tmpUserData, tmpVault, tmpConfig, tmpTmp });
  const configFile = path.join(tmpUserData, 'config.json');
  const logFile = path.join(tmpUserData, 'studydesk.log');
  const sleep = deps.smokeSleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  let child = null;
  let exited = null;
  let stderrText = '';
  let stdoutText = '';
  let resolveExit;
  const exitedPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });
  try {
    child = spawn(appExecutable, [], {
      cwd: tmpRoot,
      env,
      stdio: ['ignore', 'pipe', 'pipe']
    });
    child.stdout?.on('data', (chunk) => {
      if (stdoutText.length < 64_000) stdoutText += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderrText.length < 64_000) stderrText += chunk.toString('utf8');
    });
    child.on('exit', (code, signal) => {
      exited = { code, signal: signal ? String(signal) : null };
      resolveExit(exited);
    });
    log('等待隔离安装版启动并写入临时 config.json / studydesk.log');
    let receiverUrl = '';
    let receiverToken = '';
    let loggedStarted = false;
    const startupDeadline = Math.min(
      deadline - 15_000,
      startedAt + Math.min(20_000, Math.floor(timeoutMs * 0.4))
    );
    while (Date.now() < startupDeadline) {
      if (exited) {
        throw new ReleaseError(
          `冒烟失败：StudyDesk 在启动阶段提前退出（code=${exited.code}, signal=${exited.signal}）\n${stderrText.slice(-800)}`
        );
      }
      if (fsImpl.existsSync(configFile)) {
        try {
          const parsed = JSON.parse(fsImpl.readFileSync(configFile, 'utf8'));
          if (typeof parsed.receiverUrl === 'string' && typeof parsed.receiverToken === 'string') {
            receiverUrl = parsed.receiverUrl;
            receiverToken = parsed.receiverToken;
          }
        } catch {
          // config.json is written atomically; retry.
        }
      }
      if (fsImpl.existsSync(logFile)) {
        try {
          const logText = fsImpl.readFileSync(logFile, 'utf8');
          if (logText.includes('"app-started"') || logText.includes('app-started')) {
            loggedStarted = true;
          }
        } catch {
          // ignore partial read
        }
      }
      if (receiverUrl && receiverToken && loggedStarted) break;
      await sleep(200);
    }
    if (!receiverUrl || !receiverToken) {
      throw new ReleaseError('冒烟失败：StudyDesk 未在预算内写出 receiverUrl / receiverToken');
    }
    if (!receiverUrl.startsWith('http://127.0.0.1:')) {
      throw new ReleaseError(`冒烟失败：receiverUrl 不是本机回环地址（${receiverUrl}）`);
    }
    if (!loggedStarted) {
      throw new ReleaseError('冒烟失败：studydesk.log 未出现 app-started');
    }
    const fetchImpl = deps.fetch ?? globalThis.fetch;
    if (typeof fetchImpl !== 'function') {
      throw new ReleaseError('冒烟失败：当前运行环境没有 fetch');
    }
    const deadlineFor = (ms) => Math.max(500, Math.min(ms, remainingMs()));
    async function fetchWithRetry(url, init, label) {
      let lastError = '';
      for (let attempt = 0; attempt < 20; attempt += 1) {
        if (remainingMs() < 2_000) break;
        try {
          const response = await fetchImpl(url, {
            ...init,
            signal: AbortSignal.timeout(deadlineFor(2_500))
          });
          const body = await response.json().catch(() => null);
          if (response.status === 200 && body && body.ok === true) return body;
          lastError = `${label} HTTP ${response.status}`;
        } catch (error) {
          lastError = `${label} ${error instanceof Error ? error.message : String(error)}`;
        }
        await sleep(250);
      }
      throw new ReleaseError(`冒烟失败：${lastError || `${label} 超时`}`);
    }
    await fetchWithRetry(`${receiverUrl}/api/health`, undefined, 'GET /api/health');
    const kb = await fetchWithRetry(
      `${receiverUrl}/api/kb/status`,
      { headers: { authorization: `Bearer ${receiverToken}` } },
      'GET /api/kb/status'
    );
    log('GET /api/health 200 · GET /api/kb/status 200');

    const mcpEnv = { ...env, ELECTRON_RUN_AS_NODE: '1' };
    const runMcp = (args, extraEnv, label) => {
      const reserve = label === 'MCP --check' ? 8_000 : 6_000;
      const budget = Math.min(15_000, Math.max(2_000, remainingMs() - reserve));
      const result = spawnSync(appExecutable, [mcpScript, ...args], {
        cwd: tmpRoot,
        encoding: 'utf8',
        env: { ...mcpEnv, ...extraEnv },
        timeout: budget,
        maxBuffer: 8 * 1024 * 1024
      });
      const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
      if (result.error) {
        throw new ReleaseError(`${label} 启动失败：${result.error.message}`);
      }
      if (result.status !== 0) {
        throw new ReleaseError(`${label} 退出码 ${result.status}：\n${output.slice(-1200)}`);
      }
      if (output.includes(receiverToken)) {
        throw new ReleaseError(`${label} 输出泄露了 receiverToken`);
      }
      return output;
    };

    const appMcpOutput = runMcp(['--check'], {}, 'MCP --check');
    const appMcp = parseMcpCheckOutput(appMcpOutput);
    assertMcpToolCoverage({ ...appMcp, label: 'MCP --check' });
    if (!appMcp.text.includes('结论：')) {
      throw new ReleaseError('MCP --check 输出缺少结论行');
    }

    const demoMcpOutput = runMcp(
      ['--demo', '--check'],
      { STUDYDESK_DEMO_DIR: path.join(tmpRoot, 'demo') },
      'MCP --demo --check'
    );
    const demoMcp = parseMcpCheckOutput(demoMcpOutput);
    assertMcpToolCoverage({ ...demoMcp, label: 'MCP --demo --check' });
    if (!demoMcp.text.includes('可连接')) {
      throw new ReleaseError('MCP --demo --check 未报告可连接');
    }
    log(`MCP 自检通过：${appMcp.toolCount} 个工具（demo ${demoMcp.toolCount} 个）`);

    const logText = fsImpl.readFileSync(logFile, 'utf8');
    if (!logText.includes('app-started')) {
      throw new ReleaseError('冒烟失败：studydesk.log 缺少 app-started');
    }
    if (
      logText.includes('uncaughtException') ||
      logText.includes('unhandledRejection') ||
      logText.includes('receiver-start-error')
    ) {
      throw new ReleaseError(
        '冒烟失败：studydesk.log 出现 uncaughtException / unhandledRejection / receiver-start-error'
      );
    }
    if (!logText.includes(tmpVault)) {
      throw new ReleaseError('冒烟失败：studydesk.log 未使用隔离 vault 路径');
    }
    if (stderrText.includes(receiverToken) || stdoutText.includes(receiverToken)) {
      throw new ReleaseError('冒烟失败：进程输出泄露了 receiverToken');
    }

    const exitBudget = Math.min(10_000, Math.max(1_000, remainingMs()));
    child.kill('SIGTERM');
    const exitInfo = await Promise.race([
      exitedPromise,
      sleep(exitBudget).then(() => {
        throw new ReleaseError(`冒烟失败：SIGTERM 后 ${exitBudget}ms 内未退出`);
      })
    ]);
    if (exitInfo.code !== 0) {
      throw new ReleaseError(
        `冒烟失败：SIGTERM 优雅退出码应为 0，实际 code=${exitInfo.code} signal=${exitInfo.signal}`
      );
    }

    const realAfter = snapshotRealUserDirs(realHome, fsImpl);
    const changed = realBefore.filter((entry, index) => {
      const after = realAfter[index];
      return (
        !after ||
        after.exists !== entry.exists ||
        after.mtimeMs !== entry.mtimeMs ||
        after.size !== entry.size ||
        JSON.stringify(after.entries) !== JSON.stringify(entry.entries)
      );
    });
    if (changed.length > 0) {
      throw new ReleaseError(
        `冒烟失败：真实用户目录被触碰（${changed.map((entry) => path.basename(entry.path)).join(', ')}）`
      );
    }
    const durationMs = Date.now() - startedAt;
    if (durationMs > HARD_SMOKE_LIMIT_MS) {
      throw new ReleaseError(`冒烟失败：耗时 ${durationMs}ms 超过 ${HARD_SMOKE_LIMIT_MS}ms 硬超时`);
    }
    return {
      ok: true,
      healthStatus: 200,
      kbStatus: 200,
      toolCount: appMcp.toolCount,
      demoToolCount: demoMcp.toolCount,
      tools: appMcp.tools,
      exitCode: exitInfo.code,
      durationMs,
      realDirsTouched: 0,
      kb: { ok: kb.ok === true }
    };
  } catch (error) {
    if (child && exited === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    if (error instanceof ReleaseError) throw error;
    throw new ReleaseError(`冒烟失败：${error instanceof Error ? error.message : String(error)}`);
  } finally {
    try {
      fsImpl.rmSync(tmpRoot, { recursive: true, force: true });
    } catch {
      // ignore cleanup failures
    }
  }
}

// ---------------------------------------------------------------------------
// Context + helpers shared by both orchestrators
// ---------------------------------------------------------------------------

function createContext(prefix, deps) {
  const stdout = deps.stdout ?? process.stdout;
  const stderr = deps.stderr ?? process.stderr;
  const now = deps.now ?? (() => new Date());
  const hhmmss = () => now().toTimeString().slice(0, 8);
  const log = (message) => {
    stdout.write(`[${hhmmss()}] [${prefix}] ${message}\n`);
  };
  const warn = (message) => {
    stderr.write(`[${hhmmss()}] [${prefix}] 警告：${message}\n`);
  };
  return {
    prefix,
    repoRoot: deps.repoRoot ?? process.cwd(),
    platform: deps.platform ?? process.platform,
    arch: deps.arch ?? process.arch,
    env: deps.env ?? process.env,
    stdout,
    stderr,
    now,
    log,
    warn
  };
}

function makeExec(deps, ctx) {
  if (typeof deps.exec !== 'function') {
    throw new ReleaseError('内部错误：缺少 deps.exec 实现（CLI 由 release.mjs 注入）');
  }
  const exec = (command, args = [], options = {}) => {
    const result = deps.exec(command, args, {
      cwd: options.cwd ?? ctx.repoRoot,
      env: options.env ?? ctx.env,
      timeoutMs: options.timeoutMs
    });
    return {
      status: typeof result?.status === 'number' ? result.status : 1,
      stdout: String(result?.stdout ?? ''),
      stderr: String(result?.stderr ?? ''),
      signal: result?.signal ?? null,
      error: result?.error ?? null
    };
  };
  return exec;
}

function runChecked(ctx, exec, label, command, args, options = {}) {
  const display = [command, ...args].join(' ');
  ctx.log(`› ${label ?? display}`);
  const startedAt = Date.now();
  const result = exec(command, args, options);
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  if (result.status !== 0) {
    const detail = `${result.stdout}\n${result.stderr}`.trim();
    const tail = detail.slice(-3000);
    throw new ReleaseError(`命令失败（退出码 ${result.status}）：${display}`, {
      details: tail ? [tail] : []
    });
  }
  ctx.log(`✓ ${label ?? display}（${elapsed}s）`);
  return result;
}

function assertStudyDeskRepo(repoRoot, fsImpl = fs) {
  const pkgPath = path.join(repoRoot, 'package.json');
  if (!fsImpl.existsSync(pkgPath)) {
    throw new ReleaseError(`当前目录不是 StudyDesk 仓库（缺少 package.json）：${repoRoot}`);
  }
  let pkg;
  try {
    pkg = JSON.parse(fsImpl.readFileSync(pkgPath, 'utf8'));
  } catch (error) {
    throw new ReleaseError(
      `package.json 无法解析：${error instanceof Error ? error.message : String(error)}`
    );
  }
  if (pkg.name !== 'studydesk' || pkg.productName !== 'StudyDesk') {
    throw new ReleaseError(
      `当前目录不是 StudyDesk 仓库（package.json name=${JSON.stringify(pkg.name)} productName=${JSON.stringify(pkg.productName)}）`
    );
  }
  return pkg;
}

function gitWorktreeStatus(exec, repoRoot) {
  const check = exec('git', ['-C', repoRoot, 'rev-parse', '--is-inside-work-tree'], {
    timeoutMs: 15_000
  });
  if (check.status !== 0 || check.stdout.trim() !== 'true') {
    throw new ReleaseError(`当前目录不在 git 工作树中：${repoRoot}`);
  }
  const status = exec(
    'git',
    ['-C', repoRoot, 'status', '--porcelain=v1', '--untracked-files=normal'],
    {
      timeoutMs: 30_000
    }
  );
  if (status.status !== 0) {
    throw new ReleaseError(`git status 失败：${status.stderr.trim().slice(0, 400)}`);
  }
  return status.stdout
    .split(/\r?\n/)
    .map((line) => line.trimEnd())
    .filter(Boolean);
}

function gitHead(exec, repoRoot) {
  const result = exec('git', ['-C', repoRoot, 'rev-parse', 'HEAD'], { timeoutMs: 15_000 });
  if (result.status !== 0) throw new ReleaseError('无法读取 git HEAD');
  return result.stdout.trim();
}

function ensureStageDirIgnored(exec, repoRoot, fsImpl = fs) {
  const check = exec('git', ['-C', repoRoot, 'check-ignore', '-q', `${RELEASE_STAGE_DIR}/`], {
    timeoutMs: 15_000
  });
  if (check.status === 0) return { ignored: true, method: 'git-ignore' };
  const excludeResult = exec('git', ['-C', repoRoot, 'rev-parse', '--git-path', 'info/exclude'], {
    timeoutMs: 15_000
  });
  if (excludeResult.status === 0) {
    const excludePath = path.resolve(repoRoot, excludeResult.stdout.trim());
    try {
      fsImpl.mkdirSync(path.dirname(excludePath), { recursive: true });
      const existing = fsImpl.existsSync(excludePath)
        ? fsImpl.readFileSync(excludePath, 'utf8')
        : '';
      if (!existing.split(/\r?\n/).some((line) => line.trim() === `${RELEASE_STAGE_DIR}/`)) {
        const prefix = existing && !existing.endsWith('\n') ? `${existing}\n` : existing;
        fsImpl.writeFileSync(excludePath, `${prefix}${RELEASE_STAGE_DIR}/\n`, 'utf8');
      }
      return { ignored: true, method: 'git-info-exclude' };
    } catch {
      // Fall through: we still stage explicit files only.
    }
  }
  return { ignored: false, method: 'none' };
}

function adhocPackageEnv(env) {
  const next = { ...env };
  for (const key of [
    'APPLE_ID',
    'APPLE_APP_SPECIFIC_PASSWORD',
    'APPLE_TEAM_ID',
    'APPLE_API_KEY',
    'APPLE_API_KEY_ID',
    'APPLE_API_ISSUER',
    'APPLE_SIGN_IDENTITY'
  ]) {
    delete next[key];
  }
  next.APPLE_SIGN_IDENTITY = '-';
  next.STUDYDESK_NOTARIZE = '0';
  next.STUDYDESK_MAKE_DMG = '';
  return next;
}

function verifyAdhocSignature(ctx, exec, appPath) {
  runChecked(ctx, exec, 'codesign --verify --deep --strict', '/usr/bin/codesign', [
    '--verify',
    '--deep',
    '--strict',
    appPath
  ]);
  const details = exec('/usr/bin/codesign', ['-dv', '--verbose=4', appPath], { timeoutMs: 30_000 });
  const signatureText = `${details.stdout}\n${details.stderr}`;
  if (details.status !== 0 || !/Signature=adhoc/i.test(signatureText)) {
    throw new ReleaseError(
      `验签失败：${appPath} 不是纯 ad-hoc 签名（禁止真实证书/钥匙串签名进入本流程）`
    );
  }
  ctx.log('✓ Signature=adhoc 校验通过');
}

function printSummary(ctx, title, entries) {
  const line = '='.repeat(78);
  ctx.stdout.write(`\n${line}\n${title}\n${line}\n`);
  for (const [key, value] of entries) {
    ctx.stdout.write(`  ${key}: ${value}\n`);
  }
  ctx.stdout.write(`${line}\n`);
}

function printPlan(ctx, plan) {
  ctx.log(
    plan.dryRun
      ? `执行计划（dry-run：只演练与校验，不产生任何远端/系统变更）`
      : '执行计划（--execute：将真实执行远端推送与发布）'
  );
  plan.steps.forEach((step, index) => {
    ctx.stdout.write(`  ${index + 1}. ${step.title}\n`);
    for (const command of step.commands ?? []) {
      ctx.stdout.write(`     $ ${command}\n`);
    }
    for (const note of step.notes ?? []) {
      ctx.stdout.write(`     · ${note}\n`);
    }
  });
}

// ---------------------------------------------------------------------------
// release:local orchestration
// ---------------------------------------------------------------------------

export async function runReleaseLocal(options = {}) {
  const deps = options.deps ?? {};
  const ctx = createContext('release:local', deps);
  const fsImpl = deps.fsImpl ?? fs;
  const exec = makeExec(deps, ctx);
  const opts = parseReleaseLocalArgs(options.argv ?? []);
  if (opts.help) {
    ctx.stdout.write(localUsage());
    return { ok: true, exitCode: 0, dryRun: opts.dryRun };
  }
  const appsDir = deps.appsDir ?? '/Applications';
  const targetApp = path.join(appsDir, 'StudyDesk.app');
  const distAppDir = path.join(ctx.repoRoot, 'dist-app');
  const distApp = path.join(distAppDir, 'StudyDesk.app');
  let distAppCleaned = false;
  let summary = null;

  try {
    ctx.log(`StudyDesk 本机快速刷新（${opts.dryRun ? 'dry-run' : 'execute'}）`);
    ctx.log('步骤 1/6 前置检查');
    assertStudyDeskRepo(ctx.repoRoot, fsImpl);
    const pkgVersion = readPackageVersion(ctx.repoRoot, fsImpl);
    if (ctx.platform !== 'darwin') {
      throw new ReleaseError(
        `release:local 仅支持 macOS（当前平台：${ctx.platform}）；本机快速刷新依赖 macOS .app 与 codesign`
      );
    }
    const dirty = gitWorktreeStatus(exec, ctx.repoRoot);
    if (dirty.length > 0 && !opts.allowDirty) {
      throw new ReleaseError(
        `git 工作树不干净（${dirty.length} 项变更）；请先提交，或显式传 --allow-dirty`,
        { details: dirty.slice(0, 20) }
      );
    }
    if (dirty.length > 0) ctx.warn(`工作树不干净（${dirty.length} 项），已按 --allow-dirty 继续`);
    const commit = gitHead(exec, ctx.repoRoot);
    const localLabel = localVersionLabel(pkgVersion, opts.localTag);
    printPlan(
      ctx,
      buildLocalReleasePlan({
        pkgVersion,
        localTag: opts.localTag,
        dryRun: opts.dryRun,
        skipTests: opts.skipTests,
        commit
      })
    );

    ctx.log('步骤 2/6 质量门禁');
    runChecked(ctx, exec, 'npm run typecheck', NPM_COMMAND, ['run', 'typecheck'], {
      timeoutMs: 300_000
    });
    runChecked(ctx, exec, 'npm run build', NPM_COMMAND, ['run', 'build'], {
      timeoutMs: 600_000
    });
    if (!opts.skipTests) {
      runChecked(
        ctx,
        exec,
        'npm test -- --maxWorkers=4',
        NPM_COMMAND,
        ['test', '--', '--maxWorkers=4'],
        { timeoutMs: 1_200_000 }
      );
    } else {
      ctx.warn('已按 --skip-tests 跳过 npm test');
    }

    ctx.log('步骤 3/6 纯 ad-hoc 打包与验签');
    runChecked(
      ctx,
      exec,
      'APPLE_SIGN_IDENTITY=- STUDYDESK_NOTARIZE=0 npm run package:mac',
      NPM_COMMAND,
      ['run', 'package:mac'],
      { timeoutMs: 900_000, env: adhocPackageEnv(ctx.env) }
    );
    if (!fsImpl.existsSync(distApp)) {
      throw new ReleaseError(`打包完成但未找到 ${distApp}`);
    }
    verifyAdhocSignature(ctx, exec, distApp);

    ctx.log('步骤 4/6 原子替换应用');
    if (opts.dryRun) {
      await stopRunningStudyDesk({
        exec,
        appsDir,
        sleep: deps.sleep,
        kill: deps.kill,
        log: ctx.log,
        dryRun: true
      });
      ctx.log(`dry-run：跳过写入 ${targetApp}（真实执行会温和退出旧实例并原子替换）`);
    } else {
      const stopped = await stopRunningStudyDesk({
        exec,
        appsDir,
        sleep: deps.sleep,
        kill: deps.kill,
        timeoutMs: deps.stopTimeoutMs ?? 5_000,
        log: ctx.log
      });
      if (stopped.remaining.length > 0) {
        throw new ReleaseError(`旧 StudyDesk 实例仍在运行：${stopped.remaining.join(', ')}`);
      }
      replaceAppAtomically({
        sourceApp: distApp,
        targetApp,
        exec,
        copyApp: deps.copyApp,
        fsImpl,
        renameSync: deps.renameSync,
        log: ctx.log
      });
      ctx.log(`✓ 已原子替换 ${targetApp}`);
      fsImpl.rmSync(distAppDir, { recursive: true, force: true });
      distAppCleaned = true;
    }

    ctx.log('步骤 5/6 隔离安装版静默冒烟（硬超时 ≤60s）');
    const smokeApp = opts.dryRun ? distApp : targetApp;
    const smokeRunner = deps.smokeTest ?? runIsolatedSmokeTest;
    const smoke = await smokeRunner({
      appPath: smokeApp,
      deps: {
        ...deps,
        homeDir: deps.homeDir ?? os.homedir(),
        smokeTimeoutMs: Math.min(
          deps.smokeTimeoutMs ?? DEFAULT_SMOKE_TIMEOUT_MS,
          HARD_SMOKE_LIMIT_MS
        )
      },
      log: ctx.log
    });
    if (!smoke || smoke.ok !== true) {
      throw new ReleaseError('冒烟测试未通过');
    }
    ctx.log(
      `✓ 冒烟通过：health=200 kb/status=200 MCP=${smoke.toolCount} 工具（demo ${smoke.demoToolCount ?? smoke.toolCount}）SIGTERM=${smoke.exitCode} 耗时 ${smoke.durationMs ?? '?'}ms`
    );

    const smokeMainBinary = path.join(smokeApp, 'Contents', 'MacOS', 'StudyDesk');
    const appMainSha256 = fsImpl.existsSync(smokeMainBinary)
      ? sha256File(smokeMainBinary, fsImpl)
      : '(未找到主文件)';

    if (!distAppCleaned) {
      fsImpl.rmSync(distAppDir, { recursive: true, force: true });
      distAppCleaned = true;
    }

    ctx.log('步骤 6/6 一屏总结');
    summary = {
      commit,
      pkgVersion,
      localLabel,
      appPath: opts.dryRun ? `${targetApp}（dry-run 未写入，仅验证 dist-app）` : targetApp,
      appMainSha256,
      smoke: {
        health: smoke.healthStatus,
        kb: smoke.kbStatus,
        tools: smoke.toolCount,
        demoTools: smoke.demoToolCount ?? smoke.toolCount,
        exitCode: smoke.exitCode,
        durationMs: smoke.durationMs
      }
    };
    printSummary(ctx, `release:local 摘要（${opts.dryRun ? 'dry-run' : '已安装'}）`, [
      ['commit', summary.commit],
      ['本机版本', `${summary.localLabel}（package.json ${pkgVersion}）`],
      ['应用路径', summary.appPath],
      ['.app 主文件 SHA256', summary.appMainSha256],
      [
        '冒烟结果',
        `health=${smoke.healthStatus} · kb/status=${smoke.kbStatus} · MCP=${smoke.toolCount}/${smoke.demoToolCount ?? smoke.toolCount} 工具 · SIGTERM=${smoke.exitCode}`
      ]
    ]);
    if (opts.dryRun) {
      ctx.log('dry-run 完成：未触碰 /Applications，未执行任何远端操作');
    } else {
      ctx.log('本机快速刷新完成');
    }
    return { ok: true, exitCode: 0, dryRun: opts.dryRun, summary };
  } catch (error) {
    const releaseError =
      error instanceof ReleaseError
        ? error
        : new ReleaseError(error instanceof Error ? error.message : String(error));
    ctx.stderr.write(
      `[${ctx.now().toTimeString().slice(0, 8)}] [release:local] 失败：${releaseError.message}\n`
    );
    for (const detail of releaseError.details ?? []) {
      ctx.stderr.write(`  ${detail}\n`);
    }
    if (!distAppCleaned) {
      try {
        fsImpl.rmSync(distAppDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }
    return { ok: false, exitCode: releaseError.exitCode ?? 1, error: releaseError };
  }
}

// ---------------------------------------------------------------------------
// release:public orchestration
// ---------------------------------------------------------------------------

function neutralIdentity(env, extraTerms, username) {
  const name = String(env.STUDYDESK_RELEASE_GIT_NAME ?? DEFAULT_NEUTRAL_IDENTITY.name).trim();
  const email = String(env.STUDYDESK_RELEASE_GIT_EMAIL ?? DEFAULT_NEUTRAL_IDENTITY.email).trim();
  if (!name || !email || !email.includes('@')) {
    throw new ReleaseError(
      '发布提交身份非法：需要 STUDYDESK_RELEASE_GIT_NAME 与含 @ 的 STUDYDESK_RELEASE_GIT_EMAIL'
    );
  }
  const violations = scanCommitHeaders(
    [
      {
        hash: 'identity',
        authorName: name,
        authorEmail: email,
        committerName: name,
        committerEmail: email,
        message: ''
      }
    ],
    { extraTerms, username }
  );
  if (violations.length > 0) {
    throw new ReleaseError(
      `发布提交身份未通过脱敏检查（规则：${[...new Set(violations.map((item) => item.rule))].join(', ')}）`
    );
  }
  return { name, email };
}

function buildPublicCommitArgs(identity) {
  return ['-c', `user.name=${identity.name}`, '-c', `user.email=${identity.email}`];
}

export async function runReleasePublic(options = {}) {
  const deps = options.deps ?? {};
  const ctx = createContext('release:public', deps);
  const fsImpl = deps.fsImpl ?? fs;
  const exec = makeExec(deps, ctx);
  const opts = parseReleasePublicArgs(options.argv ?? [], { platform: ctx.platform });
  if (opts.help) {
    ctx.stdout.write(publicUsage());
    return { ok: true, exitCode: 0, dryRun: true };
  }
  const tempRoots = [];
  const makeTemp = (prefix) => {
    const dir = fsImpl.mkdtempSync(path.join(deps.tmpDir ?? os.tmpdir(), prefix));
    tempRoots.push(dir);
    return dir;
  };
  const username =
    deps.username ??
    (() => {
      try {
        return os.userInfo().username;
      } catch {
        return '';
      }
    })();
  const hostname =
    deps.hostname ??
    (() => {
      try {
        return os.hostname();
      } catch {
        return '';
      }
    })();
  const extraTerms = collectRuntimeRedlineTerms({ username, hostname });
  const tag = `v${opts.version}`;
  const stageRoot = path.join(ctx.repoRoot, RELEASE_STAGE_DIR, tag);
  const distAppDir = path.join(ctx.repoRoot, 'dist-app');
  let keepStage = opts.dryRun;
  let stageNotesPath = '';

  try {
    ctx.log(`StudyDesk 公开双端发版 ${tag}（${opts.dryRun ? 'dry-run' : '--execute'}）`);
    assertStudyDeskRepo(ctx.repoRoot, fsImpl);
    const currentVersion = readPackageVersion(ctx.repoRoot, fsImpl);
    const change = classifyVersionChange(currentVersion, opts.version);
    if (change.warning) ctx.warn(change.warning);
    const dirty = gitWorktreeStatus(exec, ctx.repoRoot);
    if (opts.execute && dirty.length > 0) {
      throw new ReleaseError(
        `--execute 要求干净工作树（${dirty.length} 项变更）；请先提交后再发布`,
        { details: dirty.slice(0, 20) }
      );
    }
    if (dirty.length > 0) {
      ctx.warn(`工作树有 ${dirty.length} 项未提交变更：dry-run 将按当前工作树内容做导出扫描`);
    }
    const remoteInfo = resolveRemoteInfo(exec, ctx.repoRoot, {
      remote: opts.remote,
      branch: opts.branch
    });
    if (!remoteInfo.exists) {
      if (opts.execute) {
        throw new ReleaseError(
          `未检测到可用远端 ${JSON.stringify(remoteInfo.remote)}；请配置公开远端或传 --remote <name>`
        );
      }
      ctx.warn(
        `未检测到可用远端 ${JSON.stringify(remoteInfo.remote)}：dry-run 继续，但 --execute 前必须配置 --remote`
      );
    }
    if (!remoteInfo.repoSlug) {
      if (opts.execute) {
        throw new ReleaseError(
          `无法从远端 URL 解析 GitHub owner/repo：${remoteInfo.url || '(空)'}；gh release 需要 GitHub 远端`
        );
      }
      ctx.warn('无法从远端 URL 解析 GitHub owner/repo：gh release 命令中的 --repo 将缺失');
    }
    ctx.log(
      `目标仓库：${remoteInfo.url || '(未配置)'} · 远端 ${remoteInfo.remote} · 分支 ${remoteInfo.branch}${remoteInfo.repoSlug ? ` · repo ${remoteInfo.repoSlug}` : ''}`
    );
    const previousTag = resolvePreviousTag(exec, ctx.repoRoot);
    ctx.log(`上一个 v* tag：${previousTag ?? '(无，将按全部历史生成草稿)'}`);
    printPlan(
      ctx,
      buildPublicReleasePlan({
        version: opts.version,
        currentVersion,
        relation: change.relation,
        draft: opts.draft,
        winMode: opts.winMode,
        closeIssues: opts.closeIssues,
        dryRun: opts.dryRun,
        notesFile: opts.notesFile,
        remote: remoteInfo.remote,
        branch: opts.branch
      })
    );

    // 1. Version validation + sync
    ctx.log('步骤 1/6 版本号校验与同步规划');
    const syncPlan = planVersionSync({
      repoRoot: ctx.repoRoot,
      currentVersion,
      nextVersion: opts.version
    });
    for (const line of renderVersionSyncPreview(syncPlan)) ctx.stdout.write(`${line}\n`);
    let releaseCommit = gitHead(exec, ctx.repoRoot);
    if (opts.execute) {
      assertVersionSyncPlan(syncPlan);
      if (!syncPlan.unchanged) {
        const identity = neutralIdentity(ctx.env, extraTerms, username);
        const written = applyVersionSync({
          repoRoot: ctx.repoRoot,
          plan: syncPlan,
          fsImpl
        });
        const message = `chore(release): ${tag}`;
        runChecked(ctx, exec, `git add -- ${written.join(' ')}`, 'git', [
          '-C',
          ctx.repoRoot,
          'add',
          '--',
          ...written
        ]);
        runChecked(ctx, exec, `git commit -m "${message}"`, 'git', [
          '-C',
          ctx.repoRoot,
          ...buildPublicCommitArgs(identity),
          'commit',
          '-m',
          message,
          '--',
          ...written
        ]);
        releaseCommit = gitHead(exec, ctx.repoRoot);
        ctx.log(`✓ 版本号同步提交：${releaseCommit.slice(0, 12)}（${written.length} 个文件）`);
      } else {
        ctx.warn('版本号已与目标一致：跳过版本号同步提交');
      }
    } else {
      verifyVersionSyncInTempDir({
        repoRoot: ctx.repoRoot,
        currentVersion,
        nextVersion: opts.version,
        fsImpl,
        tmpDir: deps.tmpDir ?? os.tmpdir()
      });
      ctx.log('✓ 临时目录验证版本号同步通过（未改工作树）');
    }

    // 2. Full repository gates
    ctx.log('步骤 2/6 全仓门禁');
    runChecked(ctx, exec, 'npm run typecheck', NPM_COMMAND, ['run', 'typecheck'], {
      timeoutMs: 300_000
    });
    runChecked(ctx, exec, 'npm run build', NPM_COMMAND, ['run', 'build'], {
      timeoutMs: 600_000
    });
    runChecked(
      ctx,
      exec,
      'npm test -- --maxWorkers=4',
      NPM_COMMAND,
      ['test', '--', '--maxWorkers=4'],
      { timeoutMs: 1_200_000 }
    );

    // 3. Redline + open-source compliance hard gates
    ctx.log('步骤 3/6 脱敏与开源合规硬门禁');
    const exportOut = makeTemp('studydesk-public-export-');
    const exportGate = runPublicExportGate({
      repoRoot: ctx.repoRoot,
      outDir: exportOut,
      extraTerms,
      fsImpl
    });
    if (!exportGate.ok) {
      throw new ReleaseError(
        `开源导出与敏感信息扫描未通过：${exportGate.violations.length} 项违规`,
        {
          details: exportGate.violations
            .slice(0, 40)
            .map((violation) =>
              violation.file
                ? `[${violation.rule}] ${violation.file}${violation.line ? `:${violation.line}` : ''}`
                : `[${violation.rule}] ${violation.detail ?? ''}`
            )
        }
      );
    }
    ctx.log(
      `✓ export-public-source 扫描通过：${exportGate.fileCount} 个文件，0 违规（已剔除 ${exportGate.excludedCount} 项）`
    );

    const ranges = resolveCommitScanRanges(exec, ctx.repoRoot, {
      previousTag,
      remote: remoteInfo.exists ? remoteInfo.remote : '',
      branch: opts.branch
    });
    const commitMap = new Map();
    for (const range of ranges) {
      for (const commit of collectCommits(exec, ctx.repoRoot, range)) {
        commitMap.set(commit.hash, commit);
      }
    }
    const commits = [...commitMap.values()];
    const headerViolations = scanCommitHeaders(commits, { extraTerms, username });
    if (headerViolations.length > 0) {
      throw new ReleaseError(
        `提交头脱敏门禁未通过：${headerViolations.length} 处潜在泄露（范围：${ranges.join(' / ')}）`,
        {
          details: [
            ...headerViolations
              .slice(0, 40)
              .map(
                (violation) =>
                  `${violation.hash.slice(0, 10)} [${violation.rule}] ${violation.field}`
              ),
            '修复建议：使用基于 export:public 导出的洁净分支发布，不要在公开远端携带本机/私域提交元信息'
          ]
        }
      );
    }
    ctx.log(`✓ 提交头扫描通过：${commits.length} 条提交零泄露（${ranges.join(' / ')}）`);

    const licenseCheck = validateLicenseCompliance({ repoRoot: ctx.repoRoot, fsImpl });
    if (!licenseCheck.ok) {
      throw new ReleaseError('开源许可证硬门禁未通过', { details: licenseCheck.problems });
    }
    ctx.log('✓ LICENSE 为 GNU GPL-3.0 且 package.json license = GPL-3.0-only');

    // 4. Dual-platform builds
    ctx.log('步骤 4/6 双端构建与产物核验');
    const buildVersion = opts.execute ? opts.version : readPackageVersion(ctx.repoRoot, fsImpl);
    if (!opts.execute && buildVersion !== opts.version) {
      ctx.warn(
        `dry-run 不修改工作树：macOS 打包使用当前 package.json 版本 ${buildVersion}（execute 会先同步为 ${opts.version}）`
      );
    }
    runChecked(
      ctx,
      exec,
      'APPLE_SIGN_IDENTITY=- STUDYDESK_NOTARIZE=0 npm run package:mac:dmg',
      NPM_COMMAND,
      ['run', 'package:mac:dmg'],
      { timeoutMs: 900_000, env: adhocPackageEnv(ctx.env) }
    );
    const builtApp = path.join(distAppDir, 'StudyDesk.app');
    if (!fsImpl.existsSync(builtApp)) {
      throw new ReleaseError(`macOS 打包完成但未找到 ${builtApp}`);
    }
    verifyAdhocSignature(ctx, exec, builtApp);
    const dmgName = `StudyDesk-${buildVersion}-macos-arm64.dmg`;
    const dmgPath = path.join(distAppDir, dmgName);
    if (!fsImpl.existsSync(dmgPath)) {
      throw new ReleaseError(`macOS DMG 未生成：${dmgPath}`);
    }
    const dmgSha = sha256File(dmgPath, fsImpl);
    ctx.log(`✓ macOS DMG：${dmgName}（sha256 ${dmgSha}）`);

    fsImpl.rmSync(stageRoot, { recursive: true, force: true });
    fsImpl.mkdirSync(stageRoot, { recursive: true });
    const ignoreState = ensureStageDirIgnored(exec, ctx.repoRoot, fsImpl);
    ctx.log(
      `临时发布目录：${path.relative(ctx.repoRoot, stageRoot)}（${ignoreState.ignored ? `已忽略：${ignoreState.method}` : '未确认忽略，仅显式暂存文件'}）`
    );
    const stagedDmg = path.join(stageRoot, dmgName);
    fsImpl.copyFileSync(dmgPath, stagedDmg);
    const macSumsPath = path.join(stageRoot, 'SHA256SUMS-macos.txt');
    fsImpl.writeFileSync(macSumsPath, `${dmgSha}  ${dmgName}\n`, 'utf8');
    const macAssets = [stagedDmg, macSumsPath];

    let windowsAssets = [];
    if (opts.winMode === 'ci') {
      const workflowPath = path.join(ctx.repoRoot, '.github', 'workflows', 'build-windows.yml');
      if (!fsImpl.existsSync(workflowPath)) {
        throw new ReleaseError('win-mode=ci 需要 .github/workflows/build-windows.yml');
      }
      const problems = validateWindowsReleaseWorkflow(fsImpl.readFileSync(workflowPath, 'utf8'));
      if (problems.length > 0) {
        throw new ReleaseError('Windows Release workflow 校验未通过', { details: problems });
      }
      const iconCheck = validateWindowsIconAssets(ctx.repoRoot, fsImpl);
      if (!iconCheck.ok) {
        throw new ReleaseError('Windows 图标资源校验未通过', { details: iconCheck.problems });
      }
      runChecked(
        ctx,
        exec,
        'npm test -- tests/unit/windowsPackagingAcceptance.test.ts tests/unit/windowsPackagingAndFaultInjection.test.ts --maxWorkers=4',
        NPM_COMMAND,
        [
          'test',
          '--',
          'tests/unit/windowsPackagingAcceptance.test.ts',
          'tests/unit/windowsPackagingAndFaultInjection.test.ts',
          '--maxWorkers=4'
        ],
        { timeoutMs: 300_000 }
      );
      ctx.log('✓ Windows CI 模式：workflow、7 尺寸 ICO 与离线打包单测均通过');
      ctx.log(
        `  触发方式：推送 tag ${tag} 自动触发 build-windows.yml（也可手动 gh workflow run build-windows.yml -f release_tag=${tag}）`
      );
      if (opts.draft) {
        ctx.log(
          `  Draft Release 创建后，Windows CI 将自动追加 .exe / 便携 ZIP / SHA256SUMS-windows.txt`
        );
      }
    } else if (opts.winMode === 'local') {
      if (ctx.platform !== 'win32') {
        throw new ReleaseError(
          `--win-mode local 仅支持 Windows 主机（当前平台：${ctx.platform}）；macOS 请用默认 --win-mode ci`
        );
      }
      runChecked(ctx, exec, 'npm run package:win', NPM_COMMAND, ['run', 'package:win'], {
        timeoutMs: 900_000
      });
      runChecked(
        ctx,
        exec,
        'node scripts/package-win.mjs --verify-release-artifacts',
        process.execPath,
        [path.join(ctx.repoRoot, 'scripts', 'package-win.mjs'), '--verify-release-artifacts'],
        { timeoutMs: 120_000 }
      );
      const winDir = path.join(distAppDir, 'win-x64');
      const portableZip = path.join(winDir, `StudyDesk-${buildVersion}-win-x64-portable.zip`);
      const installer = path.join(winDir, `StudyDesk-Setup-${buildVersion}-x64.exe`);
      for (const artifact of [portableZip, installer]) {
        if (!fsImpl.existsSync(artifact)) {
          throw new ReleaseError(`Windows 产物缺失：${artifact}`);
        }
      }
      const zipInfo = inspectZipCentralDirectory(fsImpl.readFileSync(portableZip));
      if (zipInfo.entryCount === 0 || !zipInfo.allUtf8Flagged) {
        throw new ReleaseError('Windows 便携 ZIP 条目未全部设置 UTF-8 标志（0x0800）');
      }
      const icoBuffer = fsImpl.readFileSync(
        path.join(ctx.repoRoot, 'resources', 'icons', 'StudyDesk.ico')
      );
      assertSevenSizeIco(icoBuffer);
      const portableSha = sha256File(portableZip, fsImpl);
      const installerSha = sha256File(installer, fsImpl);
      const sumsName = 'SHA256SUMS-windows.txt';
      const stagedSums = path.join(stageRoot, sumsName);
      fsImpl.writeFileSync(
        stagedSums,
        `${installerSha}  StudyDesk-Setup-${buildVersion}-x64.exe\n${portableSha}  StudyDesk-${buildVersion}-win-x64-portable.zip\n`,
        'utf8'
      );
      const stagedZip = path.join(stageRoot, path.basename(portableZip));
      const stagedExe = path.join(stageRoot, path.basename(installer));
      fsImpl.copyFileSync(portableZip, stagedZip);
      fsImpl.copyFileSync(installer, stagedExe);
      windowsAssets = [stagedExe, stagedZip, stagedSums];
      ctx.log(
        `✓ Windows 本机产物核验通过：IPA 7 尺寸 ICO、UTF-8 ZIP（${zipInfo.entryCount} 项）、NSIS 与 SHA256SUMS-windows.txt`.replace(
          'IPA ',
          ''
        )
      );
    } else {
      ctx.warn('已按 --win-mode skip 跳过 Windows 产物（Release 将只有 macOS 附件）');
    }

    // 5. Release notes
    ctx.log('步骤 5/6 Release Notes 草稿');
    let notesText;
    if (opts.notesFile) {
      const resolvedNotes = path.resolve(ctx.repoRoot, opts.notesFile);
      if (!fsImpl.existsSync(resolvedNotes)) {
        throw new ReleaseError(`--notes-file 不存在：${opts.notesFile}`);
      }
      notesText = fsImpl.readFileSync(resolvedNotes, 'utf8');
      if (!notesText.trim()) throw new ReleaseError('--notes-file 内容为空');
      const notesViolations = scanTextForRedlines(notesText, { extraTerms, username });
      if (notesViolations.length > 0) {
        throw new ReleaseError('自定义 Release Notes 未通过脱敏检查', {
          details: notesViolations
            .slice(0, 20)
            .map((violation) => `第 ${violation.line} 行 [${violation.rule}]`)
        });
      }
      ctx.log(`✓ 自定义 Release Notes 已通过脱敏检查：${opts.notesFile}`);
    } else {
      const notesRange = previousTag ? `${previousTag}..HEAD` : 'HEAD';
      const notesCommits = collectCommits(exec, ctx.repoRoot, notesRange);
      notesText = generateReleaseNotes({
        version: opts.version,
        previousTag,
        commits: notesCommits,
        closeIssues: opts.closeIssues,
        repoSlug: remoteInfo.repoSlug,
        date: ctx.now().toISOString().slice(0, 10),
        extraTerms,
        username
      });
      ctx.log(`✓ 已按 ${notesRange} 生成双语 Release Notes（${notesCommits.length} 条提交）`);
    }
    stageNotesPath = path.join(stageRoot, 'RELEASE_NOTES.md');
    fsImpl.writeFileSync(stageNotesPath, notesText, 'utf8');
    ctx.log(`Release Notes：${path.relative(ctx.repoRoot, stageNotesPath)}`);
    if (opts.closeIssues.length > 0) {
      ctx.log(
        `Issue 关闭预览：${opts.closeIssues.map((issue) => `#${issue}`).join(', ')}（${
          opts.execute && !opts.draft
            ? '发布完成后将统一评论并关闭'
            : 'dry-run 或 --draft：仅预览，不会关闭'
        }）`
      );
    }

    // 6. Publish (only with --execute)
    ctx.log('步骤 6/6 发布执行');
    const publishArgs = [
      'release',
      'create',
      tag,
      ...macAssets,
      ...windowsAssets,
      '--title',
      `StudyDesk ${tag}`,
      '--notes-file',
      stageNotesPath,
      ...(opts.draft ? ['--draft'] : []),
      '--verify-tag',
      ...(remoteInfo.repoSlug ? ['--repo', remoteInfo.repoSlug] : [])
    ];
    const releaseUrl = remoteInfo.repoSlug
      ? `https://github.com/${remoteInfo.repoSlug}/releases/tag/${tag}`
      : `(GitHub Release ${tag})`;
    let published = false;
    if (opts.execute) {
      if (remoteInfo.exists) {
        const tagExists = exec(
          'git',
          ['-C', ctx.repoRoot, 'rev-parse', '--verify', '--quiet', `refs/tags/${tag}`],
          {
            timeoutMs: 15_000
          }
        );
        if (tagExists.status === 0) {
          throw new ReleaseError(`本地 tag ${tag} 已存在；请确认是否重复发布`);
        }
        runChecked(ctx, exec, `git tag ${tag}`, 'git', ['-C', ctx.repoRoot, 'tag', tag]);
        runChecked(
          ctx,
          exec,
          `git push ${remoteInfo.remote} HEAD:refs/heads/${opts.branch}`,
          'git',
          ['-C', ctx.repoRoot, 'push', remoteInfo.remote, `HEAD:refs/heads/${opts.branch}`],
          { timeoutMs: 300_000 }
        );
        runChecked(
          ctx,
          exec,
          `git push ${remoteInfo.remote} refs/tags/${tag}`,
          'git',
          ['-C', ctx.repoRoot, 'push', remoteInfo.remote, `refs/tags/${tag}`],
          { timeoutMs: 300_000 }
        );
        runChecked(ctx, exec, `gh ${publishArgs.join(' ')}`, 'gh', publishArgs, {
          timeoutMs: 600_000
        });
        published = true;
        ctx.log(`✓ GitHub Release 已创建${opts.draft ? '（Draft）' : ''}：${releaseUrl}`);
      } else {
        throw new ReleaseError(`远端 ${remoteInfo.remote} 不存在，无法 push`);
      }
      if (!opts.draft && opts.closeIssues.length > 0) {
        for (const issue of opts.closeIssues) {
          runChecked(
            ctx,
            exec,
            `gh issue close #${issue}`,
            'gh',
            [
              'issue',
              'close',
              String(issue),
              '--repo',
              remoteInfo.repoSlug,
              '--comment',
              `Released in ${releaseUrl}`
            ],
            { timeoutMs: 120_000 }
          );
        }
        ctx.log(`✓ 已评论并关闭 Issue：${opts.closeIssues.map((issue) => `#${issue}`).join(', ')}`);
      }
    } else {
      ctx.log('dry-run：以下命令不会执行：');
      ctx.stdout.write(`  $ git tag ${tag}\n`);
      ctx.stdout.write(`  $ git push ${remoteInfo.remote} HEAD:refs/heads/${opts.branch}\n`);
      ctx.stdout.write(`  $ git push ${remoteInfo.remote} refs/tags/${tag}\n`);
      ctx.stdout.write(`  $ gh ${publishArgs.join(' ')}\n`);
      if (opts.closeIssues.length > 0) {
        ctx.stdout.write(
          `  $ # ${opts.draft ? '--draft：' : ''}仅预览关闭 Issue：${opts.closeIssues.map((issue) => `#${issue}`).join(', ')}（dry-run 不执行）\n`
        );
      }
    }

    if (opts.draft && opts.winMode === 'ci') {
      ctx.stdout.write(`\n  Windows CI 附件挂齐后，运行以下一行指令正式公开：\n`);
      ctx.stdout.write(`    gh release edit ${tag} --draft=false\n\n`);
      ctx.stdout.write(
        `  进度查看：gh run list --workflow build-windows.yml${remoteInfo.repoSlug ? ` --repo ${remoteInfo.repoSlug}` : ''}\n`
      );
      ctx.stdout.write(
        `  Windows CI 将追加上传：StudyDesk-Setup-${opts.version}-x64.exe、StudyDesk-${opts.version}-win-x64-portable.zip、SHA256SUMS-windows.txt\n`
      );
    }

    if (opts.dryRun) {
      ctx.stdout.write('\n---------- Release Notes 预览 ----------\n');
      ctx.stdout.write(notesText.endsWith('\n') ? notesText : `${notesText}\n`);
      ctx.stdout.write('---------- Release Notes 结束 ----------\n\n');
    }

    printSummary(ctx, `release:public 摘要（${opts.dryRun ? 'dry-run' : '--execute'}）`, [
      ['版本', `${tag}（当前 ${currentVersion}，${change.relation}）`],
      [
        '目标',
        `${remoteInfo.remote} → ${opts.branch} · ${remoteInfo.url || '(未配置远端)'}${remoteInfo.repoSlug ? ` · ${remoteInfo.repoSlug}` : ''}`
      ],
      ['提交', opts.execute ? releaseCommit : `${releaseCommit}（dry-run 未创建版本提交）`],
      ['Release Notes', path.relative(ctx.repoRoot, stageNotesPath)],
      [
        'macOS 产物',
        `${dmgName} · sha256 ${dmgSha}${buildVersion !== opts.version ? `（dry-run 实际版本 ${buildVersion}）` : ''}`
      ],
      [
        'Windows 模式',
        opts.winMode === 'ci'
          ? 'ci（GitHub Actions 追加 .exe / 便携 ZIP / SHA256SUMS-windows.txt）'
          : opts.winMode === 'local'
            ? 'local（已本机打包并核验 .exe / 便携 ZIP / SHA256SUMS-windows.txt）'
            : 'skip（无 Windows 附件）'
      ],
      ['Draft Release', opts.draft ? '是' : '否'],
      [
        'Issue 关闭',
        opts.closeIssues.length === 0
          ? '无'
          : opts.execute && !opts.draft
            ? `已关闭 ${opts.closeIssues.join(', ')}`
            : `仅预览 ${opts.closeIssues.join(', ')}`
      ],
      ['发布状态', published ? '已创建 GitHub Release' : 'dry-run 未发布']
    ]);
    if (opts.execute) {
      keepStage = false;
      ctx.log('发布完成，已清理临时打包目录');
    } else {
      ctx.log('dry-run 完成：未执行 git commit / git push / gh release / gh issue');
    }
    return {
      ok: true,
      exitCode: 0,
      dryRun: opts.dryRun,
      published,
      tag,
      releaseCommit,
      notesPath: stageNotesPath,
      draft: opts.draft,
      winMode: opts.winMode,
      closeIssues: opts.closeIssues,
      releaseUrl: remoteInfo.repoSlug ? releaseUrl : null
    };
  } catch (error) {
    const releaseError =
      error instanceof ReleaseError
        ? error
        : new ReleaseError(error instanceof Error ? error.message : String(error));
    ctx.stderr.write(
      `[${ctx.now().toTimeString().slice(0, 8)}] [release:public] 失败：${releaseError.message}\n`
    );
    for (const detail of releaseError.details ?? []) {
      ctx.stderr.write(`  ${detail}\n`);
    }
    return {
      ok: false,
      exitCode: releaseError.exitCode ?? 1,
      error: releaseError,
      draft: opts.draft
    };
  } finally {
    for (const dir of tempRoots) {
      try {
        fsImpl.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup failure
      }
    }
    try {
      fsImpl.rmSync(distAppDir, { recursive: true, force: true });
    } catch {
      // ignore dist-app cleanup failure
    }
    if (!keepStage) {
      try {
        fsImpl.rmSync(stageRoot, { recursive: true, force: true });
      } catch {
        // ignore stage cleanup failure
      }
    }
  }
}

export function spawnSyncCommand(command, args = [], options = {}) {
  const timeout = Math.max(1_000, Math.min(options.timeoutMs ?? 120_000, 1_800_000));
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: 'utf8',
    timeout,
    maxBuffer: 64 * 1024 * 1024,
    windowsHide: true
  });
  return {
    status: typeof result.status === 'number' ? result.status : 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? (result.error ? result.error.message : ''),
    signal: result.signal ?? null,
    error: result.error ?? null
  };
}
