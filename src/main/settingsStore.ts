import { isFrameFeedbackMaxMb } from '../shared/frameFeedback';
import { isDistillContentPresetId } from '../shared/distillPolicy';
import { sanitizeShortcutOverrides } from '../shared/shortcutRegistry';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  clampDistillIntervalSeconds,
  DEFAULT_STUDYDESK_SETTINGS,
  maskApiKey,
  type AsrMode,
  type AsrProvider,
  type BrandLogoId,
  type EndpointTestDraft,
  type EndpointTestKind,
  type OpenAiEndpointConfig,
  type OpenAiEndpointUpdate,
  type PublicStudyDeskSettings,
  type SettingsFieldConflict,
  type SettingsSummary,
  type StudyDeskSettings,
  type TestEndpointResult,
  type UpdateSettingsInput
} from '../shared/settings';
import { sanitizeHiddenModules } from '../shared/modules';
import type {
  LocalVideoHostingMode,
  SceneSensitivity,
  WebDistillDetectionMode
} from '../shared/tasks';
import {
  formatSettingsYamlIssues,
  parseSettingsYaml,
  parseSettingsYamlStrict,
  serializeSettingsYaml,
  type SettingsYamlIssue
} from './settingsYaml';
import { isLoopbackOrPrivateBaseUrl } from './transcriber';

const CONFIG_FILE_NAMES = ['config.yaml', 'conf.yaml', 'config.yml', 'conf.yml'] as const;

export interface SettingsPathOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
}

export interface PublicSettingsOptions {
  configPath?: string;
  courseSessionDir?: string;
  userDataDir?: string;
}

function existingFile(candidate: string): boolean {
  try {
    return fs.statSync(candidate).isFile();
  } catch {
    return false;
  }
}

function findExistingConfigFile(dir: string): string | null {
  for (const name of CONFIG_FILE_NAMES) {
    const candidate = path.join(dir, name);
    if (existingFile(candidate)) return candidate;
  }
  return null;
}

