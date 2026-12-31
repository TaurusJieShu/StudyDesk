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
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';
import {
  computeBuildInfo,
  computeSourceTreeDigest,
  normalizeGitCommit,
  readBuildInfo
} from './build-info.mjs';
import {
  buildRedlineRules,
  exportPublicSource,
  isWhitelistedPublicPath,
  parseExtraRedlineTerms,
  resolveExtraRedlineTerms,
  scanExportedTree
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
  'write_note_asset',
  'list_notes',
  'export_material_pack',
  'list_distill_tasks',
  'mark_task_distilled',
  'get_task_coverage',
  'get_flashcards_summary',
  'list_due_flashcards',
  'export_anki_tsv',
  'list_packs',
  'get_manifest',
  'list_scenes',
  'get_transcript',
  'get_frame_at',
  'get_frames',
  'get_frame_region',
  'ocr_frame',
  'record_evidence',
  'list_evidence',
  'report_issue',
  'list_issues',
  'update_issue',
  'export_review_bundle',
  'search_knowledge_base',
  'practice_overview',
  'practice_upload_image',
  'practice_save_questions',
  'practice_find_questions',
  'practice_get_question_context',
  'practice_get_paper',
  'practice_get_grading_queue',
  'practice_record_results',
  'practice_correct_attempt',
  'practice_list_issues',
  'practice_manage_issue',
  'practice_get_blackboard',
  'practice_manage_blackboard',
  'practice_manage_organization',
  'desk_list_projects',
  'desk_upsert_project',
  'desk_list_items',
  'desk_upsert_items',
  'desk_reorder_items',
  'desk_update_item'
]);
// Kept as a compatibility alias for older callers; smoke checks derive the
// expected counts from the packaged shared catalog instead of this value.
export const MIN_MCP_TOOL_COUNT = REQUIRED_CORE_MCP_TOOLS.length;
export const OPTIONAL_MCP_TOOL_NAMES = Object.freeze(['mark_frame_feedback', 'get_frame_feedback']);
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