function isWithin(parent: string, candidate: string): boolean {
  const relative = path.relative(path.resolve(parent), path.resolve(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function isTemporaryUserDataDir(userDataDir: string): boolean {
  const roots = new Set<string>([path.resolve(os.tmpdir())]);
  try {
    roots.add(fs.realpathSync(os.tmpdir()));
  } catch {
    // os.tmpdir() may not exist in sandboxed or overridden environments.
  }
  let realCandidate: string | null = null;
  try {
    realCandidate = fs.realpathSync(userDataDir);
  } catch {
    // The directory may not exist yet; fall back to its lexical path.
  }
  for (const root of roots) {
    if (isWithin(root, userDataDir)) return true;
    if (realCandidate && isWithin(root, realCandidate)) return true;
  }
  return false;
}

/**
 * Resolves the active user YAML config file:
 * 1. `STUDYDESK_CONFIG_PATH` (the configured file);
 * 2. `STUDYDESK_CONFIG_DIR` (existing config.yaml/conf.yaml/config.yml/conf.yml);
 * 3. isolated runs (`STUDYDESK_USER_DATA` or tmpdir userData) -> `<userData>/config.yaml`;
 * 4. normal desktop launch -> `~/.studydesk/config.yaml` (or an existing alias).
 */
export function resolveSettingsPath(
  userDataDir: string,
  options: SettingsPathOptions = {}
): string {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? os.homedir();

  const explicitPath = env.STUDYDESK_CONFIG_PATH;
  if (explicitPath && explicitPath.trim()) return explicitPath;

  const explicitDir = env.STUDYDESK_CONFIG_DIR?.trim();
  if (explicitDir) {
    return findExistingConfigFile(explicitDir) ?? path.join(explicitDir, 'config.yaml');
  }

  if (env.STUDYDESK_USER_DATA !== undefined || isTemporaryUserDataDir(userDataDir)) {
    return path.join(userDataDir, 'config.yaml');
  }

  const userConfigDir = path.join(homeDir, '.studydesk');
  return findExistingConfigFile(userConfigDir) ?? path.join(userConfigDir, 'config.yaml');
}

export function settingsPath(userDataDir: string, options: SettingsPathOptions = {}): string {
  return resolveSettingsPath(userDataDir, options);
}

export function legacyJsonSettingsPath(userDataDir: string): string {
  return path.join(userDataDir, 'settings.json');
}

export function courseSessionDirFor(userDataDir: string): string {
  return path.join(userDataDir, 'Partitions', 'course');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function settingsStringValue(value: unknown, fallback: string): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return fallback;
}

function booleanValue(value: unknown, fallback: boolean): boolean {
  return typeof value === 'boolean' ? value : fallback;
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function mergeEndpoint(defaults: OpenAiEndpointConfig, raw: unknown): OpenAiEndpointConfig {
  const record = isRecord(raw) ? raw : {};
  const language = settingsStringValue(record.language, defaults.language ?? '').trim();
  return {
    enabled: booleanValue(record.enabled, defaults.enabled),
    baseUrl: settingsStringValue(record.baseUrl, defaults.baseUrl),
    apiKey: settingsStringValue(record.apiKey, defaults.apiKey),
    model: settingsStringValue(record.model, defaults.model),
    ...(language ? { language } : {})
  };
}

function cloneDefaults(): StudyDeskSettings {
  return {
    vaultDir: null,
    frameFeedbackEnabled: DEFAULT_STUDYDESK_SETTINGS.frameFeedbackEnabled,
    frameFeedbackMaxMb: DEFAULT_STUDYDESK_SETTINGS.frameFeedbackMaxMb,
    asr: {
      ...DEFAULT_STUDYDESK_SETTINGS.asr,
      customTerms: [...DEFAULT_STUDYDESK_SETTINGS.asr.customTerms],
      openai: { ...DEFAULT_STUDYDESK_SETTINGS.asr.openai }
    },
    distill: { ...DEFAULT_STUDYDESK_SETTINGS.distill },
    llm: { ...DEFAULT_STUDYDESK_SETTINGS.llm },
    embedding: { ...DEFAULT_STUDYDESK_SETTINGS.embedding },
    appearance: { ...DEFAULT_STUDYDESK_SETTINGS.appearance },
    plugins: { hiddenModules: [...DEFAULT_STUDYDESK_SETTINGS.plugins.hiddenModules] },
    shortcuts: {}
  };
}

const ASR_MODES: readonly AsrMode[] = ['realtime', 'offline'];
const ASR_PROVIDERS: readonly AsrProvider[] = ['local-whisper', 'macos-speech', 'openai-api'];
const DETECTION_MODES: readonly WebDistillDetectionMode[] = ['scene', 'hybrid', 'interval'];
const SENSITIVITIES: readonly SceneSensitivity[] = ['low', 'medium', 'high'];
const LOCAL_VIDEO_HOSTING_MODES: readonly LocalVideoHostingMode[] = ['move', 'copy'];
const BRAND_LOGOS: readonly BrandLogoId[] = ['owl', 'fox', 'bear', 'cat'];

/** Merge a raw JSON document over the defaults, keeping every missing key. */
export function sanitizeSettings(raw: unknown): StudyDeskSettings {
  const record = isRecord(raw) ? raw : {};
  const defaults = cloneDefaults();
  const asr = isRecord(record.asr) ? record.asr : {};
  const distill = isRecord(record.distill) ? record.distill : {};
  const appearance = isRecord(record.appearance) ? record.appearance : {};
  const plugins = isRecord(record.plugins) ? record.plugins : {};
  const rawTerms = Array.isArray(asr.customTerms) ? asr.customTerms : [];
  const customTerms = rawTerms
    .filter((term): term is string => typeof term === 'string')
    .map((term) => term.trim())
    .filter(Boolean);
  const embedding = isRecord(record.embedding) ? record.embedding : {};
  const rawMode = asr.mode;
  const rawProvider = asr.provider;
  const rawDetection = distill.defaultDetectionMode;
  const rawSensitivity = distill.defaultSensitivity;
  const rawHostingMode = distill.localVideoHostingMode;
  const rawLogo = appearance.brandLogo;
  const rawOrientation = appearance.defaultSplitOrientation;
  return {
    vaultDir:
      typeof record.vaultDir === 'string' && record.vaultDir.trim() ? record.vaultDir.trim() : null,
    frameFeedbackEnabled: record.frameFeedbackEnabled === true,
    frameFeedbackMaxMb: isFrameFeedbackMaxMb(record.frameFeedbackMaxMb)
      ? record.frameFeedbackMaxMb
      : defaults.frameFeedbackMaxMb,
    asr: {
      mode: ASR_MODES.includes(rawMode as AsrMode) ? (rawMode as AsrMode) : defaults.asr.mode,
      provider: ASR_PROVIDERS.includes(rawProvider as AsrProvider)
        ? (rawProvider as AsrProvider)
        : defaults.asr.provider,
      customTerms,
      openai: mergeEndpoint(defaults.asr.openai, asr.openai)
    },
    distill: {
      ...(isDistillContentPresetId(distill.contentProfile)
        ? { contentProfile: distill.contentProfile }
        : {}),
      contentUseAdvanced: distill.contentUseAdvanced === true,
      defaultDetectionMode: DETECTION_MODES.includes(rawDetection as WebDistillDetectionMode)
        ? (rawDetection as WebDistillDetectionMode)
        : defaults.distill.defaultDetectionMode,
      defaultSensitivity: SENSITIVITIES.includes(rawSensitivity as SceneSensitivity)
        ? (rawSensitivity as SceneSensitivity)
        : defaults.distill.defaultSensitivity,
      defaultIntervalSeconds: clampDistillIntervalSeconds(
        numberValue(distill.defaultIntervalSeconds, defaults.distill.defaultIntervalSeconds),
        defaults.distill.defaultIntervalSeconds
      ),
      captureAudio: booleanValue(distill.captureAudio, defaults.distill.captureAudio),
      autoStartOnPlay: booleanValue(distill.autoStartOnPlay, false),
      autoFinalizeOnLessonSwitch: booleanValue(
        distill.autoFinalizeOnLessonSwitch,
        defaults.distill.autoFinalizeOnLessonSwitch
      ),
      localVideoHostingMode: LOCAL_VIDEO_HOSTING_MODES.includes(
        rawHostingMode as LocalVideoHostingMode
      )
        ? (rawHostingMode as LocalVideoHostingMode)
        : defaults.distill.localVideoHostingMode
    },
    llm: mergeEndpoint(defaults.llm, record.llm),
    embedding: {
      ...mergeEndpoint(defaults.embedding, embedding),
      dimensions: Math.max(
        1,
        Math.round(numberValue(embedding.dimensions, defaults.embedding.dimensions))
      )
    },
    appearance: {
      brandLogo: BRAND_LOGOS.includes(rawLogo as BrandLogoId)
        ? (rawLogo as BrandLogoId)
        : defaults.appearance.brandLogo,
      defaultSplitOrientation:
        rawOrientation === 'vertical' || rawOrientation === 'horizontal'
          ? rawOrientation
          : defaults.appearance.defaultSplitOrientation
    },
    plugins: {
      hiddenModules: sanitizeHiddenModules(plugins.hiddenModules)
    },
    shortcuts: sanitizeShortcutOverrides(record.shortcuts)
  };
}

function parseSettingsDocument(target: string, raw: string): Record<string, unknown> {
  if (target.toLowerCase().endsWith('.json')) {
    try {
      const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (isRecord(parsed)) return parsed;
      return {};
    } catch {
      // Fall through to the permissive YAML parser so JSON-extension files still load.
    }
  }
  return parseSettingsYaml(raw);
}

interface SettingsFileInspection {
  target: string;
  exists: boolean;
  raw: string | null;
  readError: string | null;
  parseWarning: string | null;
  backupPath: string | null;
}

function settingsErrorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function settingsTimestampSlug(): string {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function ensureInvalidBackup(target: string, raw: string): string | null {
  const dir = path.dirname(target);
  const prefix = `${path.basename(target)}.invalid.`;
  try {
    for (const name of fs.readdirSync(dir)) {
      if (!name.startsWith(prefix) || !name.endsWith('.bak')) continue;
      try {
        if (fs.readFileSync(path.join(dir, name), 'utf8') === raw) return path.join(dir, name);
      } catch {
        // ignore unreadable candidates
      }
    }
  } catch {
    // directory may not exist yet
  }
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const suffix = attempt === 0 ? '' : `-${crypto.randomBytes(2).toString('hex')}`;
    const candidate = path.join(dir, `${prefix}${settingsTimestampSlug()}${suffix}.bak`);
    try {
      fs.writeFileSync(candidate, raw, { flag: 'wx', mode: 0o600 });
      try {
        fs.chmodSync(candidate, 0o600);
      } catch {
        // best effort
      }
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') continue;
      return null;
    }
  }
  return null;
}

function inspectSettingsTarget(target: string): SettingsFileInspection {
  const base: SettingsFileInspection = {
    target,
    exists: false,
    raw: null,
    readError: null,
    parseWarning: null,
    backupPath: null
  };
  if (!fs.existsSync(target)) return base;
  let raw: string;
  try {
    raw = fs.readFileSync(target, 'utf8');
  } catch (error) {
    const message = settingsErrorText(error);
    return {
      ...base,
      exists: true,
      readError: message,
      parseWarning: `读取配置文件失败：${message}`
    };
  }
  let issues: SettingsYamlIssue[] = [];
  if (target.toLowerCase().endsWith('.json')) {
    try {
      const parsed: unknown = JSON.parse(raw.replace(/^\uFEFF/, ''));
      if (!isRecord(parsed)) {
        issues = [{ line: 1, code: 'unrecognized-line', message: 'JSON 顶层必须是对象' }];
      }
    } catch {
      issues = parseSettingsYamlStrict(raw).issues;
      if (issues.length === 0) {
        issues = [{ line: 1, code: 'unrecognized-line', message: 'JSON 解析失败' }];
      }
    }
  } else {
    issues = parseSettingsYamlStrict(raw).issues;
  }
  if (issues.length === 0) return { ...base, exists: true, raw };
  const backupPath = ensureInvalidBackup(target, raw);
  return {
    ...base,
    exists: true,
    raw,
    parseWarning: `配置文件 ${path.basename(target)} 存在 ${issues.length} 处语法错误：${formatSettingsYamlIssues(issues)}`,
    backupPath
  };
}

function writeSettingsFile(target: string, settings: StudyDeskSettings): void {
  const dir = path.dirname(target);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (path.basename(dir) === '.studydesk') {
      try {
        fs.chmodSync(dir, 0o700);
      } catch {
        // Permission tightening is best-effort on exotic filesystems.
      }
    }
  }
  const content = serializeSettingsYaml(settings);
  let lastError: unknown = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const temp = path.join(
      dir,
      `.${path.basename(target)}.tmp-${process.pid}-${crypto.randomBytes(4).toString('hex')}`
    );
    try {
      const fd = fs.openSync(temp, 'wx', 0o600);
      try {
        fs.writeFileSync(fd, content, 'utf8');
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(temp, target);
      try {
        fs.chmodSync(target, 0o600);
      } catch {
        // best effort
      }
      return;
    } catch (error) {
      lastError = error;
      try {
        fs.rmSync(temp, { force: true });
      } catch {
        // best effort
      }
      if ((error as NodeJS.ErrnoException).code === 'EEXIST' && attempt < 4) continue;
      throw error;
    }
  }
  throw lastError instanceof Error ? lastError : new Error(`无法写入配置文件：${target}`);
}

export function loadSettings(
  userDataDir: string,
  options: SettingsPathOptions = {}
): StudyDeskSettings {
  const target = resolveSettingsPath(userDataDir, options);
  return loadSettingsFromTarget(target, userDataDir);
}

function loadSettingsFromTarget(target: string, userDataDir: string): StudyDeskSettings {
  const inspection = inspectSettingsTarget(target);
  if (inspection.exists) {
    if (inspection.raw === null) return cloneDefaults();
    try {
      return sanitizeSettings(parseSettingsDocument(target, inspection.raw));
    } catch {
      return cloneDefaults();
    }
  }
  const legacy = legacyJsonSettingsPath(userDataDir);
  if (fs.existsSync(legacy)) {
    try {
      const raw = fs.readFileSync(legacy, 'utf8');
      const migrated = sanitizeSettings(JSON.parse(raw.replace(/^\uFEFF/, '')) as unknown);
      try {
        writeSettingsFile(target, migrated);
      } catch {
        // Migration persistence is best-effort; keep the loaded values in memory either way.
      }
      return migrated;
    } catch {
      return cloneDefaults();
    }
  }
  return cloneDefaults();
}

function applyEndpointUpdate(
  target: OpenAiEndpointConfig,
  patch: OpenAiEndpointUpdate | undefined
): void {
  if (!patch) return;
  if (typeof patch.enabled === 'boolean') target.enabled = patch.enabled;
  if (typeof patch.baseUrl === 'string') target.baseUrl = patch.baseUrl.trim();
  if (typeof patch.model === 'string' && patch.model.trim()) target.model = patch.model.trim();
  if (typeof patch.language === 'string') {
    const language = patch.language.trim();
    if (language) target.language = language;
    else delete target.language;
  }
  if (patch.apiKey !== undefined) {
    if (patch.apiKey === '') target.apiKey = '';
    else if (patch.apiKey.trim()) target.apiKey = patch.apiKey.trim();
  }
}

function applySettingsPatch(
  base: StudyDeskSettings,
  patch: UpdateSettingsInput
): StudyDeskSettings {
  const next: StudyDeskSettings = {
    vaultDir: patch.vaultDir === undefined ? base.vaultDir : patch.vaultDir,
    frameFeedbackEnabled:
      typeof patch.frameFeedbackEnabled === 'boolean'
        ? patch.frameFeedbackEnabled
        : base.frameFeedbackEnabled,
    frameFeedbackMaxMb: isFrameFeedbackMaxMb(patch.frameFeedbackMaxMb)
      ? patch.frameFeedbackMaxMb
      : base.frameFeedbackMaxMb,
    asr: {
      ...base.asr,
      customTerms: [...base.asr.customTerms],
      openai: { ...base.asr.openai }
    },
    distill: { ...base.distill },
    llm: { ...base.llm },
    embedding: { ...base.embedding },
    appearance: { ...base.appearance },
    plugins: { hiddenModules: [...base.plugins.hiddenModules] },
    shortcuts: { ...base.shortcuts }
  };
  if (patch.asr) {
    if (patch.asr.mode !== undefined) next.asr.mode = patch.asr.mode;
    if (patch.asr.provider !== undefined) next.asr.provider = patch.asr.provider;
    if (patch.asr.customTerms !== undefined) {
      next.asr.customTerms = patch.asr.customTerms
        .map((term) => term.trim())
        .filter(Boolean)
        .slice(0, 200);
    }
    applyEndpointUpdate(next.asr.openai, patch.asr.openai);
  }
  if (patch.distill) {
    if (typeof patch.distill.contentUseAdvanced === 'boolean')
      next.distill.contentUseAdvanced = patch.distill.contentUseAdvanced;
    if (isDistillContentPresetId(patch.distill.contentProfile))
      next.distill.contentProfile = patch.distill.contentProfile;
    if (patch.distill.defaultDetectionMode !== undefined) {
      next.distill.defaultDetectionMode = patch.distill.defaultDetectionMode;
    }
    if (patch.distill.defaultSensitivity !== undefined) {
      next.distill.defaultSensitivity = patch.distill.defaultSensitivity;
    }
    if (patch.distill.defaultIntervalSeconds !== undefined) {
      next.distill.defaultIntervalSeconds = clampDistillIntervalSeconds(
        patch.distill.defaultIntervalSeconds,
        next.distill.defaultIntervalSeconds
      );
    }
    if (patch.distill.captureAudio !== undefined) {
      next.distill.captureAudio = patch.distill.captureAudio;
    }
    if (patch.distill.autoStartOnPlay !== undefined) {
      next.distill.autoStartOnPlay = patch.distill.autoStartOnPlay;
    }
    if (patch.distill.autoFinalizeOnLessonSwitch !== undefined) {
      next.distill.autoFinalizeOnLessonSwitch = patch.distill.autoFinalizeOnLessonSwitch;
    }
    if (patch.distill.localVideoHostingMode !== undefined) {
      next.distill.localVideoHostingMode = LOCAL_VIDEO_HOSTING_MODES.includes(
        patch.distill.localVideoHostingMode
      )
        ? patch.distill.localVideoHostingMode
        : next.distill.localVideoHostingMode;
    }
  }
  applyEndpointUpdate(next.llm, patch.llm);
  applyEndpointUpdate(next.embedding, patch.embedding);
  if (patch.embedding?.dimensions !== undefined) {
    const dimensions = Number(patch.embedding.dimensions);
    if (Number.isFinite(dimensions) && dimensions > 0) {
      next.embedding.dimensions = Math.round(dimensions);
    }
  }
  if (patch.appearance) {
    if (patch.appearance.brandLogo !== undefined) {
      next.appearance.brandLogo = patch.appearance.brandLogo;
    }
    if (patch.appearance.defaultSplitOrientation !== undefined) {
      next.appearance.defaultSplitOrientation = patch.appearance.defaultSplitOrientation;
    }
  }
  if (patch.plugins?.hiddenModules !== undefined) {
    next.plugins.hiddenModules = sanitizeHiddenModules(patch.plugins.hiddenModules);
  }
  if (patch.shortcuts !== undefined) {
    next.shortcuts = sanitizeShortcutOverrides(patch.shortcuts);
  }
  return sanitizeSettings(next);
}

function plainValueEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => item === right[index]);
  }
  return false;
}

function findExpectedBaseConflicts(
  patchNode: Record<string, unknown>,
  expectedNode: Record<string, unknown>,
  currentNode: Record<string, unknown>,
  prefix: string,
  conflicts: SettingsFieldConflict[]
): void {
  for (const [key, patchValue] of Object.entries(patchNode)) {
    if (
      patchValue === undefined ||
      key === 'apiKey' ||
      key === 'allowSavedKeyAcrossOrigin' ||
      !(key in expectedNode) ||
      expectedNode[key] === undefined
    ) {
      continue;
    }
    if (key === 'shortcuts' && isRecord(patchValue)) {
      const fieldPath = prefix ? `${prefix}.${key}` : key;
      const expectedRecord = isRecord(expectedNode[key]) ? expectedNode[key] : {};
      const currentRecord = isRecord(currentNode[key]) ? currentNode[key] : {};
      if (!plainValueEqual(patchValue, expectedRecord) && !plainValueEqual(currentRecord, patchValue) && !plainValueEqual(currentRecord, expectedRecord)) {
        conflicts.push({ path: fieldPath });
      }
      continue;
    }
    const expectedValue = expectedNode[key];
    const currentValue = currentNode[key];
    const fieldPath = prefix ? `${prefix}.${key}` : key;
    if (isRecord(patchValue) && isRecord(expectedValue)) {
      findExpectedBaseConflicts(
        patchValue,
        expectedValue,
        isRecord(currentValue) ? currentValue : {},
        fieldPath,
        conflicts
      );
      continue;
    }
    if (
      !plainValueEqual(patchValue, expectedValue) &&
      !plainValueEqual(currentValue, patchValue) &&
      !plainValueEqual(currentValue, expectedValue)
    ) {
      conflicts.push({ path: fieldPath });
    }
  }
}