export function resolveLocalBuildMeta({
  pkgVersion,
  localTag = '',
  commit = '',
  gitCommitCount = 1,
  installedBuildInfo = null
}) {
  const safeCount =
    Number.isInteger(gitCommitCount) && gitCommitCount >= 1 ? gitCommitCount : 1;
  const installedSameVersion =
    installedBuildInfo && installedBuildInfo.version === pkgVersion ? installedBuildInfo : null;
  let localNumber = 1;
  if (localTag && isValidLocalTag(localTag)) {
    const fourth = Number.parseInt(localTag.split('.')[3] ?? '0', 10);
    if (Number.isInteger(fourth) && fourth >= 0 && fourth <= 65535) {
      localNumber = fourth;
    }
  } else if (installedSameVersion && installedSameVersion.localNumber >= 0) {
    localNumber = Math.min(65535, installedSameVersion.localNumber + 1);
  }
  const buildNumber = Math.max(safeCount, (installedBuildInfo?.buildNumber ?? 0) + 1);
  const info = computeBuildInfo({
    version: pkgVersion,
    channel: 'local',
    localNumber,
    buildNumber,
    gitCommit: commit
  });
  return {
    ...info,
    env: {
      STUDYDESK_BUILD_CHANNEL: info.channel,
      STUDYDESK_BUILD_LOCAL_NUMBER: String(info.localNumber),
      STUDYDESK_BUILD_NUMBER: String(info.buildNumber),
      STUDYDESK_BUILD_COMMIT: info.gitCommit
    }
  };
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
    draft: true,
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
  let sawDraft = false;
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
    } else if (arg === '--draft') {
      opts.draft = true;
      sawDraft = true;
    } else if (arg === '--no-draft' || arg === '--public') {
      opts.draft = false;
      sawDraft = true;
    } else if (arg === '--version') {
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
  if (platform === 'win32') {
    throw new ReleaseError(
      `release:public 需要 macOS 主机构建 macOS 产物（当前平台：win32）；Windows 主机的 --win-mode local 暂不可达，请改用 macOS 主机并按 --win-mode ci 派发 Windows CI`
    );
  }
  if (platform !== 'darwin') {
    throw new ReleaseError(
      `release:public 仅支持 macOS 主机（当前平台：${platform}）；公开双端发布必须构建并验收 macOS 产物`
    );
  }
  if (sawDryRun && sawExecute) {
    throw new ReleaseError('--dry-run 与 --execute 不能同时使用（默认即 dry-run）');
  }
  opts.dryRun = !opts.execute;
  if (!sawWinMode && platform !== 'win32') opts.winMode = 'ci';
  if (!sawDraft) opts.draft = true;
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
  if (opts.winMode === 'local') {
    throw new ReleaseError(
      `--win-mode local 暂不支持（当前平台：${platform}）；公开发布请使用 macOS 主机 --win-mode ci 或 --win-mode skip`
    );
  }
  opts.closeIssues = parseCloseIssues(rawCloseIssues);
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
  --local-tag      本地版本标签（v0.x.x.x，可选；写入 dist/build-info.json 末位并保持 package.json 3 段版本）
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

function optionalTextPatternTarget(file, patterns) {
  return {
    file,
    required: false,
    allowNoChange: true,
    apply(content, nextVersion, currentVersion) {
      let after = content;
      let occurrences = 0;
      for (const { regex } of patterns) {
        after = after.replace(regex, (match, old) => {
          occurrences += 1;
          return match.replace(old, nextVersion);
        });
      }
      return {
        after,
        oldVersion: currentVersion,
        occurrences: occurrences || 0
      };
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
  // Optional compatibility only: after #23 Lane B both files import the shared
  // constant, so an absent literal is healthy rather than a sync failure.
  optionalTextPatternTarget('scripts/notes-mcp-server.mjs', [
    { regex: /serverInfo: \{ name: 'studydesk-notes', version: '(\d+\.\d+\.\d+)' \}/ }
  ]),
  optionalTextPatternTarget('scripts/mcp.mjs', [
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
    allowNoChange: true,
    apply(content, nextVersion, currentVersion) {
      const regex = new RegExp(`(?<![0-9.])${escapeRegExp(currentVersion)}(?![0-9.])`, 'g');
      let hits = 0;
      const after = content.replace(regex, () => {
        hits += 1;
        return nextVersion;
      });
      // A merged Lane B may legitimately move a pinned version assertion to a
      // shared import. Never fail the release for an already-centralised pin.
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
        if (target.allowNoChange) continue;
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

/**
 * Parse `git ls-remote` output for a branch and a tag. Only exact refs are
 * accepted so output ordering cannot accidentally bind a tag to a branch.
 */
export function parseRemoteRefs(raw, { branch = 'main', tag = '' } = {}) {
  const refs = new Map();
  for (const line of String(raw ?? '').split(/\r?\n/)) {
    const match = /^([0-9a-f]{40}|[0-9a-f]{64})\s+(.+)$/.exec(line.trim());
    if (!match) continue;
    refs.set(match[2], match[1]);
  }
  return {
    branchSha: refs.get(`refs/heads/${branch}`) ?? null,
    tagSha: tag ? (refs.get(`refs/tags/${tag}^{}`) ?? refs.get(`refs/tags/${tag}`) ?? null) : null,
    refs
  };
}

export function formatTimedOutCommand(command, args = [], timeoutMs, signal = 'SIGTERM') {
  return new ReleaseError(
    `命令超时（预算 ${timeoutMs}ms，信号 ${signal ?? 'SIGTERM'}）：${[command, ...args].join(' ')}`
  );
}

export function createNeutralCommitEnv(baseEnv, identity) {
  return {
    ...baseEnv,
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email
  };
}

/**
 * Create one commit whose tree is exactly the exported snapshot and whose
 * single parent is the fetched public main SHA. The developer worktree and
 * local branches/tags are never touched.
 */
export function createPublicSnapshotCommit({
  exec,
  repoRoot,
  snapshotDir,
  includedFiles,
  parentSha,
  identity,
  message,
  frozenTree = null,
  env = process.env,
  tmpDir = os.tmpdir(),
  fsImpl = fs
}) {
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(String(parentSha ?? ''))) {
    throw new ReleaseError(`公开 main SHA 非法：${JSON.stringify(parentSha)}`);
  }
  if ((!Array.isArray(includedFiles) || includedFiles.length === 0) && !frozenTree?.treeSha) {
    throw new ReleaseError('导出快照为空，拒绝创建公开发布提交');
  }
  const indexPath =
    frozenTree?.indexPath ??
    path.join(fsImpl.mkdtempSync(path.join(tmpDir, 'studydesk-release-index-')), 'index');
  const gitEnv = {
    ...createNeutralCommitEnv(env, identity),
    GIT_INDEX_FILE: indexPath,
    GIT_WORK_TREE: snapshotDir
  };
  const git = (args, options = {}) =>
    exec('git', ['-C', repoRoot, ...args], {
      env: { ...gitEnv, ...(options.env ?? {}) },
      timeoutMs: options.timeoutMs ?? 60_000
    });
  const fail = (label, result) => {
    const detail = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`.trim().slice(-2000);
    throw new ReleaseError(`公开快照${label}失败`, {
      details: detail ? [detail] : []
    });
  };

  let treeSha = frozenTree?.treeSha ?? '';
  const expected = new Map(frozenTree?.entries ?? []);
  if (!treeSha) {
    const initialized = git(['read-tree', '--empty']);
    if (initialized.status !== 0) fail('空索引初始化', initialized);
    for (const rel of [...includedFiles].sort()) {
      const abs = path.join(snapshotDir, rel);
      let stat;
      try {
        stat = fsImpl.lstatSync(abs);
      } catch {
        throw new ReleaseError(`导出清单文件不存在：${rel}`);
      }
      if (!stat.isFile()) {
        throw new ReleaseError(`导出清单包含非普通文件：${rel}`);
      }
      const hashed = git(['hash-object', '-w', '--no-filters', '--', abs]);
      if (hashed.status !== 0) fail(`hash-object ${rel}`, hashed);
      const objectSha = hashed.stdout.trim();
      const mode = stat.mode & 0o111 ? '100755' : '100644';
      const recorded = git(['update-index', '--add', '--cacheinfo', `${mode},${objectSha},${rel}`]);
      if (recorded.status !== 0) fail(`update-index ${rel}`, recorded);
      expected.set(rel, { objectSha, mode });
    }
    const staged = git(['ls-files', '-z']);
    if (staged.status !== 0) fail('读取暂存清单', staged);
    const stagedFiles = staged.stdout.split('\0').filter(Boolean).sort();
    if (JSON.stringify(stagedFiles) !== JSON.stringify([...expected.keys()])) {
      throw new ReleaseError('公开快照索引包含非导出文件或遗漏导出文件', {
        details: [
          `期望 ${expected.size} 项，实际 ${stagedFiles.length} 项`,
          ...stagedFiles.filter((file) => !expected.has(file)).slice(0, 20)
        ]
      });
    }
    const tree = git(['write-tree']);
    if (tree.status !== 0) fail('write-tree', tree);
    treeSha = tree.stdout.trim();
  } else {
    const tree = git(['cat-file', '-t', treeSha]);
    if (tree.status !== 0 || tree.stdout.trim() !== 'tree') {
      throw new ReleaseError(`已冻结的导出树不存在或不是 tree：${treeSha}`);
    }
  }
  const storedTree = git(['ls-tree', '-r', '-z', treeSha]);
  if (storedTree.status !== 0) fail('读取导出树', storedTree);
  const expectedByGitPath = new Map(
    [...expected.entries()].map(([rel, value]) => [rel.replace(/\\/g, '/'), value])
  );
  const storedEntries = storedTree.stdout
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const match = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t(.+)$/.exec(line);
      if (!match) throw new ReleaseError(`无法解析导出树条目：${line.slice(0, 200)}`);
      return { mode: match[1], type: match[2], objectSha: match[3], path: match[4] };
    });
  if (storedEntries.length !== expectedByGitPath.size) {
    throw new ReleaseError('导出树条目数量与导出快照不一致（可能包含被忽略文件）');
  }
  for (const entry of storedEntries) {
    const want = expectedByGitPath.get(entry.path);
    if (
      !want ||
      entry.type !== 'blob' ||
      entry.mode !== want.mode ||
      entry.objectSha !== want.objectSha
    ) {
      throw new ReleaseError(`导出树条目与导出快照不一致：${entry.path}`);
    }
  }
  const created = git(['commit-tree', treeSha, '-p', parentSha, '-m', message]);
  if (created.status !== 0) fail('commit-tree', created);
  const releaseSha = created.stdout.trim();

  const parents = git(['rev-list', '--parents', '-n', '1', releaseSha]);
  if (parents.status !== 0) fail('父提交校验', parents);
  const parentFields = parents.stdout.trim().split(/\s+/);
  if (
    parentFields[0] !== releaseSha ||
    parentFields[1] !== parentSha ||
    parentFields.length !== 2
  ) {
    throw new ReleaseError('公开发布提交必须恰好只有一个父提交（公开 main）');
  }
  const commitTree = git(['rev-parse', `${releaseSha}^{tree}`]);
  if (commitTree.status !== 0 || commitTree.stdout.trim() !== treeSha) {
    throw new ReleaseError('公开发布提交树与导出快照不一致');
  }
  const treeListing = git(['ls-tree', '-r', '-z', treeSha]);
  if (treeListing.status !== 0) fail('读取提交树', treeListing);
  const treeEntries = treeListing.stdout
    .split('\0')
    .filter(Boolean)
    .map((line) => {
      const match = /^(\d{6}) (\w+) ([0-9a-f]{40,64})\t(.+)$/.exec(line);
      if (!match) throw new ReleaseError(`无法解析提交树条目：${line.slice(0, 200)}`);
      return { mode: match[1], type: match[2], objectSha: match[3], path: match[4] };
    });
  if (treeEntries.length !== expected.size) {
    throw new ReleaseError('提交树条目数量与导出快照不一致');
  }
  for (const entry of treeEntries) {
    const want = expected.get(entry.path);
    if (!want) {
      throw new ReleaseError(`提交树条目与导出快照不一致：${entry.path}`);
    }
    if (frozenTree?.treeSha) {
      if (entry.type !== 'blob' || entry.mode !== want.mode || entry.objectSha !== want.objectSha) {
        throw new ReleaseError(`提交树条目与已冻结快照不一致：${entry.path}`);
      }
      continue;
    }
    if (entry.type !== 'blob' || entry.mode !== want.mode) {
      throw new ReleaseError(`提交树条目与导出快照不一致：${entry.path}`);
    }
    const actualHash = git([
      'hash-object',
      '--no-filters',
      '--',
      path.join(snapshotDir, entry.path)
    ]);
    if (actualHash.status !== 0 || actualHash.stdout.trim() !== entry.objectSha) {
      throw new ReleaseError(`提交树文件内容与导出快照不一致：${entry.path}`);
    }
  }

  return {
    releaseSha,
    treeSha,
    parentSha,
    files: expected.size > 0 ? [...expected.keys()] : [...(frozenTree?.files ?? [])],
    indexPath,
    env: gitEnv,
    git
  };
}

export function buildAtomicPublicPushPlan({ remote, releaseSha, branch = 'main', tag }) {
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(String(releaseSha ?? ''))) {
    throw new ReleaseError(`发布 SHA 非法：${JSON.stringify(releaseSha)}`);
  }
  if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new ReleaseError(`发布 tag 非法：${JSON.stringify(tag)}`);
  }
  return {
    remote,
    releaseSha,
    branch,
    tag,
    args: [
      'push',
      '--atomic',
      '--no-follow-tags',
      remote,
      `${releaseSha}:refs/heads/${branch}`,
      `${releaseSha}:refs/tags/${tag}`
    ]
  };
}

/**
 * Freeze the scanned snapshot into a standalone git tree and index. The index
 * and tree are reused verbatim by createPublicSnapshotCommit so builds can
 * never leak into the published bytes.
 */
export function freezeSnapshotTree({
  exec,
  repoRoot,
  snapshotDir,
  includedFiles,
  env = process.env,
  tmpDir = os.tmpdir(),
  fsImpl = fs
}) {
  if (!Array.isArray(includedFiles) || includedFiles.length === 0) {
    throw new ReleaseError('导出快照为空，拒绝冻结发布树');
  }
  const indexPath = path.join(
    fsImpl.mkdtempSync(path.join(tmpDir, 'studydesk-release-tree-')),
    'index'
  );
  const gitEnv = {
    ...createNeutralCommitEnv(env, DEFAULT_NEUTRAL_IDENTITY),
    GIT_INDEX_FILE: indexPath,
    GIT_WORK_TREE: snapshotDir
  };
  const git = (args) => exec('git', ['-C', repoRoot, ...args], { env: gitEnv, timeoutMs: 60_000 });
  const fail = (label, result) => {
    const detail = `${result?.stdout ?? ''}\n${result?.stderr ?? ''}`.trim().slice(-2000);
    throw new ReleaseError(`冻结发布树${label}失败`, { details: detail ? [detail] : [] });
  };
  const initialized = git(['read-tree', '--empty']);
  if (initialized.status !== 0) fail('空索引初始化', initialized);
  const entries = new Map();
  for (const rel of [...includedFiles].sort()) {
    const abs = path.join(snapshotDir, rel);
    let stat;
    try {
      stat = fsImpl.lstatSync(abs);
    } catch {
      throw new ReleaseError(`导出清单文件不存在：${rel}`);
    }
    if (!stat.isFile()) throw new ReleaseError(`导出清单包含非普通文件：${rel}`);
    const hashed = git(['hash-object', '-w', '--no-filters', '--', abs]);
    if (hashed.status !== 0) fail(`hash-object ${rel}`, hashed);
    const objectSha = hashed.stdout.trim();
    if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(objectSha)) {
      throw new ReleaseError(`冻结发布树 hash-object 返回非法对象 SHA：${objectSha || '(空)'}`);
    }
    const mode = stat.mode & 0o111 ? '100755' : '100644';
    const recorded = git(['update-index', '--add', '--cacheinfo', `${mode},${objectSha},${rel}`]);
    if (recorded.status !== 0) fail(`update-index ${rel}`, recorded);
    entries.set(rel, { objectSha, mode });
  }
  const tree = git(['write-tree']);
  if (tree.status !== 0) fail('write-tree', tree);
  const treeSha = tree.stdout.trim();
  if (!/^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(treeSha)) {
    throw new ReleaseError(`冻结发布树 write-tree 返回非法树 SHA：${treeSha || '(空)'}`);
  }
  return { treeSha, entries, indexPath, env: gitEnv };
}

/**
 * Safe preview shown by dry-run: executable refspecs use placeholders only so
 * copying the line can never push a private development SHA.
 */
export function buildDryRunPushPreview({ remote, branch = 'main', tag }) {
  if (!tag || !/^v\d+\.\d+\.\d+$/.test(tag)) {
    throw new ReleaseError(`发布 tag 非法：${JSON.stringify(tag)}`);
  }
  return [
    'push',
    '--atomic',
    '--no-follow-tags',
    remote,
    `<releaseSha>:refs/heads/${branch}`,
    `<releaseSha>:refs/tags/${tag}`
  ];
}

export function verifyPublicReleaseGraph({
  exec,
  repoRoot,
  publicMainSha,
  releaseSha,
  tag,
  env = process.env,
  timeoutMs = 60_000
}) {
  const git = (args) => exec('git', ['-C', repoRoot, ...args], { env, timeoutMs });
  const range = git(['rev-list', '--count', `${publicMainSha}..${releaseSha}`]);
  if (range.status !== 0 || range.stdout.trim() !== '1') {
    throw new ReleaseError(`公开发布范围应恰好 1 条提交，实际 ${range.stdout.trim() || '未知'}`);
  }
  const parents = git(['rev-list', '--parents', '-n', '1', releaseSha]);
  const fields = parents.stdout.trim().split(/\s+/);
  if (fields[0] !== releaseSha || fields[1] !== publicMainSha || fields.length !== 2) {
    throw new ReleaseError('公开发布提交带有多个父提交或父提交不是 publicMainSha');
  }
  const localTag = git(['rev-parse', '--verify', '--quiet', `refs/tags/${tag}`]);
  if (localTag.status === 0) {
    throw new ReleaseError(`本地已存在同名标签 ${tag}；发布不得污染开发树标签`);
  }
  return { commitCount: 1, parentSha: publicMainSha, tag };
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

/**
 * Validate every configured push URL for the chosen remote. Git pushes to the
 * push URL, not the fetch URL; publishing to a different repository must be
 * rejected before any commit or push is created.
 */
export function resolvePushTargets(exec, repoRoot, remote) {
  const result = exec('git', ['-C', repoRoot, 'remote', 'get-url', '--push', '--all', remote], {
    timeoutMs: 15_000
  });
  if (result.status !== 0) {
    throw new ReleaseError(
      `无法读取远端 ${remote} 的 push URL：${(result.stderr || result.stdout || '').trim().slice(0, 400)}`
    );
  }
  const urls = String(result.stdout ?? '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (urls.length === 0) {
    throw new ReleaseError(`远端 ${remote} 未配置 push URL`);
  }
  const slugs = urls.map((url) => parseGitHubRepoSlug(url));
  return {
    urls: urls.map((url) => redactUrlCredentials(url)),
    rawUrls: urls,
    repoSlugs: slugs
  };
}

export function assertSinglePushTarget(pushTargets, expectedSlug, remote) {
  if (pushTargets.rawUrls.length !== 1) {
    throw new ReleaseError(
      `远端 ${remote} 配置了 ${pushTargets.rawUrls.length} 个 push 目标；发布必须只有一个 GitHub push URL`,
      { details: pushTargets.urls.map((url) => `push URL：${url}`) }
    );
  }
  const actualSlug = pushTargets.repoSlugs[0];
  if (!actualSlug || actualSlug.toLowerCase() !== String(expectedSlug ?? '').toLowerCase()) {
    throw new ReleaseError(
      `push URL 与 gh 目标仓库不一致：push ${actualSlug ?? '(无法解析)'}，gh ${expectedSlug ?? '(空)'}`
    );
  }
  return { url: pushTargets.urls[0], repoSlug: actualSlug };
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

export function runPublicExportGate({
  repoRoot,
  outDir,
  ref = 'HEAD',
  extraTerms = [],
  env = undefined,
  includedFiles = null
}) {
  const result = includedFiles
    ? exportPublicSource({
        repoRoot,
        mode: 'worktree',
        outDir,
        env,
        extraTerms
      })
    : exportPublicSource({
        repoRoot,
        mode: 'git-ref',
        ref,
        outDir,
        env,
        extraTerms
      });
  return {
    ok: result.ok,
    fileCount: result.includedCount,
    excludedCount: result.excludedCount,
    includedFiles: result.includedFiles,
    violations: result.violations
  };
}

export function syncExportedSnapshotVersion({
  snapshotDir,
  currentVersion,
  nextVersion,
  targets = VERSION_SYNC_TARGETS,
  fsImpl = fs
}) {
  if (currentVersion === nextVersion) {
    return { ok: true, changed: [], currentVersion, nextVersion };
  }
  const plan = planVersionSync({
    repoRoot: snapshotDir,
    currentVersion,
    nextVersion,
    targets,
    fsImpl
  });
  assertVersionSyncPlan(plan);
  const changed = applyVersionSync({ repoRoot: snapshotDir, plan, fsImpl });
  return { ok: true, changed, currentVersion, nextVersion };
}

export function assertSnapshotVersion(snapshotDir, expectedVersion, fsImpl = fs) {
  const pkg = JSON.parse(fsImpl.readFileSync(path.join(snapshotDir, 'package.json'), 'utf8'));
  const manifest = JSON.parse(
    fsImpl.readFileSync(path.join(snapshotDir, 'extension', 'manifest.json'), 'utf8')
  );
  if (pkg.version !== expectedVersion || manifest.version !== expectedVersion) {
    throw new ReleaseError(
      `导出快照版本与目标不一致：package.json=${pkg.version}, manifest=${manifest.version}, 期望=${expectedVersion}`
    );
  }
  if (pkg.private !== false) {
    throw new ReleaseError('导出快照 package.json 必须为 private=false');
  }
  return { version: expectedVersion };
}

export function assertSnapshotLicense(snapshotDir, fsImpl = fs) {
  const licensePath = path.join(snapshotDir, 'LICENSE');
  if (!fsImpl.existsSync(licensePath)) {
    throw new ReleaseError('导出快照缺少 LICENSE');
  }
  const text = fsImpl.readFileSync(licensePath, 'utf8');
  if (
    !/GNU GENERAL PUBLIC LICENSE/.test(text) ||
    !/Version 3, 29 June 2007/.test(text) ||
    !text.includes('END OF TERMS AND CONDITIONS')
  ) {
    throw new ReleaseError('导出快照 LICENSE 不是 GNU GPL-3.0 全文');
  }
  // Reuse the original compliance gate so package.json and package-lock.json
  // license fields are checked again on the snapshot before publishing.
  const compliance = validateLicenseCompliance({ repoRoot: snapshotDir, fsImpl });
  if (!compliance.ok) {
    throw new ReleaseError(`导出快照许可校验失败：${compliance.problems.join('；')}`, {
      details: compliance.problems
    });
  }
  return { license: 'GPL-3.0-only' };
}

export function scanFinalSnapshot({
  snapshotDir = null,
  extraTerms = [],
  env = process.env,
  username = '',
  notesText = ''
}) {
  const treeScan = snapshotDir
    ? scanExportedTree(snapshotDir, { extraTerms, env })
    : { ok: true, fileCount: 0, violations: [] };
  const notesViolations = scanTextForRedlines(notesText, { extraTerms, username });
  return {
    ok: treeScan.ok && notesViolations.length === 0,
    fileCount: treeScan.fileCount,
    violations: [
      ...treeScan.violations,
      ...notesViolations.map((item) => ({
        file: 'RELEASE_NOTES.md',
        line: item.line,
        rule: item.rule
      }))
    ]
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
  require(/release_tag:\s*\n(?:\s+[^\n]*\n)*?\s+required:\s*true\b/.test(
    code
  ), 'workflow_dispatch release_tag must be required');
  require(!/^\s{2}push:\s*$/m.test(
    code
  ), 'workflow should be explicit workflow_dispatch only (no tag-push double trigger)');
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
    'dist-app/win-x64/StudyDesk-Setup-${{ steps.verify_artifacts.outputs.version }}-x64.exe'
  ), 'workflow artifact upload should name the exact NSIS installer path');
  require(code.includes(
    'dist-app/win-x64/StudyDesk-${{ steps.verify_artifacts.outputs.version }}-win-x64-portable.zip'
  ), 'workflow artifact upload should name the exact portable ZIP path');
  require(code.includes(
    'dist-app/win-x64/SHA256SUMS-windows.txt'
  ), 'workflow should upload SHA256SUMS-windows.txt');
  require(code.includes(
    'StudyDesk-$version-win-x64-portable.zip'
  ), 'workflow scripts should use the exact portable ZIP name');
  require(code.includes(
    'StudyDesk-Setup-$version-x64.exe'
  ), 'workflow scripts should use the exact NSIS installer name');
  require(code.includes('SHA256SUMS-windows.txt'), 'workflow should upload SHA256SUMS-windows.txt');
  require(!/Copy-Item[^\n]*SHA256SUMS-windows\.txt/.test(
    code
  ), 'workflow must not copy a duplicate checksum file');
  require(/if\s*\(\s*\$tag\s*-ne\s*"v\$version"\s*\)/.test(
    code
  ), 'workflow must compare tag with package.json version');
  require(/Get-FileHash[^\n]*SHA256/.test(
    code
  ), 'workflow must recompute the external SHA256SUMS-windows.txt');
  require(/StudyDesk-Setup-\$version-x64\.exe[\s\S]*StudyDesk-\$version-win-x64-portable\.zip[\s\S]*SHA256SUMS-windows\.txt/.test(
    code
  ), 'workflow should upload exactly the three versioned assets');
  const artifactUploadStart = code.indexOf('- name: Upload workflow artifacts');
  const releaseUploadStart = code.indexOf('- name: Upload release assets');
  const artifactUploadBlock =
    artifactUploadStart >= 0 && releaseUploadStart > artifactUploadStart
      ? code.slice(artifactUploadStart, releaseUploadStart)
      : '';
  require(artifactUploadBlock.length > 0 &&
    !artifactUploadBlock.includes(
      'SHA256SUMS-win.txt'
    ), 'workflow artifact upload must not include internal SHA256SUMS-win.txt');
  require(!/\$expected\s*=\s*@\([\s\S]{0,500}?SHA256SUMS-win\.txt/.test(
    code
  ), 'release upload must not include internal SHA256SUMS-win.txt');
  require(!/^\s*-\s*StudyDesk-\*-win-x64-portable\.zip\s*$/m.test(
    code
  ), 'workflow must not upload portable ZIPs by wildcard');
  require(/git rev-parse HEAD/.test(code) &&
    /git rev-parse "\$tag\^\{commit\}"/.test(
      code
    ), 'workflow must check the tag commit matches the checked-out commit');
  require(/ref:\s*\$\{\{\s*inputs\.release_tag\s*\}\}/.test(
    code
  ), 'workflow checkout must target inputs.release_tag');
  require(/for\s*\([^)]*\$attempt/.test(code) &&
    /Start-Sleep\s+-Seconds\s+\d+/.test(
      code
    ), 'workflow should retry/wait briefly for the tag-triggered release to exist');
  return problems;
}

export function expectedWindowsReleaseAssets(version) {
  return [
    `StudyDesk-${version}-win-x64-portable.zip`,
    `StudyDesk-Setup-${version}-x64.exe`,
    'SHA256SUMS-windows.txt'
  ];
}

export function parseGhJsonOutput(raw, label) {
  try {
    return JSON.parse(String(raw ?? '').trim() || 'null');
  } catch (error) {
    throw new ReleaseError(
      `${label} 输出不是合法 JSON：${error instanceof Error ? error.message : String(error)}`
    );
  }
}

export function evaluateWindowsCiRuns(runs, releaseSha) {
  const matching = (Array.isArray(runs) ? runs : [])
    .filter((run) => run && run.headSha === releaseSha)
    .sort((left, right) => {
      const leftTime = String(left.createdAt ?? '');
      const rightTime = String(right.createdAt ?? '');
      if (leftTime !== rightTime) return leftTime < rightTime ? 1 : -1;
      return Number(right.databaseId ?? 0) - Number(left.databaseId ?? 0);
    });
  if (matching.length === 0) return { state: 'pending', run: null };
  const run = matching[0];
  if (run.status !== 'completed') return { state: 'pending', run };
  if (run.conclusion !== 'success') return { state: 'failed', run };
  return { state: 'success', run };
}

export function assertWindowsReleaseAssets(releaseView, version) {
  const expected = expectedWindowsReleaseAssets(version);
  const names = (Array.isArray(releaseView?.assets) ? releaseView.assets : []).map((asset) =>
    String(asset?.name ?? '')
  );
  if (names.includes('SHA256SUMS-win.txt')) {
    throw new ReleaseError('Release 中出现重复校验文件 SHA256SUMS-win.txt，拒绝公开');
  }
  const missing = expected.filter((name) => !names.includes(name));
  const duplicated = expected.filter((name) => names.filter((item) => item === name).length > 1);
  if (missing.length > 0 || duplicated.length > 0) {
    throw new ReleaseError('Windows Release 三件套核验失败', {
      details: [
        ...(missing.length ? [`缺少：${missing.join(', ')}`] : []),
        ...(duplicated.length ? [`重复：${duplicated.join(', ')}`] : []),
        `实际附件：${names.join(', ') || '(无)'}`
      ]
    });
  }
  return { ok: true, assets: expected };
}

export async function waitForWindowsRelease({
  exec,
  repoSlug,
  tag,
  version,
  releaseSha,
  timeoutMs = 30 * 60_000,
  intervalMs = 15_000,
  now = () => Date.now(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  log = () => undefined
}) {
  const deadline = now() + timeoutMs;
  const repoArgs = repoSlug ? ['--repo', repoSlug] : [];
  while (now() < deadline) {
    const runsResult = await exec.async(
      'gh',
      [
        'run',
        'list',
        '--workflow',
        'build-windows.yml',
        '--commit',
        releaseSha,
        '--limit',
        '20',
        '--json',
        'databaseId,headSha,status,conclusion,createdAt',
        ...repoArgs
      ],
      { timeoutMs: 30_000 }
    );
    if (runsResult.status !== 0) {
      throw new ReleaseError(
        `查询 Windows CI 运行失败：${(runsResult.stderr || runsResult.stdout || '').trim().slice(0, 400)}`
      );
    }
    const runs = parseGhJsonOutput(runsResult.stdout, 'gh run list');
    const evaluated = evaluateWindowsCiRuns(runs, releaseSha);
    if (evaluated.state === 'failed') {
      throw new ReleaseError(
        `Windows CI 未通过（run ${evaluated.run?.databaseId ?? '?'}，conclusion=${evaluated.run?.conclusion ?? 'unknown'}）；Draft Release 保留，未公开、未关单`
      );
    }
    if (evaluated.state === 'success') {
      const viewResult = await exec.async(
        'gh',
        ['release', 'view', tag, '--json', 'isDraft,assets,tagName,url', ...repoArgs],
        { timeoutMs: 30_000 }
      );
      if (viewResult.status !== 0) {
        throw new ReleaseError(
          `读取 Draft Release 附件失败：${(viewResult.stderr || viewResult.stdout || '').trim().slice(0, 400)}`
        );
      }
      const view = parseGhJsonOutput(viewResult.stdout, 'gh release view');
      try {
        assertWindowsReleaseAssets(view, version);
        log(`✓ Windows CI ${evaluated.run.databaseId} 成功，三件套附件核验通过`);
        return { run: evaluated.run, release: view };
      } catch (error) {
        log(
          `Windows CI 已成功但三件套尚未挂齐（run ${evaluated.run.databaseId}），继续等待：${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    await sleep(intervalMs);
  }
  throw new ReleaseError(
    `等待 Windows CI 对应 SHA ${releaseSha} 与三件套超时（预算 ${timeoutMs}ms）；Draft Release 保留，未公开、未关单`
  );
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
          'codesign --verify --deep --strict <private-build-root>/dist-app/StudyDesk.app',
          'codesign -dv --verbose=4 <private-build-root>/dist-app/StudyDesk.app  # 必须为 Signature=adhoc'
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
              '/usr/bin/ditto <private-build-root>/dist-app/StudyDesk.app /Applications/.StudyDesk.app.staging-<ts>',
              'mv /Applications/StudyDesk.app /Applications/.StudyDesk.app.backup-<ts>',
              'mv /Applications/.StudyDesk.app.staging-<ts> /Applications/StudyDesk.app',
              'rm -rf <private-build-root>'
            ]
      },
      {
        id: 'smoke',
        title: '隔离安装版静默冒烟（硬超时 ≤60s）',
        commands: [
          'HOME/TMPDIR/STUDYDESK_USER_DATA/STUDYDESK_VAULT/STUDYDESK_CONFIG_DIR 全部指向临时目录',
          'PATH=/usr/bin:/bin:/usr/sbin:/sbin',
          'GET /api/health → 200 · GET /api/kb/status → 200',
          'MCP --check 与 --demo --check（精确完整核心集；样本开启 +2）',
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
        title: `版本号校验与快照同步规划（${currentVersion} → ${version}，${relation}）`,
        commands: dryRun
          ? ['临时目录验证版本号同步，不改工作树']
          : [`git-ref 导出 dev SHA → 独立空目录；只在该快照内同步 16 处版本目标`]
      },
      {
        id: 'gates',
        title: '全仓门禁',
        commands: ['npm run typecheck', 'npm run build', 'npm test -- --maxWorkers=4']
      },
      {
        id: 'redline',
        title: '脱敏与开源合规硬门禁（只扫描实际要发布的 git-ref 快照）',
        commands: [
          'exportPublicSource({ mode: "git-ref", ref: devSha }) → 全新空目录',
          '快照 16 处版本同步后复扫最终树、GPL-3.0 许可证与最终 Release Notes',
          '只扫描 publicMainSha..releaseSha 的 1 条提交头'
        ]
      },
      {
        id: 'macos-build',
        title: 'macOS 端构建与产物核验',
        commands: [
          'APPLE_SIGN_IDENTITY=- STUDYDESK_NOTARIZE=0 npm run package:mac:dmg',
          'codesign --verify --deep --strict <independent-build-copy>/dist-app/StudyDesk.app',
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
                '校验 .github/workflows/build-windows.yml（仅 workflow_dispatch、精确三件套、tag/version 核对）',
                'gh release create ... --draft，然后 gh workflow run build-windows.yml --ref <tag>',
                '等待对应 release SHA 的 Windows CI 成功并用 gh release view 核对三件套',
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
          : 'Release Notes：按开发基线 v* tag..dev SHA 自动生成（本轮临时目录/RELEASE_NOTES.md）'
      },
      {
        id: 'publish',
        title: dryRun
          ? '发布执行（dry-run：仅打印计划，绝不 git push / gh release）'
          : `发布执行（Draft=${draft}：原子推送单条快照提交）`,
        commands: [
          `git fetch --no-tags ${remote} refs/heads/${branch}`,
          `git commit-tree <snapshot-tree> -p <publicMainSha>（中性作者/提交者，不写开发分支/tag）`,
          `git push --atomic --no-follow-tags ${remote} <releaseSha>:refs/heads/${branch} <releaseSha>:refs/tags/${tag}`,
          `gh release create ${tag} <macOS DMG + SHA256SUMS-macos.txt${winMode === 'local' ? ' + Windows 产物' : ''}> --title "StudyDesk ${tag}" --notes-file <本轮临时目录>/RELEASE_NOTES.md --draft --verify-tag`,
          ...(winMode === 'ci'
            ? [
                `gh workflow run build-windows.yml --ref ${tag} -f release_tag=${tag}`,
                `gh run list --workflow build-windows.yml --commit <releaseSha>`,
                `gh release view ${tag} --json isDraft,assets（核对三件套且无 SHA256SUMS-win.txt）`,
                draft
                  ? '# 创建 Draft 后保持未公开，Windows 三件套核对后另跑 --no-draft --execute'
                  : `gh release edit ${tag} --draft=false（仅 Windows CI 三件套核对后）`
              ]
            : []),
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
  if (result.status !== 0 || result.error || result.signal) {
    throw new ReleaseError(
      `无法查询 StudyDesk 进程（ps 失败：${(result.stderr || result.error?.message || result.signal || '未知').toString().slice(0, 400)}）`
    );
  }
  const pids = [];
  for (const line of (result.stdout ?? '').split(/\r?\n/)) {
    const match = /^\s*(\d+)\s+(.+)$/.exec(line);
    if (!match) continue;
    const pid = Number.parseInt(match[1], 10);
    const command = match[2].trim();
    const executable = command.split(/\s+/)[0] ?? '';
    // Only the main bundle executable counts. Renderer/GPU/helper processes
    // are children of the app and must be allowed to exit with their parent.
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
  timeoutMs = 7_500,
  dryRun = false,
  log = () => undefined
}) {
  const appBundle = path.join(appsDir, 'StudyDesk.app');
  const pids = findStudyDeskProcesses(exec, appsDir);
  if (pids.length === 0) return { stopped: [], remaining: [] };
  if (dryRun) {
    log(`dry-run：检测到运行中的 StudyDesk（PIDs: ${pids.join(', ')}），跳过退出与替换`);
    return { stopped: [], remaining: pids, skipped: true };
  }
  const mainBinary = path.join(appBundle, 'Contents', 'MacOS', 'StudyDesk');
  const mainPids = pids.filter((pid) => {
    const result = exec('/bin/ps', ['-p', String(pid), '-o', 'command='], { timeoutMs: 15_000 });
    if (result.status !== 0) {
      // A process can exit between the broad scan and the per-PID probe.
      try {
        kill(pid, 0);
      } catch {
        return false;
      }
      throw new ReleaseError(
        `无法确认 StudyDesk 主进程 ${pid}（ps -p 失败：${(result.stderr || '未知').trim().slice(0, 300)}）；已中止，未发送 SIGKILL`
      );
    }
    return (
      (result.stdout ?? '').trim().replace(new RegExp(`^\\d+\\s+`), '').split(/\s+/)[0] ===
      mainBinary
    );
  });
  if (mainPids.length === 0) {
    throw new ReleaseError(
      `检测到 StudyDesk bundle 子进程 ${pids.join(', ')}，但主应用进程不存在；已中止，未发送 SIGKILL`
    );
  }
  if (timeoutMs < 7_000) {
    throw new ReleaseError(
      `退出预算 ${timeoutMs}ms 短于应用自身 6s 关闭流程；至少需要 7000ms（默认 7500ms）`
    );
  }
  // Ask the main app to quit normally through AppleScript. This lets the app
  // save, refuse a pending close, and confirm its audio tail before exiting.
  // Never signal renderer helpers directly and never SIGKILL the main process.
  log(`温和请求运行中的主应用退出（PIDs: ${pids.join(', ')}，预算 ${timeoutMs}ms）`);
  const quit = exec(
    '/usr/bin/osascript',
    ['-e', 'tell application id "io.studydesk.desktop" to quit'],
    { timeoutMs: Math.max(5_000, timeoutMs - 500) }
  );
  if (quit.status !== 0 || quit.error || quit.signal) {
    throw new ReleaseError(
      `无法请求 StudyDesk 正常退出（${(quit.stderr || quit.error?.message || quit.signal || '未知').toString().slice(0, 400)}）；已中止，未发送 SIGKILL`
    );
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
    const after = findStudyDeskProcesses(exec, appsDir);
    throw new ReleaseError(
      `StudyDesk 未在 ${timeoutMs}ms 内正常退出（仍在运行：${after.join(', ') || remaining.join(', ')}）；已中止替换，未发送 SIGKILL`
    );
  }
  return { stopped: pids, remaining: [] };
}

export function replaceAppAtomically({
  sourceApp,
  targetApp,
  exec,
  copyApp,
  preScan,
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
  // The copy can take minutes; any renderer/GPU child that appeared after the
  // first graceful quit must be caught before the atomic rename.
  if (typeof preScan === 'function') {
    let after;
    try {
      after = preScan();
    } catch (error) {
      fsImpl.rmSync(staging, { recursive: true, force: true });
      throw error;
    }
    if (Array.isArray(after) && after.length > 0) {
      fsImpl.rmSync(staging, { recursive: true, force: true });
      throw new ReleaseError(
        `替换前复扫发现 StudyDesk 仍在运行（PIDs: ${after.join(', ')}）；已删除暂存目录，未替换 ${targetApp}`
      );
    }
  }
  const hadOld = fsImpl.existsSync(targetApp);
  let movedOld = false;
  let installed = false;
  try {
    if (hadOld) {
      log(`备份旧版本：${targetApp} → ${backup}`);
      renameSync(targetApp, backup);
      movedOld = true;
    }
    renameSync(staging, targetApp);
    installed = true;
    return {
      ok: true,
      replaced: true,
      hadOld,
      staging,
      backup: movedOld ? backup : '',
      installed
    };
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

export function finalizeAppReplacement({ backup, fsImpl = fs, log = () => undefined }) {
  if (!backup) return { removed: false };
  try {
    fsImpl.rmSync(backup, { recursive: true, force: true });
    log(`冒烟通过，已删除旧版本备份：${backup}`);
    return { removed: true, backup };
  } catch (error) {
    // Smoke already passed: deleting an old backup must never trigger a
    // rollback of the healthy new install.
    log(
      `警告：冒烟已通过，但删除旧版本备份失败（${error instanceof Error ? error.message : String(error)}）；旧备份残留：${backup}`
    );
    return {
      removed: false,
      backup,
      failure: error instanceof Error ? error.message : String(error)
    };
  }
}

export function rollbackAppReplacement({
  targetApp,
  backup,
  fsImpl = fs,
  renameSync = fs.renameSync,
  log = () => undefined
}) {
  if (!backup || !fsImpl.existsSync(backup)) {
    return { restored: false, reason: 'no-backup' };
  }
  const failed = path.join(
    path.dirname(targetApp),
    `.${path.basename(targetApp)}.failed-${process.pid}-${Date.now()}`
  );
  try {
    if (fsImpl.existsSync(targetApp)) renameSync(targetApp, failed);
    renameSync(backup, targetApp);
    fsImpl.rmSync(failed, { recursive: true, force: true });
    log(`冒烟失败，已恢复旧版本 ${targetApp}`);
    return { restored: true, failedPath: failed };
  } catch (error) {
    throw new ReleaseError(
      `冒烟失败且恢复旧版本 ${targetApp} 失败：${error instanceof Error ? error.message : String(error)}`,
      { details: [`旧版本备份仍保留：${backup}`, `失败的新版本：${failed}`] }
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

export function loadMcpToolCatalog({
  repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..'),
  fsImpl = fs
} = {}) {
  const catalogPath = path.join(repoRoot, 'scripts', 'mcp-guide.mjs');
  const source = fsImpl.existsSync(catalogPath) ? fsImpl.readFileSync(catalogPath, 'utf8') : '';
  const block =
    /export const STUDYDESK_TOOL_NAMES = Object\.freeze\(\[([\s\S]*?)\]\);/.exec(source)?.[1] ?? '';
  const feedbackBlock =
    /export const FRAME_FEEDBACK_TOOL_NAMES = Object\.freeze\(\[([\s\S]*?)\]\);/.exec(
      source
    )?.[1] ?? '';
  const parseNames = (text) => [...text.matchAll(/['"]([a-z0-9_]+)['"]/g)].map((match) => match[1]);
  let implicitDeskTier = [];
  const tiers = [];
  if (/\.\.\.DESK_MCP_TOOL_NAMES/.test(block)) {
    const deskPath = path.join(repoRoot, 'scripts', 'desk-mcp-tools.mjs');
    const deskSource = fsImpl.existsSync(deskPath) ? fsImpl.readFileSync(deskPath, 'utf8') : '';
    implicitDeskTier = [...deskSource.matchAll(/\n\s*\[\s*'(desk_[a-z0-9_]+)'\s*,/g)].map(
      (match) => match[1]
    );
  }
  for (const spread of block.matchAll(/\.\.\.([A-Z0-9_]+)/g)) {
    const constant = spread[1];
    if (constant === 'DESK_MCP_TOOL_NAMES') {
      tiers.push({ names: implicitDeskTier });
      continue;
    }
    const declaration = new RegExp(
      `export const ${constant} = (?:Object\\.freeze\\()?\\[([\\s\\S]*?)\\](?:\\))?;`
    );
    let names = parseNames(declaration.exec(source)?.[1] ?? '');
    if (names.length === 0 && constant === 'VIDEO_DISTILL_TOOL_NAMES') {
      const videoPath = path.join(repoRoot, 'scripts', 'video-mcp-tools.mjs');
      const videoSource = fsImpl.existsSync(videoPath)
        ? fsImpl.readFileSync(videoPath, 'utf8')
        : '';
      names = [...videoSource.matchAll(/\n\s*'(video_[a-z0-9_]+)'\s*,/g)].map((match) => match[1]);
      if (names.length === 0) {
        const videoBlock =
          /export const VIDEO_DISTILL_TOOL_NAMES = (?:Object\.freeze\()?\[([\s\S]*?)\](?:\))?;/.exec(
            videoSource
          )?.[1] ?? '';
        names = parseNames(videoBlock);
      }
    }
    tiers.push({ names });
  }
  const all = [...parseNames(block), ...tiers.flatMap((tier) => tier.names)];
  const feedback = new Set(parseNames(feedbackBlock));
  const core = all.filter((name) => !feedback.has(name));
  if (core.length === 0) {
    return {
      core: [...REQUIRED_CORE_MCP_TOOLS],
      optional: [...OPTIONAL_MCP_TOOL_NAMES],
      all: [...REQUIRED_CORE_MCP_TOOLS, ...OPTIONAL_MCP_TOOL_NAMES]
    };
  }
  const missingRequired = REQUIRED_CORE_MCP_TOOLS.filter((name) => !core.includes(name));
  if (missingRequired.length > 0) {
    throw new ReleaseError(
      `打包版 MCP 工具目录不完整，缺少：${missingRequired.join(', ')}（检查 scripts/mcp-guide.mjs）`
    );
  }
  return {
    core,
    optional: all.filter((name) => feedback.has(name)),
    all
  };
}

export function assertMcpToolSet({ tools, expected, label, exact = true }) {
  const missing = expected.filter((name) => !tools.includes(name));
  if (missing.length > 0) {
    throw new ReleaseError(`${label}：MCP 缺少核心工具：${missing.join(', ')}`);
  }
  if (exact && tools.length !== expected.length) {
    throw new ReleaseError(
      `${label}：MCP 工具数应恰好 ${expected.length} 个，实际 ${tools.length}`
    );
  }
  return { ok: true, count: tools.length };
}

export function requireSmokeBudget(remainingMs, label) {
  // Keep at least the 2s SIGKILL grace inside the total smoke deadline.
  if (!Number.isFinite(remainingMs) || remainingMs < 3_000) {
    throw new ReleaseError(
      `${label}：冒烟总预算剩余 ${Math.max(0, Math.floor(remainingMs || 0))}ms，不再启动新命令`
    );
  }
  return remainingMs;
}

/**
 * Shared evaluation of the three MCP probes. The expected catalog is derived
 * from the packaged mcp-guide.mjs, so the 56/58 surface passes automatically.
 */
export function verifyMcpSmokeOutputs({ defaultOutput, demoOutput, feedbackOutput, catalog }) {
  const expectedCore = catalog.core;
  const expectedOptional = catalog.optional;
  const appMcp = parseMcpCheckOutput(defaultOutput);
  assertMcpToolSet({
    tools: appMcp.tools,
    expected: expectedCore,
    label: 'MCP --check',
    exact: true
  });
  if (!appMcp.text.includes('结论：')) {
    throw new ReleaseError('MCP --check 输出缺少结论行');
  }
  const demoMcp = parseMcpCheckOutput(demoOutput);
  assertMcpToolSet({
    tools: demoMcp.tools,
    expected: expectedCore,
    label: 'MCP --demo --check',
    exact: true
  });
  if (!demoMcp.text.includes('可连接')) {
    throw new ReleaseError('MCP --demo --check 未报告可连接');
  }
  const feedbackMcp = parseMcpCheckOutput(feedbackOutput);
  assertMcpToolSet({
    tools: feedbackMcp.tools,
    expected: [...expectedCore, ...expectedOptional],
    label: 'MCP --check（样本收集开启）',
    exact: true
  });
  return { appMcp, demoMcp, feedbackMcp };
}

export function assertMcpToolCoverage({ toolCount, tools, label, coreTools }) {
  const expectedCore =
    Array.isArray(coreTools) && coreTools.length ? coreTools : REQUIRED_CORE_MCP_TOOLS;
  if (toolCount < expectedCore.length) {
    throw new ReleaseError(
      `${label}：MCP 工具数应 ≥ ${expectedCore.length}（${expectedCore.length} 核心工具，开启样本收集为 ${expectedCore.length + OPTIONAL_MCP_TOOL_NAMES.length} 工具），实际 ${toolCount}`
    );
  }
  if (tools.length === 0) {
    throw new ReleaseError(`${label}：MCP 自检输出缺少工具清单`);
  }
  assertMcpToolSet({ tools, expected: expectedCore, label, exact: false });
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
  let childError = null;
  let childClosed = false;
  let stderrText = '';
  let stdoutText = '';
  let resolveExit;
  const exitedPromise = new Promise((resolve) => {
    resolveExit = resolve;
  });
  const cleanupSpawned = async (signal) => {
    if (!child || childClosed || !child.pid) return;
    try {
      if (process.platform === 'win32') child.kill(signal);
      else process.kill(-child.pid, signal);
    } catch {
      try {
        child.kill(signal);
      } catch {
        // already gone
      }
    }
    const budget = signal === 'SIGKILL' ? 1_500 : 2_000;
    await Promise.race([exitedPromise, sleep(budget)]).catch(() => undefined);
  };
  try {
    child = spawn(appExecutable, [], {
      cwd: tmpRoot,
      env,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe']
    });
    child.on('error', (error) => {
      childError = error;
      exited = { code: null, signal: null, error };
      resolveExit(exited);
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
    child.on('close', () => {
      childClosed = true;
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
      if (childError) {
        await cleanupSpawned('SIGKILL');
        throw new ReleaseError(`冒烟失败：无法启动 StudyDesk（${childError.message}）`);
      }
      if (exited) {
        throw new ReleaseError(
          `冒烟失败：StudyDesk 在启动阶段提前退出（code=${exited.code}, signal=${exited.signal}）\n${stderrText.slice(-800)}`
        );
      }
      if (remainingMs() <= 0) {
        throw new ReleaseError(`冒烟失败：总预算 ${timeoutMs}ms 已耗尽（等待应用启动）`);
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
    const catalog = loadMcpToolCatalog({ repoRoot: path.join(appPayload), fsImpl });
    const spawnMcpAsync = deps.spawnMcpAsync ?? deps.spawnAsyncMcp;
    const runMcpProcess = async (args, extraEnv, label) => {
      requireSmokeBudget(remainingMs(), label);
      const budget = Math.max(1_000, Math.min(30_000, remainingMs() - 2_000));
      const mcpArgs = [mcpScript, ...args];
      const spawnOptions = {
        cwd: tmpRoot,
        env: { ...mcpEnv, ...extraEnv },
        timeoutMs: budget
      };
      if (deps.spawnCommand) {
        return deps.spawnCommand(appExecutable, mcpArgs, spawnOptions);
      }
      if (typeof spawnMcpAsync === 'function') {
        return spawnMcpAsync(appExecutable, mcpArgs, {
          cwd: spawnOptions.cwd,
          env: spawnOptions.env,
          timeout: budget
        });
      }
      return spawnMcpCommand(appExecutable, mcpArgs, spawnOptions);
    };
    const runMcp = async (args, extraEnv, label) => {
      const result = await runMcpProcess(args, extraEnv, label);
      const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
      if (result.error) {
        if (result.error.code === 'ETIMEDOUT' || result.signal) {
          throw new ReleaseError(
            `${label} 超时（信号 ${result.signal ?? result.error.code ?? 'SIGTERM'}）：${output.slice(-800)}`
          );
        }
        throw new ReleaseError(`${label} 启动失败：${result.error.message}`);
      }
      if (result.signal) {
        throw new ReleaseError(`${label} 被信号终止（${result.signal}）：${output.slice(-800)}`);
      }
      if (result.status !== 0) {
        throw new ReleaseError(`${label} 退出码 ${result.status}：\n${output.slice(-1200)}`);
      }
      if (output.includes(receiverToken)) {
        throw new ReleaseError(`${label} 输出泄露了 receiverToken`);
      }
      return output;
    };

    const appMcpOutput = await runMcp(['--check'], {}, 'MCP --check');
    const demoMcpOutput = await runMcp(
      ['--demo', '--check'],
      { STUDYDESK_DEMO_DIR: path.join(tmpRoot, 'demo') },
      'MCP --demo --check'
    );
    const feedbackConfigDir = path.join(tmpRoot, 'feedback-config');
    fsImpl.mkdirSync(feedbackConfigDir, { recursive: true });
    fsImpl.writeFileSync(
      path.join(feedbackConfigDir, 'config.yaml'),
      'frameFeedbackEnabled: true\nframeFeedbackMaxMb: 512\n',
      'utf8'
    );
    const feedbackMcpOutput = await runMcp(
      ['--check'],
      { STUDYDESK_CONFIG_DIR: feedbackConfigDir },
      'MCP --check（样本收集开启）'
    );
    const { appMcp, demoMcp, feedbackMcp } = verifyMcpSmokeOutputs({
      defaultOutput: appMcpOutput,
      demoOutput: demoMcpOutput,
      feedbackOutput: feedbackMcpOutput,
      catalog
    });
    log(
      `MCP 自检通过：默认 ${appMcp.toolCount} 个 / 样本开启 ${feedbackMcp.toolCount} 个（demo ${demoMcp.toolCount} 个）`
    );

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
    if (process.platform === 'win32') child.kill('SIGTERM');
    else {
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
    }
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
    // Child is confirmed exited; only now drop any lingering stdio handles.
    if (!childClosed) {
      await Promise.race([new Promise((resolve) => child.once('close', resolve)), sleep(1_000)]);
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
    if (child && exited === null) await cleanupSpawned('SIGKILL');
    if (childError) {
      throw new ReleaseError(`冒烟失败：无法启动 StudyDesk（${childError.message}）`);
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
  if (
    typeof deps.exec !== 'function' &&
    typeof deps.execAsync !== 'function' &&
    typeof deps.execShort !== 'function'
  ) {
    throw new ReleaseError('内部错误：缺少 deps.exec 实现（CLI 由 release.mjs 注入）');
  }
  const normalize = (result) => ({
    status: typeof result?.status === 'number' ? result.status : 1,
    stdout: String(result?.stdout ?? ''),
    stderr: String(result?.stderr ?? ''),
    signal: result?.signal ?? null,
    error: result?.error ?? null
  });
  const exec = (command, args = [], options = {}) => {
    const callOptions = {
      cwd: options.cwd ?? ctx.repoRoot,
      env: options.env ?? ctx.env,
      timeoutMs: options.timeoutMs
    };
    if (typeof deps.execShort === 'function') {
      return normalize(deps.execShort(command, args, callOptions));
    }
    if (typeof deps.exec === 'function') {
      return normalize(deps.exec(command, args, callOptions));
    }
    throw new ReleaseError('内部错误：同步调用缺少 deps.exec（CLI 用 execShort 注入短命令）');
  };
  exec.async = async (command, args = [], options = {}) => {
    const callOptions = {
      cwd: options.cwd ?? ctx.repoRoot,
      env: options.env ?? ctx.env,
      timeoutMs: options.timeoutMs
    };
    if (typeof deps.execAsync === 'function') {
      return normalize(await deps.execAsync(command, args, callOptions));
    }
    return exec(command, args, options);
  };
  return exec;
}

function callExec(exec, command, args = [], options = {}) {
  return typeof exec.async === 'function'
    ? exec.async(command, args, options)
    : exec(command, args, options);
}

async function runChecked(ctx, exec, label, command, args, options = {}) {
  const display = [command, ...args].join(' ');
  ctx.log(`› ${label ?? display}`);
  const startedAt = Date.now();
  const result =
    typeof exec.async === 'function'
      ? await exec.async(command, args, options)
      : exec(command, args, options);
  const elapsed = ((Date.now() - startedAt) / 1000).toFixed(1);
  const budget = options.timeoutMs ?? 120_000;
  if (result.error || result.signal) {
    const detail = `${result.stdout ?? ''}\n${result.stderr ?? ''}`.trim().slice(-3000);
    const isTimeout =
      result.error?.code === 'ETIMEDOUT' ||
      /timed?\s*out|timeout/i.test(String(result.error?.message ?? '')) ||
      Boolean(result.signal);
    const reason = isTimeout
      ? `命令超时（预算 ${budget}ms，信号 ${result.signal ?? result.error?.code ?? 'SIGTERM'}）：${display}`
      : `命令被信号终止或启动失败（${result.signal ?? result.error?.message ?? '未知'}，预算 ${budget}ms）：${display}`;
    throw new ReleaseError(reason, { details: detail ? [detail] : [] });
  }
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

function gitHeadSafe(exec, repoRoot) {
  try {
    return gitHead(exec, repoRoot);
  } catch {
    return '(未知)';
  }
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

async function verifyAdhocSignature(ctx, exec, appPath) {
  await runChecked(ctx, exec, 'codesign --verify --deep --strict', '/usr/bin/codesign', [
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
  // Never claim the developer's existing dist-app. Each local release builds
  // into its own temporary root, and a failed run preserves the artifacts.
  const buildRoot = fsImpl.mkdtempSync(
    path.join(deps.tmpDir ?? os.tmpdir(), 'studydesk-local-build-')
  );
  const distAppDir = path.join(buildRoot, 'dist-app');
  const distApp = path.join(distAppDir, 'StudyDesk.app');
  const copyRepo = () => {
    const skip = new Set(['.git', 'node_modules', 'dist-app', 'dist', 'out', '.release-stage']);
    for (const entry of fsImpl.readdirSync(ctx.repoRoot, { withFileTypes: true })) {
      if (skip.has(entry.name)) continue;
      const source = path.join(ctx.repoRoot, entry.name);
      const target = path.join(buildRoot, entry.name);
      fsImpl.cpSync(source, target, { recursive: true });
    }
    const nodeModules = path.join(ctx.repoRoot, 'node_modules');
    if (fsImpl.existsSync(nodeModules)) {
      fsImpl.symlinkSync(
        nodeModules,
        path.join(buildRoot, 'node_modules'),
        ctx.platform === 'win32' ? 'junction' : 'dir'
      );
    }
  };
  let installedBackup = '';
  let replacedTarget = false;
  let rollbackEligible = false;
  let packageStarted = false;
  let failureEvidence = [];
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
    const revCountResult = exec('git', ['rev-list', '--count', 'HEAD'], {
      cwd: ctx.repoRoot,
      timeoutMs: 10_000
    });
    const parsedRevCount =
      revCountResult.status === 0 && /^\d+$/.test(String(revCountResult.stdout ?? '').trim())
        ? Number.parseInt(String(revCountResult.stdout).trim(), 10)
        : 1;
    const installedBuildInfo = readBuildInfo(path.join(targetApp, 'Contents', 'Resources', 'app'));
    const buildMeta = resolveLocalBuildMeta({
      pkgVersion,
      localTag: opts.localTag,
      commit,
      gitCommitCount: parsedRevCount,
      installedBuildInfo
    });
    const localBuildEnv = { ...ctx.env, ...buildMeta.env };
    copyRepo();
    const localLabel = opts.localTag ? localVersionLabel(pkgVersion, opts.localTag) : `v${buildMeta.displayVersion}`;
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
    await runChecked(ctx, exec, 'npm run typecheck', NPM_COMMAND, ['run', 'typecheck'], {
      timeoutMs: 300_000
    });
    await runChecked(ctx, exec, 'npm run build', NPM_COMMAND, ['run', 'build'], {
      timeoutMs: 600_000,
      env: localBuildEnv
    });
    if (!opts.skipTests) {
      await runChecked(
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
    packageStarted = true;
    await runChecked(
      ctx,
      exec,
      `APPLE_SIGN_IDENTITY=- STUDYDESK_NOTARIZE=0 npm run package:mac（独立输出根 ${buildRoot}）`,
      NPM_COMMAND,
      ['run', 'package:mac'],
      {
        timeoutMs: 900_000,
        env: adhocPackageEnv({ ...localBuildEnv, STUDYDESK_BUILD_ROOT: buildRoot }),
        cwd: buildRoot
      }
    );
    if (!fsImpl.existsSync(distApp)) {
      throw new ReleaseError(
        `打包完成但未找到 ${distApp}（独立输出根 ${buildRoot}；既有 dist-app 不会被删除或复用）`
      );
    }
    await verifyAdhocSignature(ctx, exec, distApp);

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
        timeoutMs: deps.stopTimeoutMs ?? 7_500,
        log: ctx.log
      });
      if (stopped.remaining.length > 0) {
        throw new ReleaseError(`旧 StudyDesk 实例仍在运行：${stopped.remaining.join(', ')}`);
      }
      const replaced = replaceAppAtomically({
        sourceApp: distApp,
        targetApp,
        exec,
        copyApp: deps.copyApp,
        fsImpl,
        renameSync: deps.renameSync,
        preScan: () => {
          try {
            return findStudyDeskProcesses(exec, appsDir);
          } catch (error) {
            throw new ReleaseError(
              `替换前复扫 StudyDesk 进程失败：${error instanceof Error ? error.message : String(error)}；已中止替换`
            );
          }
        },
        log: ctx.log
      });
      installedBackup = replaced.backup;
      replacedTarget = true;
      rollbackEligible = true;
      ctx.log(`✓ 已原子替换 ${targetApp}`);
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
    // A passing smoke test closes rollback eligibility forever; cleanup of an
    // old backup afterwards is only a warning.
    rollbackEligible = false;
    ctx.log(
      `✓ 冒烟通过：health=200 kb/status=200 MCP=${smoke.toolCount} 工具（demo ${smoke.demoToolCount ?? smoke.toolCount}）SIGTERM=${smoke.exitCode} 耗时 ${smoke.durationMs ?? '?'}ms`
    );

    const smokeMainBinary = path.join(smokeApp, 'Contents', 'MacOS', 'StudyDesk');
    const appMainSha256 = fsImpl.existsSync(smokeMainBinary)
      ? sha256File(smokeMainBinary, fsImpl)
      : '(未找到主文件)';

    let backupCleanup = { removed: false };
    if (replacedTarget) {
      backupCleanup = finalizeAppReplacement({
        backup: installedBackup,
        fsImpl,
        log: ctx.log
      });
      if (backupCleanup.backup && !backupCleanup.removed) {
        ctx.warn(`旧版本备份未删除，残留路径：${backupCleanup.backup}`);
      }
    }

    ctx.log('步骤 6/6 一屏总结');
    summary = {
      commit,
      pkgVersion,
      localLabel,
      appPath: opts.dryRun
        ? `${targetApp}（dry-run 未写入，仅验证 ${path.join(buildRoot, 'dist-app')}）`
        : targetApp,
      appMainSha256,
      buildRoot,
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
      ['本次临时产物目录', summary.buildRoot],
      [
        '冒烟结果',
        `health=${smoke.healthStatus} · kb/status=${smoke.kbStatus} · MCP=${smoke.toolCount}/${smoke.demoToolCount ?? smoke.toolCount} 工具 · SIGTERM=${smoke.exitCode}`
      ]
    ]);
    if (opts.dryRun) {
      const notePath = path.join(buildRoot, 'DRY_RUN_ARTIFACTS.txt');
      fsImpl.writeFileSync(
        notePath,
        [
          `StudyDesk release:local dry-run ${new Date().toISOString()}`,
          `commit: ${commit}`,
          `app: ${distApp}`,
          `sha256(StudyDesk): ${appMainSha256}`,
          `说明：这是本次独立构建产物，可安全删除。`
        ].join('\n') + '\n',
        'utf8'
      );
      ctx.log(`dry-run 完成：未触碰 /Applications；产物保留于 ${buildRoot}`);
      ctx.log(`dry-run 说明文件：${notePath}`);
    } else {
      try {
        fsImpl.rmSync(buildRoot, { recursive: true, force: true });
      } catch {
        ctx.warn(`本机安装已完成，但清理临时构建目录失败；残留：${buildRoot}`);
      }
      ctx.log('本机快速刷新完成');
    }
    return { ok: true, exitCode: 0, dryRun: opts.dryRun, summary, buildRoot };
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
    if (rollbackEligible && replacedTarget && installedBackup) {
      try {
        rollbackAppReplacement({
          targetApp,
          backup: installedBackup,
          fsImpl,
          log: ctx.log
        });
      } catch (rollbackError) {
        releaseError.details = [
          ...(releaseError.details ?? []),
          ...(rollbackError instanceof ReleaseError ? (rollbackError.details ?? []) : [])
        ];
      }
    }
    if (!packageStarted && !replacedTarget) {
      try {
        fsImpl.rmSync(buildRoot, { recursive: true, force: true });
        return {
          ok: false,
          exitCode: releaseError.exitCode ?? 1,
          error: releaseError,
          preservedArtifacts: false
        };
      } catch {
        // fall through and report the residual path
      }
    }
    failureEvidence = [
      `本次独立产物目录（已保留）：${buildRoot}`,
      `StudyDesk.app：${distApp}`,
      `commit：${gitHeadSafe(exec, ctx.repoRoot)}`
    ];
    for (const line of failureEvidence) {
      releaseError.details = [...(releaseError.details ?? []), line];
    }
    ctx.stderr.write(`  失败现场已保留：${buildRoot}\n`);
    return {
      ok: false,
      exitCode: releaseError.exitCode ?? 1,
      error: releaseError,
      buildRoot,
      preservedArtifacts: true
    };
  }
}

// ---------------------------------------------------------------------------
// release:public orchestration
// ---------------------------------------------------------------------------

/**
 * Query the live Release and only report it as published when isDraft=false.
 * Windows mode must also have verified its three assets first.
 */
export async function verifyReleaseIsPublished({ exec, repoSlug, tag }) {
  const result = await callExec(
    exec,
    'gh',
    [
      'release',
      'view',
      tag,
      '--json',
      'isDraft,tagName,url',
      ...(repoSlug ? ['--repo', repoSlug] : [])
    ],
    { timeoutMs: 30_000 }
  );
  if (result.status !== 0) {
    throw new ReleaseError(
      `无法核实 Release ${tag} 是否公开：${(result.stderr || result.stdout || '').trim().slice(0, 400)}`
    );
  }
  const view = parseGhJsonOutput(result.stdout, 'gh release view');
  if (view?.isDraft !== false) {
    return { published: false, url: view?.url ?? null, view };
  }
  return { published: true, url: view?.url ?? null, view };
}

/**
 * Single exit for both win modes: optionally publish, then verify the live
 * Release, and close Issues only after it is genuinely public.
 */
export async function finalizePublicRelease({
  ctx,
  exec,
  repoSlug,
  tag,
  releaseUrl,
  draft,
  closeIssues
}) {
  let published = false;
  if (!draft) {
    await runChecked(
      ctx,
      exec,
      `gh release edit ${tag} --draft=false`,
      'gh',
      ['release', 'edit', tag, '--draft=false', ...(repoSlug ? ['--repo', repoSlug] : [])],
      { timeoutMs: 120_000 }
    );
  }
  const verified = await verifyReleaseIsPublished({ exec, repoSlug, tag });
  if (!draft && !verified.published) {
    throw new ReleaseError(`Release ${tag} 解除 Draft 后仍未公开；拒绝关闭任何 Issue`);
  }
  published = verified.published;
  if (published) {
    ctx.log(`✓ Release 已真实公开：${verified.url || releaseUrl}`);
  } else {
    ctx.log(`Draft Release 保留：${verified.url || releaseUrl}`);
  }
  if (closeIssues.length > 0) {
    if (published) {
      for (const issue of closeIssues) {
        await runChecked(
          ctx,
          exec,
          `gh issue close #${issue}`,
          'gh',
          [
            'issue',
            'close',
            String(issue),
            '--repo',
            repoSlug,
            '--comment',
            `Released in ${releaseUrl}`
          ],
          { timeoutMs: 120_000 }
        );
      }
      ctx.log(`✓ 已评论并关闭 Issue：${closeIssues.map((issue) => `#${issue}`).join(', ')}`);
    } else {
      ctx.log(
        `Draft 模式或 Release 尚未公开：Issue ${closeIssues.map((issue) => `#${issue}`).join(', ')} 未关闭；公开后需再加 --no-draft --close-issues`
      );
    }
  }
  return { published, url: verified.url ?? releaseUrl };
}

export function resolveReleaseRedlineTerms({
  env = process.env,
  username = '',
  hostname = ''
} = {}) {
  const runtimeTerms = collectRuntimeRedlineTerms({ username, hostname });
  return resolveExtraRedlineTerms({ env, extraTerms: runtimeTerms });
}

export function neutralIdentity(env, extraTerms, username) {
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
  const extraTerms = resolveReleaseRedlineTerms({
    env: ctx.env,
    username,
    hostname
  });
  const tag = `v${opts.version}`;
  const stageRoot = fsImpl.mkdtempSync(
    path.join(deps.tmpDir ?? os.tmpdir(), 'studydesk-public-stage-')
  );
  // Use a persistent, predictable stage location inside the caller's temp dir
  // so dry-run/failed-run recovery notes remain discoverable after this run.
  let keepStage = opts.dryRun;
  let stageNotesPath = '';
  let buildRoot = '';
  let pushCompleted = false;
  let releasePublic = false;
  let publicMainSha = '';
  let snapshotDir = '';
  let snapshotCommit = null;
  let remoteTagAlreadyExists = false;
  let releaseCommit = '';
  let repoSlug = '';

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
      ctx.warn(`工作树有 ${dirty.length} 项未提交变更：导出只使用已提交的 dev HEAD`);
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
    repoSlug = remoteInfo.repoSlug ?? '';
    ctx.log(
      `目标仓库：${remoteInfo.url || '(未配置)'} · 远端 ${remoteInfo.remote} · 分支 ${remoteInfo.branch}${remoteInfo.repoSlug ? ` · repo ${remoteInfo.repoSlug}` : ''}`
    );
    const devSha = gitHead(exec, ctx.repoRoot);
    ctx.log(`固定开发 SHA：${devSha}`);
    const ghTarget = await callExec(
      exec,
      'gh',
      ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.nameWithOwner'],
      { timeoutMs: 30_000 }
    );
    if (remoteInfo.repoSlug) {
      if (ghTarget.status !== 0) {
        if (opts.execute) {
          throw new ReleaseError(
            `gh 目标仓库核验失败：${(ghTarget.stderr || ghTarget.stdout || '').trim().slice(0, 400)}`
          );
        }
        ctx.warn('gh 无法解析当前目标仓库（dry-run 继续）');
      } else {
        const ghSlug = ghTarget.stdout.trim();
        if (ghSlug.toLowerCase() !== remoteInfo.repoSlug.toLowerCase()) {
          throw new ReleaseError(
            `公开远端 owner/repo 与 gh 目标不一致：远端 ${remoteInfo.repoSlug}，gh ${ghSlug || '(空)'}`
          );
        }
        ctx.log(`✓ 公开远端与 gh 目标一致：${ghSlug}`);
      }
    }
    if (remoteInfo.exists) {
      const lsRemote = await exec.async(
        'git',
        [
          '-C',
          ctx.repoRoot,
          'ls-remote',
          '--heads',
          '--tags',
          remoteInfo.remote,
          `refs/heads/${opts.branch}`,
          `refs/tags/${tag}`,
          `refs/tags/${tag}^{}`
        ],
        { timeoutMs: 60_000 }
      );
      if (lsRemote.status !== 0) {
        if (opts.execute) {
          throw new ReleaseError(
            `无法查询公开远端 ${remoteInfo.remote}：${(lsRemote.stderr || lsRemote.stdout || '').trim().slice(0, 400)}`
          );
        }
        ctx.warn('无法查询公开远端 refs（dry-run 继续，execute 会中止）');
      } else {
        const parsed = parseRemoteRefs(lsRemote.stdout, { branch: opts.branch, tag });
        if (!parsed.branchSha) {
          throw new ReleaseError(
            `公开远端 ${remoteInfo.remote} 没有 refs/heads/${opts.branch}；拒绝在未知历史上创建发布提交`
          );
        }
        publicMainSha = parsed.branchSha;
        remoteTagAlreadyExists = Boolean(parsed.tagSha);
        ctx.log(`公开 ${opts.branch} SHA：${publicMainSha}`);
        if (remoteTagAlreadyExists) {
          ctx.log(`远端已有 ${tag} tag（${parsed.tagSha}）`);
          if (opts.execute) {
            throw new ReleaseError(
              `远端 tag ${tag} 已存在（${parsed.tagSha}）；拒绝覆盖同名 tag 或继续擅自创建公开提交`
            );
          }
        }
        const fetched = await exec.async(
          'git',
          [
            '-C',
            ctx.repoRoot,
            'fetch',
            '--no-tags',
            '--quiet',
            remoteInfo.remote,
            `refs/heads/${opts.branch}`
          ],
          { timeoutMs: 60_000 }
        );
        if (fetched.status !== 0) {
          throw new ReleaseError(
            `无法 fetch 公开 ${opts.branch}：${(fetched.stderr || fetched.stdout || '').trim().slice(0, 400)}`
          );
        }
        const fetchedSha = await exec.async(
          'git',
          ['-C', ctx.repoRoot, 'rev-parse', 'FETCH_HEAD'],
          { timeoutMs: 15_000 }
        );
        if (fetchedSha.status !== 0 || fetchedSha.stdout.trim() !== publicMainSha) {
          throw new ReleaseError(
            `fetch 后公开 ${opts.branch} SHA 变化（查询 ${publicMainSha}，实际 ${fetchedSha.stdout.trim() || '未知'}）；请重试`
          );
        }
      }
    }
    const previousTag = resolvePreviousTag(exec, ctx.repoRoot);
    ctx.log(`开发历史上一个 v* tag：${previousTag ?? '(无，将按 CHANGELOG 生成草稿)'}`);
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

    // 1. Version validation + public snapshot export
    ctx.log('步骤 1/6 版本号校验与公开快照导出');
    const syncPlan = planVersionSync({
      repoRoot: ctx.repoRoot,
      currentVersion,
      nextVersion: opts.version
    });
    for (const line of renderVersionSyncPreview(syncPlan)) ctx.stdout.write(`${line}\n`);
    releaseCommit = devSha;
    if (opts.execute) {
      assertVersionSyncPlan(syncPlan);
      ctx.log('版本号同步只写入导出快照，不在开发分支创建提交');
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
    snapshotDir = makeTemp('studydesk-public-snapshot-');
    if (deps.exportSnapshot) {
      await deps.exportSnapshot({ repoRoot: ctx.repoRoot, outDir: snapshotDir, ref: devSha });
    }
    const exportGate = deps.exportSnapshot
      ? (() => {
          const snapshotScan = scanExportedTree(snapshotDir, { extraTerms, env: ctx.env });
          return {
            ok: snapshotScan.ok,
            fileCount: snapshotScan.fileCount,
            excludedCount: 0,
            includedFiles: snapshotScan.files.filter((rel) => isWhitelistedPublicPath(rel)),
            violations: snapshotScan.violations
          };
        })()
      : runPublicExportGate({
          repoRoot: ctx.repoRoot,
          outDir: snapshotDir,
          ref: devSha,
          extraTerms,
          env: ctx.env,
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
      `✓ 导出聚焦 ${devSha}：${exportGate.fileCount} 个文件，0 违规（已剔除 ${exportGate.excludedCount} 项非白名单路径）`
    );
    const synced = syncExportedSnapshotVersion({
      snapshotDir,
      currentVersion,
      nextVersion: opts.version,
      fsImpl
    });
    if (synced.changed.length > 0) {
      ctx.log(
        `✓ 快照版本号同步：${currentVersion} → ${opts.version}（${synced.changed.length} 个文件）`
      );
    } else {
      ctx.log(`✓ 快照版本号已是 ${opts.version}`);
    }
    assertSnapshotVersion(snapshotDir, opts.version, fsImpl);
    assertSnapshotLicense(snapshotDir, fsImpl);
    const finalTreeScan = scanFinalSnapshot({
      snapshotDir,
      extraTerms,
      env: ctx.env,
      username,
      notesText: ''
    });
    if (!finalTreeScan.ok) {
      throw new ReleaseError(`最终导出树扫描未通过：${finalTreeScan.violations.length} 项违规`, {
        details: finalTreeScan.violations
          .slice(0, 40)
          .map((violation) =>
            violation.file
              ? `[${violation.rule}] ${violation.file}${violation.line ? `:${violation.line}` : ''}`
              : `[${violation.rule}] ${violation.detail ?? ''}`
          )
      });
    }
    ctx.log(`✓ 最终导出树复扫通过：${finalTreeScan.fileCount} 个文件，0 违规`);
    // Create the tree before any build could overwrite a scanned file (e.g.
    // build-fox-icon.mjs rewriting resources/icons/StudyDesk.icns).
    // Freeze the exact scanned bytes into a git tree immediately. All tests
    // and builds run in a separate copy; the commit always reuses this tree.
    const frozenTree = freezeSnapshotTree({
      exec,
      repoRoot: ctx.repoRoot,
      snapshotDir,
      includedFiles: exportGate.includedFiles ?? exportGate.files ?? [],
      env: ctx.env,
      tmpDir: deps.tmpDir ?? os.tmpdir(),
      fsImpl
    });
    snapshotCommit = frozenTree;
    ctx.log(
      `✓ 快照树已冻结：${frozenTree.treeSha}（${frozenTree.entries.size} 个文件；后续构建不会进入该树）`
    );
    buildRoot = makeTemp('studydesk-public-build-');
    for (const entry of fsImpl.readdirSync(snapshotDir, { withFileTypes: true })) {
      fsImpl.cpSync(path.join(snapshotDir, entry.name), path.join(buildRoot, entry.name), {
        recursive: true
      });
    }
    const buildDistAppDir = path.join(buildRoot, 'dist-app');
    const nodeModules = path.join(ctx.repoRoot, 'node_modules');
    if (
      fsImpl.existsSync(nodeModules) &&
      !fsImpl.existsSync(path.join(buildRoot, 'node_modules'))
    ) {
      try {
        fsImpl.symlinkSync(
          nodeModules,
          path.join(buildRoot, 'node_modules'),
          ctx.platform === 'win32' ? 'junction' : 'dir'
        );
      } catch (error) {
        throw new ReleaseError(
          `无法把 node_modules 链接到导出构建目录：${error instanceof Error ? error.message : String(error)}`
        );
      }
    }
    assertSnapshotLicense(snapshotDir, fsImpl);
    ctx.log('✓ 快照 package.json / package-lock.json 许可为 GPL-3.0-only');

    // 2. Full repository gates run inside the exact exported tree.
    ctx.log('步骤 2/6 全仓门禁（导出快照）');
    await runChecked(ctx, exec, 'npm run typecheck', NPM_COMMAND, ['run', 'typecheck'], {
      timeoutMs: 300_000,
      cwd: buildRoot
    });
    const publicBuildCommit = (() => {
      const fromFrozen = normalizeGitCommit(frozenTree.treeSha);
      if (fromFrozen !== 'unknown') return fromFrozen;
      return computeSourceTreeDigest(buildRoot);
    })();
    const publicBuildNumber = (() => {
      const raw = String(ctx.env.STUDYDESK_BUILD_NUMBER ?? '').trim();
      if (/^\d+$/.test(raw)) {
        const parsed = Number.parseInt(raw, 10);
        if (Number.isInteger(parsed) && parsed >= 1 && parsed <= 2_147_483_647) {
          return String(parsed);
        }
      }
      return '1';
    })();
    const publicBuildEnv = {
      ...ctx.env,
      STUDYDESK_BUILD_CHANNEL: 'public',
      STUDYDESK_BUILD_NUMBER: publicBuildNumber,
      ...(publicBuildCommit !== 'unknown' ? { STUDYDESK_BUILD_COMMIT: publicBuildCommit } : {})
    };
    await runChecked(ctx, exec, 'npm run build', NPM_COMMAND, ['run', 'build'], {
      timeoutMs: 600_000,
      env: publicBuildEnv,
      cwd: buildRoot
    });
    await runChecked(
      ctx,
      exec,
      'npm test -- --maxWorkers=4',
      NPM_COMMAND,
      ['test', '--', '--maxWorkers=4'],
      { timeoutMs: 1_200_000, cwd: buildRoot }
    );

    // 3. Public commit-header + license gates. Development history is
    // intentionally not scanned: only the new single snapshot commit is public.
    ctx.log('步骤 3/6 公开提交头与开源合规硬门禁');
    ctx.log('✓ LICENSE 为 GNU GPL-3.0 且导出快照包 license = GPL-3.0-only');

    // 4. Dual-platform builds
    ctx.log('步骤 4/6 双端构建与产物核验');
    if (opts.winMode === 'local' && ctx.platform !== 'win32') {
      throw new ReleaseError(
        `--win-mode local 仅支持 Windows 主机（当前平台：${ctx.platform}）；macOS 请用默认 --win-mode ci`
      );
    }
    const buildVersion = opts.version;
    await runChecked(
      ctx,
      exec,
      'APPLE_SIGN_IDENTITY=- STUDYDESK_NOTARIZE=0 npm run package:mac:dmg',
      NPM_COMMAND,
      ['run', 'package:mac:dmg'],
      {
        timeoutMs: 900_000,
        env: adhocPackageEnv(publicBuildEnv),
        cwd: buildRoot
      }
    );
    const builtApp = path.join(buildDistAppDir, 'StudyDesk.app');
    if (!fsImpl.existsSync(builtApp)) {
      throw new ReleaseError(`macOS 打包完成但未找到 ${builtApp}`);
    }
    await verifyAdhocSignature(ctx, exec, builtApp);
    const dmgName = `StudyDesk-${buildVersion}-macos-arm64.dmg`;
    const dmgPath = path.join(buildDistAppDir, dmgName);
    if (!fsImpl.existsSync(dmgPath)) {
      throw new ReleaseError(`macOS DMG 未生成：${dmgPath}`);
    }
    const dmgSha = sha256File(dmgPath, fsImpl);
    ctx.log(`✓ macOS DMG：${dmgName}（sha256 ${dmgSha}）`);

    fsImpl.mkdirSync(stageRoot, { recursive: true });
    ctx.log(`本轮独立临时发布目录：${stageRoot}`);
    const stagedDmg = path.join(stageRoot, dmgName);
    fsImpl.copyFileSync(dmgPath, stagedDmg);
    const macSumsPath = path.join(stageRoot, 'SHA256SUMS-macos.txt');
    fsImpl.writeFileSync(macSumsPath, `${dmgSha}  ${dmgName}\n`, 'utf8');
    const macAssets = [stagedDmg, macSumsPath];

    let windowsAssets = [];
    if (opts.winMode === 'ci') {
      const workflowPath = path.join(buildRoot, '.github', 'workflows', 'build-windows.yml');
      if (!fsImpl.existsSync(workflowPath)) {
        throw new ReleaseError('win-mode=ci 需要导出快照内 .github/workflows/build-windows.yml');
      }
      const problems = validateWindowsReleaseWorkflow(fsImpl.readFileSync(workflowPath, 'utf8'));
      if (problems.length > 0) {
        throw new ReleaseError('Windows Release workflow 校验未通过', { details: problems });
      }
      const iconCheck = validateWindowsIconAssets(buildRoot, fsImpl);
      if (!iconCheck.ok) {
        throw new ReleaseError('Windows 图标资源校验未通过', { details: iconCheck.problems });
      }
      await runChecked(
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
        { timeoutMs: 300_000, cwd: buildRoot }
      );
      ctx.log('✓ Windows CI 模式：workflow、7 尺寸 ICO 与离线打包单测均通过');
      ctx.log(
        `  触发方式：Draft 创建后显式 gh workflow run build-windows.yml --ref ${tag} -f release_tag=${tag}`
      );
      ctx.log(
        '  Windows CI 会按 version/tag/commit 核对并只上传 .exe / 便携 ZIP / SHA256SUMS-windows.txt'
      );
    } else if (opts.winMode === 'local') {
      await runChecked(ctx, exec, 'npm run package:win', NPM_COMMAND, ['run', 'package:win'], {
        timeoutMs: 900_000,
        env: publicBuildEnv,
        cwd: buildRoot
      });
      await runChecked(
        ctx,
        exec,
        'node scripts/package-win.mjs --verify-release-artifacts',
        process.execPath,
        [path.join(buildRoot, 'scripts', 'package-win.mjs'), '--verify-release-artifacts'],
        { timeoutMs: 120_000, env: publicBuildEnv, cwd: buildRoot }
      );
      const winDir = path.join(buildDistAppDir, 'win-x64');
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
        path.join(buildRoot, 'resources', 'icons', 'StudyDesk.ico')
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
      // Release notes only use the known development baseline. They are never
      // derived by walking the public main history (the two histories diverge).
      const notesRange = previousTag ? `${previousTag}..${devSha}` : `${devSha}^..${devSha}`;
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
    const finalNotesScan = scanFinalSnapshot({
      extraTerms,
      env: ctx.env,
      username,
      notesText
    });
    if (!finalNotesScan.ok) {
      throw new ReleaseError(
        `最终 Release Notes 扫描未通过：${finalNotesScan.violations.length} 项违规`,
        {
          details: finalNotesScan.violations
            .slice(0, 40)
            .map((violation) =>
              violation.file
                ? `[${violation.rule}] ${violation.file}${violation.line ? `:${violation.line}` : ''}`
                : `[${violation.rule}] ${violation.detail ?? ''}`
            )
        }
      );
    }
    ctx.log('✓ 最终 Release Notes 复扫通过：0 违规');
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
      '--draft',
      '--verify-tag',
      ...(remoteInfo.repoSlug ? ['--repo', remoteInfo.repoSlug] : [])
    ];
    const releaseUrl = remoteInfo.repoSlug
      ? `https://github.com/${remoteInfo.repoSlug}/releases/tag/${tag}`
      : `(GitHub Release ${tag})`;
    let published = false;
    if (opts.execute) {
      if (remoteInfo.exists) {
        if (remoteTagAlreadyExists) {
          throw new ReleaseError(
            `远端 tag ${tag} 已存在：仅在已核对发布树和目标后允许续传附件；本次拒绝覆盖或重建 tag`
          );
        }
        const pushTargets = resolvePushTargets(exec, ctx.repoRoot, remoteInfo.remote);
        assertSinglePushTarget(pushTargets, remoteInfo.repoSlug, remoteInfo.remote);
        ctx.log(`✓ push 目标与 gh 仓库一致：${remoteInfo.repoSlug}`);
        const identity = neutralIdentity(ctx.env, extraTerms, username);
        snapshotCommit = createPublicSnapshotCommit({
          exec,
          repoRoot: ctx.repoRoot,
          snapshotDir,
          includedFiles: exportGate.includedFiles ?? exportGate.files ?? [],
          parentSha: publicMainSha,
          identity,
          message: `chore(release): StudyDesk ${tag}`,
          frozenTree,
          env: ctx.env,
          tmpDir: deps.tmpDir ?? os.tmpdir(),
          fsImpl
        });
        releaseCommit = snapshotCommit.releaseSha;
        ctx.log(
          `✓ 公开快照提交：${releaseCommit}（单父 ${publicMainSha}，树 ${snapshotCommit.treeSha}，${snapshotCommit.files.length} 个文件）`
        );
        const releaseCommits = collectCommits(
          exec,
          ctx.repoRoot,
          `${publicMainSha}..${releaseCommit}`
        );
        const snapshotViolations = scanCommitHeaders(releaseCommits, { extraTerms, username });
        if (
          releaseCommits.length !== 1 ||
          releaseCommits[0]?.hash !== releaseCommit ||
          snapshotViolations.length > 0
        ) {
          throw new ReleaseError('公开发布提交图/提交头校验失败', {
            details: [
              `范围 ${publicMainSha.slice(0, 12)}..${releaseCommit.slice(0, 12)} 应恰好 1 条提交，实际 ${releaseCommits.length}`,
              ...snapshotViolations.map((violation) => `[${violation.rule}] ${violation.field}`)
            ]
          });
        }
        const graph = verifyPublicReleaseGraph({
          exec,
          repoRoot: ctx.repoRoot,
          publicMainSha,
          releaseSha: releaseCommit,
          tag,
          env: ctx.env
        });
        ctx.log(
          `✓ ${tag} 图校验通过：唯一父 ${graph.parentSha.slice(0, 12)}，1 条提交，零脱敏违规`
        );

        const pushPlan = buildAtomicPublicPushPlan({
          remote: remoteInfo.remote,
          releaseSha: releaseCommit,
          branch: opts.branch,
          tag
        });
        const prePush = await exec.async(
          'git',
          [
            '-C',
            ctx.repoRoot,
            'ls-remote',
            '--heads',
            remoteInfo.remote,
            `refs/heads/${opts.branch}`
          ],
          { timeoutMs: 60_000 }
        );
        if (prePush.status !== 0) {
          throw new ReleaseError(
            `推送前无法复核公开 ${opts.branch}：${(prePush.stderr || prePush.stdout || '').trim().slice(0, 400)}`
          );
        }
        const prePushSha = parseRemoteRefs(prePush.stdout, { branch: opts.branch }).branchSha;
        if (prePushSha !== publicMainSha) {
          throw new ReleaseError(
            `公开 ${opts.branch} 在发布期间前进（期望 ${publicMainSha}，实际 ${prePushSha ?? '缺失'}）；已中止推送，请基于新父提交重跑`
          );
        }
        await runChecked(
          ctx,
          exec,
          `git ${pushPlan.args.join(' ')}`,
          'git',
          ['-C', ctx.repoRoot, ...pushPlan.args],
          { timeoutMs: 60_000 }
        );
        const remoteVerify = await exec.async(
          'git',
          [
            '-C',
            ctx.repoRoot,
            'ls-remote',
            remoteInfo.remote,
            `refs/heads/${opts.branch}`,
            `refs/tags/${tag}`
          ],
          { timeoutMs: 60_000 }
        );
        if (remoteVerify.status !== 0) {
          throw new ReleaseError(
            `原子推送后无法复核远端 refs：${(remoteVerify.stderr || '').trim().slice(0, 400)}`
          );
        }
        const verifiedRefs = parseRemoteRefs(remoteVerify.stdout, { branch: opts.branch, tag });
        if (verifiedRefs.branchSha !== releaseCommit) {
          throw new ReleaseError(
            `远端分支 ${opts.branch} 未指向发布 SHA（期望 ${releaseCommit}，实际 ${verifiedRefs.branchSha ?? '缺失'}）`
          );
        }
        if (verifiedRefs.tagSha !== releaseCommit) {
          throw new ReleaseError(
            `远端 tag ${tag} 未指向发布 SHA（期望 ${releaseCommit}，实际 ${verifiedRefs.tagSha ?? '缺失'}）`
          );
        }
        pushCompleted = true;
        ctx.log(`✓ 原子推送完成：${opts.branch} 与 ${tag} → ${releaseCommit}`);
        const pushedTarget = resolvePushTargets(exec, ctx.repoRoot, remoteInfo.remote);
        assertSinglePushTarget(pushedTarget, remoteInfo.repoSlug, remoteInfo.remote);
        await runChecked(ctx, exec, `gh ${publishArgs.join(' ')}`, 'gh', publishArgs, {
          timeoutMs: 600_000
        });
        published = true;
        ctx.log(`✓ GitHub Release 已创建（Draft）：${releaseUrl}`);
        if (opts.winMode === 'ci') {
          await runChecked(
            ctx,
            exec,
            `gh workflow run build-windows.yml --ref ${tag} -f release_tag=${tag}`,
            'gh',
            [
              'workflow',
              'run',
              'build-windows.yml',
              '--ref',
              tag,
              '-f',
              `release_tag=${tag}`,
              ...(remoteInfo.repoSlug ? ['--repo', remoteInfo.repoSlug] : [])
            ],
            { timeoutMs: 60_000 }
          );
          ctx.log(`✓ 已 dispatch Windows CI（对应 SHA ${releaseCommit}）`);
          const ci = await waitForWindowsRelease({
            exec,
            repoSlug: remoteInfo.repoSlug,
            tag,
            version: opts.version,
            releaseSha: releaseCommit,
            timeoutMs: deps.windowsCiTimeoutMs ?? 30 * 60_000,
            intervalMs: deps.windowsCiPollMs ?? 15_000,
            sleep: deps.sleep,
            log: ctx.log
          });
          void ci;
        }
        const finalRelease = await finalizePublicRelease({
          ctx,
          exec,
          repoSlug: remoteInfo.repoSlug,
          tag,
          releaseUrl,
          draft: opts.draft,
          closeIssues: opts.closeIssues
        });
        releasePublic = finalRelease.published;
      } else {
        throw new ReleaseError(`远端 ${remoteInfo.remote} 不存在，无法 push`);
      }
    } else {
      ctx.log('dry-run：以下命令不会执行：');
      const dryRunPush = buildDryRunPushPreview({
        remote: remoteInfo.remote,
        branch: opts.branch,
        tag
      });
      ctx.stdout.write(`  $ git ${dryRunPush.join(' ')}\n`);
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
      [
        '提交',
        opts.execute
          ? `${releaseCommit}（公开快照，单父 ${publicMainSha.slice(0, 12)}）`
          : `${releaseCommit}（dry-run 未创建公开快照提交）`
      ],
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
          : releasePublic
            ? `已关闭 ${opts.closeIssues.join(', ')}`
            : `仅预览 ${opts.closeIssues.join(', ')}`
      ],
      [
        '发布状态',
        published
          ? !releasePublic
            ? '已创建 Draft Release；未公开前不关单'
            : '已发布（默认应使用 --draft）'
          : 'dry-run 未发布'
      ]
    ]);
    if (opts.execute) {
      keepStage = false;
      ctx.log(
        releasePublic
          ? '发布完成，已清理临时打包目录'
          : 'Draft Release 已创建且未公开，已清理临时打包目录'
      );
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
      publicMainSha,
      snapshotTree: snapshotCommit?.treeSha ?? null,
      notesPath: stageNotesPath,
      stageRoot,
      buildRoot,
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
    keepStage = true;
    ctx.stderr.write(
      `[${ctx.now().toTimeString().slice(0, 8)}] [release:public] 失败：${releaseError.message}\n`
    );
    for (const detail of releaseError.details ?? []) {
      ctx.stderr.write(`  ${detail}\n`);
    }
    if (pushCompleted) {
      const recovery = [
        `远端分支/tag 已推送：${releaseCommit}`,
        `保留产物与 Release Notes：${stageRoot}（${stageNotesPath}）`,
        `续传指引：核对 Release 后执行 gh release create ${tag} --draft --verify-tag --notes-file ${stageNotesPath}${repoSlug ? ` --repo ${repoSlug}` : ''}`
      ];
      for (const line of recovery) ctx.stderr.write(`  ${line}\n`);
      releaseError.details = [...(releaseError.details ?? []), ...recovery];
    }
    return {
      ok: false,
      exitCode: releaseError.exitCode ?? 1,
      error: releaseError,
      draft: opts.draft,
      releaseCommit,
      stageRoot,
      buildRoot,
      notesPath: stageNotesPath,
      preservedArtifacts: true
    };
  } finally {
    // buildRoot lives outside tempRoots and is cleaned explicitly: dry-run
    // keeps notes, and post-push failures keep resumable artifacts.
    for (const dir of tempRoots) {
      try {
        fsImpl.rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore temp cleanup failure
      }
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

/**
 * Async, process-group aware command execution for the three MCP smoke
 * probes. It mirrors spawnSyncCommand diagnostics but enforces a total
 * deadline and cleans descendants that survive SIGTERM.
 */
export function spawnMcpCommand(command, args = [], options = {}) {
  const timeoutMs = Math.max(1_000, Math.min(options.timeoutMs ?? 30_000, 60_000));
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, {
        cwd: options.cwd,
        env: options.env,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true
      });
    } catch (error) {
      resolve({ status: 1, stdout: '', stderr: '', signal: null, error });
      return;
    }
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    let exitInfo = null;
    let closeInfo = null;
    let spawnError = null;
    let graceTimer = null;
    let hardTimer = null;
    let killSent = false;
    const killTree = (signal) => {
      if (!child?.pid) return;
      if (process.platform === 'win32') {
        try {
          child.kill(signal);
        } catch {
          // already gone
        }
        return;
      }
      try {
        process.kill(-child.pid, signal);
      } catch {
        try {
          child.kill(signal);
        } catch {
          // already gone
        }
      }
    };
    const errorFor = () =>
      timedOut
        ? formatTimedOutCommand(
            command,
            args,
            timeoutMs,
            closeInfo?.signal ?? exitInfo?.signal ?? 'SIGTERM'
          )
        : spawnError;
    const finish = (status, signal, error) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (graceTimer) clearTimeout(graceTimer);
      if (hardTimer) clearTimeout(hardTimer);
      resolve({
        status: typeof status === 'number' ? status : 1,
        stdout,
        stderr,
        signal: signal ?? null,
        error: error ?? null
      });
    };
    const settleAfterTimeout = () => {
      if (closeInfo) finish(1, closeInfo.signal ?? exitInfo?.signal ?? 'SIGTERM', errorFor());
    };
    const ensureKillPass = () => {
      if (killSent) return;
      killSent = true;
      if (graceTimer) clearTimeout(graceTimer);
      killTree('SIGKILL');
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killTree('SIGTERM');
      graceTimer = setTimeout(() => {
        killSent = true;
        killTree('SIGKILL');
        hardTimer = setTimeout(
          () => finish(1, closeInfo?.signal ?? exitInfo?.signal ?? 'SIGKILL', errorFor()),
          5_000
        );
      }, 2_000);
    }, timeoutMs);
    child.stdout?.on('data', (chunk) => {
      if (stdout.length < 8 * 1024 * 1024) stdout += chunk.toString('utf8');
    });
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 8 * 1024 * 1024) stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      spawnError = error;
      if (closeInfo) finish(1, closeInfo.signal ?? null, errorFor());
    });
    child.on('exit', (code, signal) => {
      exitInfo = { code, signal: signal ? String(signal) : null };
      if (timedOut) {
        if (closeInfo) settleAfterTimeout();
        return;
      }
      if (closeInfo) finish(code, signal, errorFor());
    });
    child.on('close', (code, signal) => {
      closeInfo = { code, signal: signal ? String(signal) : null };
      if (timedOut) {
        ensureKillPass();
        settleAfterTimeout();
        return;
      }
      finish(code, signal, errorFor());
    });
  });
}