function omitConflictPaths(
  patch: UpdateSettingsInput,
  conflictPaths: ReadonlySet<string>
): UpdateSettingsInput {
  const filtered: UpdateSettingsInput = { ...patch };
  delete filtered.expectedBase;
  const filterNode = (node: Record<string, unknown>, prefix: string): Record<string, unknown> => {
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(node)) {
      if (value === undefined) continue;
      const fieldPath = prefix ? `${prefix}.${key}` : key;
      if (conflictPaths.has(fieldPath)) continue;
      if (isRecord(value)) {
        if (key === 'shortcuts') {
          out[key] = value;
          continue;
        }
        const child = filterNode(value, fieldPath);
        if (Object.keys(child).length > 0) out[key] = child;
      } else {
        out[key] = value;
      }
    }
    return out;
  };
  return filterNode(filtered as Record<string, unknown>, '') as UpdateSettingsInput;
}

export function resolveSettingsExpectedBaseConflicts(
  current: StudyDeskSettings,
  patch: UpdateSettingsInput
): { conflicts: SettingsFieldConflict[]; filtered: UpdateSettingsInput } {
  const conflicts: SettingsFieldConflict[] = [];
  const expected = patch.expectedBase;
  if (!expected || typeof expected !== 'object') {
    return { conflicts, filtered: omitConflictPaths(patch, new Set()) };
  }
  const patchBody = { ...patch };
  delete patchBody.expectedBase;
  findExpectedBaseConflicts(
    patchBody as Record<string, unknown>,
    expected as Record<string, unknown>,
    current as unknown as Record<string, unknown>,
    '',
    conflicts
  );
  const conflictPaths = new Set(conflicts.map((item) => item.path));
  return { conflicts, filtered: omitConflictPaths(patch, conflictPaths) };
}

const persistErrors = new Map<string, string>();

export function saveSettings(
  userDataDir: string,
  patch: UpdateSettingsInput,
  options: SettingsPathOptions = {}
): StudyDeskSettings {
  return saveSettingsWithResult(userDataDir, patch, options).settings;
}

export function saveSettingsWithResult(
  userDataDir: string,
  patch: UpdateSettingsInput,
  options: SettingsPathOptions = {}
): PersistSettingsResult {
  const target = resolveSettingsPath(userDataDir, options);
  const inspection = inspectSettingsTarget(target);
  const base = loadSettingsFromTarget(target, userDataDir);
  if (inspection.parseWarning) {
    return {
      ok: false,
      settings: base,
      persisted: false,
      warning: inspection.parseWarning,
      backupPath: inspection.backupPath,
      error: `${inspection.parseWarning}；已保留原文件备份与原设置，未自动重写`
    };
  }
  const { conflicts, filtered } = resolveSettingsExpectedBaseConflicts(base, patch);
  if (conflicts.length > 0) {
    return {
      ok: false,
      settings: base,
      persisted: false,
      error: `设置已被另一窗口修改，请刷新后重试：${conflicts.map((item) => item.path).join('、')}`,
      conflicts
    };
  }
  const refusal = findEndpointOriginRefusal(base, filtered);
  if (refusal) {
    // N01: never silently bind a previously saved key to a different origin.
    return { ok: false, settings: base, persisted: false, error: refusal, refused: true };
  }
  const next = applySettingsPatch(base, filtered);
  try {
    writeSettingsFile(target, next);
    persistErrors.delete(target);
    return { ok: true, settings: next, persisted: true };
  } catch (error) {
    const message = settingsErrorText(error);
    persistErrors.set(target, message);
    return {
      ok: false,
      settings: base,
      persisted: false,
      error: `写入配置失败：${message}（已保留原设置）`
    };
  }
}

function publicEndpoint(config: OpenAiEndpointConfig): {
  enabled: boolean;
  baseUrl: string;
  hasApiKey: boolean;
  apiKeyPreview: string;
  model: string;
  language?: string;
} {
  const language = config.language?.trim();
  return {
    enabled: config.enabled,
    baseUrl: config.baseUrl,
    hasApiKey: Boolean(config.apiKey.trim()),
    apiKeyPreview: maskApiKey(config.apiKey),
    model: config.model,
    ...(language ? { language } : {})
  };
}

export function toPublicSettings(
  settings: StudyDeskSettings,
  vaultPath: string,
  options: PublicSettingsOptions = {}
): PublicStudyDeskSettings {
  const configPath =
    options.configPath ??
    (options.userDataDir ? resolveSettingsPath(options.userDataDir) : undefined);
  const courseSessionDir =
    options.courseSessionDir ??
    (options.userDataDir ? courseSessionDirFor(options.userDataDir) : undefined);
  return {
    asr: {
      mode: settings.asr.mode,
      provider: settings.asr.provider,
      customTerms: [...settings.asr.customTerms],
      openai: publicEndpoint(settings.asr.openai)
    },
    distill: { ...settings.distill },
    llm: publicEndpoint(settings.llm),
    embedding: {
      ...publicEndpoint(settings.embedding),
      dimensions: settings.embedding.dimensions
    },
    appearance: { ...settings.appearance },
    plugins: { hiddenModules: [...settings.plugins.hiddenModules] },
    shortcuts: { ...settings.shortcuts },
    vaultPath,
    vaultDir: settings.vaultDir,
    frameFeedbackEnabled: settings.frameFeedbackEnabled,
    frameFeedbackMaxMb: settings.frameFeedbackMaxMb,
    effectiveVaultDir: vaultPath,
    pendingVaultDir:
      settings.vaultDir && path.resolve(settings.vaultDir) !== path.resolve(vaultPath)
        ? settings.vaultDir
        : null,
    configPath,
    courseSessionDir
  };
}

export function toSettingsSummary(
  settings: StudyDeskSettings,
  kbChunkCount: number
): SettingsSummary {
  return {
    asrMode: settings.asr.mode,
    asrProvider: settings.asr.provider,
    ...(settings.distill.contentProfile ? { contentProfile: settings.distill.contentProfile } : {}),
    contentUseAdvanced: settings.distill.contentUseAdvanced === true,
    defaultDetectionMode: settings.distill.defaultDetectionMode,
    defaultSensitivity: settings.distill.defaultSensitivity,
    defaultIntervalSeconds: settings.distill.defaultIntervalSeconds,
    captureAudio: settings.distill.captureAudio,
    autoStartOnPlay: Boolean(settings.distill.autoStartOnPlay),
    autoFinalizeOnLessonSwitch: settings.distill.autoFinalizeOnLessonSwitch,
    localVideoHostingMode: settings.distill.localVideoHostingMode,
    brandLogo: settings.appearance.brandLogo,
    defaultSplitOrientation: settings.appearance.defaultSplitOrientation,
    hiddenModules: [...settings.plugins.hiddenModules],
    shortcuts: { ...settings.shortcuts },
    hasOpenAiAsr: Boolean(settings.asr.openai.apiKey.trim()),
    hasLlmConfigured: Boolean(settings.llm.apiKey.trim()),
    hasEmbeddingConfigured: Boolean(settings.embedding.apiKey.trim()),
    kbChunkCount: Math.max(0, Math.round(kbChunkCount))
  };
}

export function endpointConfigFor(
  settings: StudyDeskSettings,
  kind: EndpointTestKind
): OpenAiEndpointConfig {
  if (kind === 'asr') return settings.asr.openai;
  if (kind === 'llm') return settings.llm;
  return settings.embedding;
}

function normalizeEndpointBase(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return null;
  }
}

/**
 * N01/P13: canonical origin (`protocol//host`, default ports normalized) used
 * to bind API keys to the service they were entered for. Invalid / non-http(s)
 * URLs return null so they can never compare equal to a stored origin.
 */
export function normalizeEndpointOrigin(rawUrl: string): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.host) return null;
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

export const ENDPOINT_CROSS_ORIGIN_TEST_ERROR =
  '接口地址来源已变更，为防止旧 API Key 泄露给新服务，请重新输入新地址的 API Key 后再测试。';

export const ENDPOINT_CROSS_ORIGIN_SAVE_ERROR =
  '接口地址来源已变更，为防止旧 API Key 泄露给新服务，请重新输入新地址的 API Key、显式清空旧 Key，或确认 allowSavedKeyAcrossOrigin 后再保存。';

function endpointUpdateExplicitlyReplacesKey(patch: OpenAiEndpointUpdate): boolean {
  if (typeof patch.apiKey !== 'string') return false;
  return patch.apiKey === '' || patch.apiKey.trim().length > 0;
}

/**
 * N01: refuses a settings patch that moves an endpoint to a different origin
 * while relying on the previously saved (non-empty) API key.
 */
function endpointOriginRefusal(
  saved: OpenAiEndpointConfig,
  patch: OpenAiEndpointUpdate | undefined
): string | null {
  if (!patch) return null;
  if (patch.allowSavedKeyAcrossOrigin === true) return null;
  if (endpointUpdateExplicitlyReplacesKey(patch)) return null;
  if (!saved.apiKey.trim()) return null;
  if (typeof patch.baseUrl !== 'string') return null;
  const nextBaseUrl = patch.baseUrl.trim();
  if (nextBaseUrl === saved.baseUrl.trim()) return null;
  const savedOrigin = normalizeEndpointOrigin(saved.baseUrl);
  const nextOrigin = normalizeEndpointOrigin(nextBaseUrl);
  if (savedOrigin !== null && nextOrigin !== null && savedOrigin === nextOrigin) return null;
  return ENDPOINT_CROSS_ORIGIN_SAVE_ERROR;
}

function findEndpointOriginRefusal(
  base: StudyDeskSettings,
  patch: UpdateSettingsInput
): string | null {
  return (
    endpointOriginRefusal(base.asr.openai, patch.asr?.openai) ??
    endpointOriginRefusal(base.llm, patch.llm) ??
    endpointOriginRefusal(base.embedding, patch.embedding)
  );
}

export interface PersistSettingsResult {
  ok: boolean;
  settings: StudyDeskSettings;
  persisted: boolean;
  warning?: string;
  error?: string;
  backupPath?: string | null;
  /** N01: true when the patch was refused by a credential-origin guard (nothing written). */
  refused?: boolean;
  conflicts?: SettingsFieldConflict[];
}

export interface SettingsDiagnostics {
  parseWarning?: string | null;
  backupPath?: string | null;
  persistError?: string | null;
}

export function getSettingsDiagnostics(
  userDataDir: string,
  options: SettingsPathOptions = {}
): SettingsDiagnostics {
  const target = resolveSettingsPath(userDataDir, options);
  const inspection = inspectSettingsTarget(target);
  return {
    parseWarning: inspection.parseWarning,
    backupPath: inspection.backupPath,
    persistError: persistErrors.get(target) ?? null
  };
}

function redactSecret(text: string, secret: string): string {
  const trimmed = secret.trim();
  if (!trimmed) return text;
  return text.split(trimmed).join('[redacted]');
}

function parseModelIds(body: unknown): string[] | null {
  if (!isRecord(body) || !Array.isArray(body.data)) return null;
  const ids: string[] = [];
  for (const entry of body.data) {
    if (isRecord(entry) && typeof entry.id === 'string' && entry.id.trim()) {
      ids.push(entry.id.trim());
    }
  }
  return ids;
}

/**
 * Probes `<baseUrl>/models` using the stored (or unsaved draft) endpoint.
 * Never throws and never includes the raw key in the returned detail/error.
 */
export async function testOpenAiEndpoint(
  settings: StudyDeskSettings,
  kind: EndpointTestKind,
  draft?: EndpointTestDraft
): Promise<TestEndpointResult> {
  const saved = endpointConfigFor(settings, kind);
  const savedDimensions = kind === 'embedding' ? settings.embedding.dimensions : undefined;
  const draftDimensions =
    kind === 'embedding' &&
    draft &&
    typeof draft.dimensions === 'number' &&
    Number.isFinite(draft.dimensions) &&
    draft.dimensions > 0
      ? Math.round(draft.dimensions)
      : undefined;
  const savedKey = saved.apiKey.trim();
  const draftKey = draft && typeof draft.apiKey === 'string' ? draft.apiKey.trim() : '';
  const targetBaseRaw =
    draft && draft.baseUrl !== undefined ? draft.baseUrl.trim() : saved.baseUrl.trim();
  // N01/P13: only reuse the stored key when the target is the same canonical
  // origin, the caller supplied a new key, or explicitly opted in.
  let effectiveApiKey = savedKey;
  if (draft) {
    if (draftKey) {
      effectiveApiKey = draftKey;
    } else if (savedKey) {
      const savedOrigin = normalizeEndpointOrigin(saved.baseUrl);
      const targetOrigin = normalizeEndpointOrigin(targetBaseRaw);
      const sameOrigin =
        savedOrigin !== null && targetOrigin !== null && savedOrigin === targetOrigin;
      if (!sameOrigin && draft.allowSavedKeyAcrossOrigin !== true) {
        return {
          ok: false,
          kind,
          testedBaseUrl: redactSecret(
            normalizeEndpointBase(targetBaseRaw) ?? targetBaseRaw,
            savedKey
          ),
          testedModel: redactSecret(saved.model.trim(), savedKey),
          usedUnsavedDraft: true,
          error: ENDPOINT_CROSS_ORIGIN_TEST_ERROR
        };
      }
    }
  }
  const config: OpenAiEndpointConfig = draft
    ? {
        enabled: saved.enabled,
        baseUrl: targetBaseRaw,
        apiKey: effectiveApiKey,
        model: draft.model !== undefined && draft.model.trim() ? draft.model : saved.model
      }
    : saved;
  const usedUnsavedDraft = Boolean(
    draft &&
    ((draft.baseUrl !== undefined && draft.baseUrl.trim() !== saved.baseUrl.trim()) ||
      (draft.apiKey !== undefined &&
        draft.apiKey.trim() !== '' &&
        draft.apiKey.trim() !== saved.apiKey.trim()) ||
      (draft.model !== undefined &&
        draft.model.trim() !== '' &&
        draft.model.trim() !== saved.model.trim()) ||
      (draftDimensions !== undefined && draftDimensions !== savedDimensions))
  );
  const base = normalizeEndpointBase(config.baseUrl);
  const testedModel = redactSecret(config.model.trim(), config.apiKey);
  const testedBaseUrl = redactSecret(base ?? config.baseUrl.trim(), config.apiKey);
  const baseFields = {
    kind,
    testedBaseUrl,
    testedModel,
    usedUnsavedDraft
  };
  if (!base) {
    return { ok: false, ...baseFields, error: 'Base URL 必须是 http/https 地址' };
  }
  const apiKey = config.apiKey.trim();
  // Astra R1 P1-5: share the exact ASR-only local/private keyless policy with
  // runtime transcription; LLM / Embedding and public ASR still require a key.
  const allowKeylessAsr = kind === 'asr' && isLoopbackOrPrivateBaseUrl(base);
  if (!apiKey && !allowKeylessAsr) {
    return { ok: false, ...baseFields, error: 'API Key 不能为空' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10_000);
  const started = Date.now();
  try {
    // Astra R1 P0-4 / P1-5: omit Authorization when keyless, and reject 3xx
    // redirects so credentials/probes never leak across origins.
    const response = await fetch(`${base}/models`, {
      method: 'GET',
      ...(apiKey ? { headers: { Authorization: `Bearer ${apiKey}` } } : {}),
      redirect: 'manual',
      signal: controller.signal
    });
    const latencyMs = Math.round(Date.now() - started);
    if (response.status >= 300 && response.status < 400) {
      return {
        ok: false,
        ...baseFields,
        latencyMs,
        error: `端点返回重定向（HTTP ${response.status}），为防密钥或请求外泄已拒绝自动跳转`
      };
    }
    const contentType = response.headers.get('content-type') ?? '';
    const bodyText = await response.text();
    if (!response.ok) {
      const snippet = bodyText.replace(/\s+/g, ' ').trim().slice(0, 200);
      return {
        ok: false,
        ...baseFields,
        latencyMs,
        error: redactSecret(
          `HTTP ${response.status}${response.statusText ? ` ${response.statusText}` : ''}${
            snippet ? `：${snippet}` : ''
          }`,
          apiKey
        )
      };
    }
    if (!/json/i.test(contentType)) {
      return {
        ok: false,
        ...baseFields,
        latencyMs,
        error: redactSecret(
          `端点返回的不是 JSON（Content-Type: ${contentType || '(缺失)'}）；可能被登录页或代理拦截`,
          apiKey
        )
      };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(bodyText);
    } catch {
      return {
        ok: false,
        ...baseFields,
        latencyMs,
        error: '端点返回了 2xx，但响应体不是合法 JSON'
      };
    }
    const modelIds = parseModelIds(parsed);
    if (modelIds === null) {
      return {
        ok: false,
        ...baseFields,
        latencyMs,
        error: '响应 JSON 缺少 data 模型列表（不是 OpenAI 兼容的 /models 响应）'
      };
    }
    const modelFound =
      modelIds.length === 0 ||
      modelIds.some((id) => id.toLowerCase() === testedModel.toLowerCase());
    const dimensionsSuffix =
      kind === 'embedding' && typeof savedDimensions === 'number'
        ? ` · 维度 ${draftDimensions ?? savedDimensions}`
        : '';
    let detail = `HTTP ${response.status} · ${modelIds.length} 个模型${dimensionsSuffix}`;
    if (modelIds.length === 0) {
      detail += ' · 模型列表为空，无法确认所选模型';
    } else if (!modelFound) {
      detail += ` · 未在列表中看到所选模型 "${testedModel}"（请确认端点是否支持）`;
    }
    return { ok: true, ...baseFields, latencyMs, detail };
  } catch (error) {
    const latencyMs = Math.round(Date.now() - started);
    const aborted =
      error instanceof Error &&
      (error.name === 'AbortError' || /aborted|abort/i.test(error.message));
    return {
      ok: false,
      ...baseFields,
      latencyMs,
      error: redactSecret(
        aborted ? '请求超时（10s）' : error instanceof Error ? error.message : String(error),
        apiKey
      )
    };
  } finally {
    clearTimeout(timer);
  }
}
