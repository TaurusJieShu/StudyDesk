import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface PackagedAssetRoots {
  appDir: string;
  extraDir: string;
}

export interface EnrichGuiPathOptions {
  homeDir?: string;
  delimiter?: string;
  platform?: NodeJS.Platform;
  resourcesDir?: string;
  exists?: (candidate: string) => boolean;
}

const STANDARD_MACOS_TOOL_DIRS = ['/opt/homebrew/bin', '/opt/homebrew/sbin', '/usr/local/bin'];
const TEX_BIN_DIR = '/Library/TeX/texbin';

export type MediaBinaryName = 'ffmpeg' | 'ffprobe' | 'whisper-cli';

const MEDIA_ENV_KEYS: Record<MediaBinaryName, string> = {
  ffmpeg: 'STUDYDESK_FFMPEG_PATH',
  ffprobe: 'STUDYDESK_FFPROBE_PATH',
  'whisper-cli': 'STUDYDESK_WHISPER_CLI'
};

const DEFAULT_PATHEXT = '.COM;.EXE;.BAT;.CMD';
/** Extensions execFile can launch directly on Windows (batch needs a shell). */
const DIRECT_EXECUTABLE_EXTENSION = '.exe';

/** macOS 26 ships Darwin 25; SpeechAnalyzer/SpeechTranscriber need macOS 26+. */
export const MACOS_SPEECH_MIN_DARWIN_MAJOR = 25;

export function supportsMacOSNativeSpeech(
  platform: NodeJS.Platform = process.platform,
  release: string = os.release()
): boolean {
  if (platform !== 'darwin') return false;
  const major = Number.parseInt(String(release ?? '').split('.')[0] ?? '', 10);
  return Number.isFinite(major) && major >= MACOS_SPEECH_MIN_DARWIN_MAJOR;
}

export function mediaBinaryMissingHint(
  name: MediaBinaryName,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    if (name === 'whisper-cli') {
      return '未找到 whisper-cli.exe（Windows 可运行 winget install whisper-cpp 或 scoop install whisper-cpp，或下载 whisper.cpp 发布包后设置 STUDYDESK_WHISPER_CLI）';
    }
    const envKey = MEDIA_ENV_KEYS[name];
    return `未找到 ${name}.exe（Windows 可运行 winget install Gyan.FFmpeg 或 scoop install ffmpeg，或手动下载后设置 ${envKey} 指向 ${name}.exe）`;
  }
  if (platform === 'darwin') {
    if (name === 'whisper-cli') {
      return '未找到 whisper-cli（brew install whisper-cpp，或设置 STUDYDESK_WHISPER_CLI 指向可执行文件）';
    }
    const envKey = MEDIA_ENV_KEYS[name];
    return `未找到 ${name}（brew install ffmpeg，或设置 ${envKey} 指向可执行文件）`;
  }
  if (name === 'whisper-cli') {
    return '未找到 whisper-cli（请安装 whisper.cpp 发行包，或设置 STUDYDESK_WHISPER_CLI 指向可执行文件）';
  }
  const envKey = MEDIA_ENV_KEYS[name];
  return `未找到 ${name}（请用发行版包管理器安装 ffmpeg，或设置 ${envKey} 指向可执行文件）`;
}

/**
 * Direct-executable candidates for Windows. `execFile` cannot reliably launch
 * `.cmd`/`.bat`, so only real executable formats from PATHEXT are appended and
 * `.exe` is always tried first; unknown PATHEXT-driven shell formats are left
 * out instead of being forced into the list.
 */
export function windowsExecutableCandidates(name: string, pathext?: string): string[] {
  const trimmed = name.trim();
  if (!trimmed) return [];
  const exts = (pathext || DEFAULT_PATHEXT)
    .split(';')
    .map((ext) => ext.trim().toLowerCase())
    .filter((ext) => ext.startsWith('.') && ext.length > 1)
    .filter((ext) => ext !== '.cmd' && ext !== '.bat');
  if (!exts.includes(DIRECT_EXECUTABLE_EXTENSION)) exts.unshift(DIRECT_EXECUTABLE_EXTENSION);
  exts.sort((a, b) =>
    a === DIRECT_EXECUTABLE_EXTENSION ? -1 : b === DIRECT_EXECUTABLE_EXTENSION ? 1 : 0
  );
  const lower = trimmed.toLowerCase();
  if (exts.some((ext) => lower.endsWith(ext))) return [trimmed];
  if (/\.(?:cmd|bat)$/i.test(trimmed)) return [];
  const candidates = [`${trimmed}${DIRECT_EXECUTABLE_EXTENSION}`];
  for (const ext of exts) {
    const candidate = `${trimmed}${ext}`;
    if (!candidates.some((entry) => entry.toLowerCase() === candidate.toLowerCase())) {
      candidates.push(candidate);
    }
  }
  if (!candidates.some((entry) => entry.toLowerCase() === trimmed.toLowerCase())) {
    candidates.push(trimmed);
  }
  return candidates;
}

function defaultResourcesDir(env: NodeJS.ProcessEnv, platform: NodeJS.Platform): string | null {
  const explicit = env.STUDYDESK_RESOURCES_DIR?.trim();
  if (explicit) return explicit;
  const pathMod = platform === 'win32' ? path.win32 : path;
  const candidates: string[] = [];
  const processResources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (processResources) candidates.push(processResources);
  candidates.push(pathMod.join(process.cwd(), 'resources'));
  if (typeof __dirname === 'string') {
    candidates.push(pathMod.resolve(__dirname, '..', '..', 'resources'));
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(pathMod.join(candidate, 'bin'))) return candidate;
    } catch {
      // keep looking
    }
  }
  return candidates[0] ?? null;
}

export interface DefaultAppDataDirOptions {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  homeDir?: string;
}

/** Cross-platform StudyDesk app-data directory (Windows uses %LOCALAPPDATA%). */
export function defaultAppDataDir(options: DefaultAppDataDirOptions = {}): string {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const explicit = env.STUDYDESK_USER_DATA?.trim();
  const pathMod = platform === 'win32' ? path.win32 : path;
  if (explicit) return pathMod.resolve(explicit);
  const homeDir = options.homeDir ?? env.HOME?.trim() ?? env.USERPROFILE?.trim() ?? os.homedir();
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA?.trim() || pathMod.join(homeDir, 'AppData', 'Local');
    return pathMod.join(localAppData, 'StudyDesk');
  }
  if (platform === 'darwin') {
    return pathMod.join(homeDir, 'Library', 'Application Support', 'StudyDesk');
  }
  return pathMod.join(env.XDG_CONFIG_HOME?.trim() || pathMod.join(homeDir, '.config'), 'StudyDesk');
}

export interface ResolveMediaBinaryOptions {
  /** Explicit configured binary (file path or directory containing it). */
  configuredPath?: string | null;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  delimiter?: string;
  homeDir?: string;
  resourcesDir?: string;
  appDataDir?: string;
  extraCandidates?: string[];
  exists?: (candidate: string) => boolean;
}

function expandBinaryCandidates(raw: string, names: string[], platform: NodeJS.Platform): string[] {
  const pathMod = platform === 'win32' ? path.win32 : path;
  const candidates = [raw];
  for (const name of names) candidates.push(pathMod.join(raw, name));
  return candidates;
}

/**
 * Unified cross-platform media binary lookup:
 * configured path -> env override -> app resources/bin -> app-data tools/ -> PATH.
 */
export function resolveMediaBinary(
  name: MediaBinaryName,
  options: ResolveMediaBinaryOptions = {}
): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const delimiter = options.delimiter ?? (platform === 'win32' ? ';' : ':');
  const homeDir = options.homeDir ?? env.HOME?.trim() ?? env.USERPROFILE?.trim() ?? os.homedir();
  const exists = options.exists ?? ((candidate: string) => isExecutableFile(candidate));
  const pathMod = platform === 'win32' ? path.win32 : path;
  const names = platform === 'win32' ? windowsExecutableCandidates(name, env.PATHEXT) : [name];
  const candidates: string[] = [];

  const pushPath = (raw: string | null | undefined): void => {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (!value) return;
    for (const candidate of expandBinaryCandidates(value, names, platform)) {
      candidates.push(candidate);
    }
  };

  pushPath(options.configuredPath);
  pushPath(env[MEDIA_ENV_KEYS[name]]);

  const resourcesDir = options.resourcesDir?.trim() || defaultResourcesDir(env, platform);
  if (resourcesDir) {
    for (const binaryName of names) {
      candidates.push(pathMod.join(resourcesDir, 'bin', binaryName));
    }
  }

  const appDataDir = options.appDataDir?.trim() || defaultAppDataDir({ env, platform, homeDir });
  if (appDataDir) {
    for (const binaryName of names) {
      candidates.push(pathMod.join(appDataDir, 'tools', binaryName));
    }
  }

  if (platform === 'win32') {
    const userProfile = env.USERPROFILE?.trim() || homeDir;
    const localAppData = env.LOCALAPPDATA?.trim() || pathMod.join(userProfile, 'AppData', 'Local');
    for (const dir of [
      pathMod.join(userProfile, 'scoop', 'shims'),
      pathMod.join(localAppData, 'StudyDesk', 'tools')
    ]) {
      for (const binaryName of names) candidates.push(pathMod.join(dir, binaryName));
    }
  }

  for (const raw of options.extraCandidates ?? []) pushPath(raw);

  for (const entry of (env.PATH ?? '').split(delimiter)) {
    const dir = entry.trim();
    if (!dir) continue;
    for (const binaryName of names) {
      candidates.push(pathMod.join(dir, binaryName));
    }
  }

  const seen = new Set<string>();
  for (const candidate of candidates) {
    if (!candidate || seen.has(candidate)) continue;
    seen.add(candidate);
    if (exists(candidate))
      return platform === 'win32' ? path.win32.normalize(candidate) : candidate;
  }
  return null;
}

export function normalizePathForCompare(
  input: string,
  platform: NodeJS.Platform = process.platform
): string {
  if (platform === 'win32') {
    let value = input;
    if (/^(\\\\|\/\/)\?(\\|\/)unc(\\|\/)/i.test(value)) {
      value = `\\\\${value.slice(8)}`;
    } else if (/^(\\\\|\/\/)\?(\\|\/)/i.test(value)) {
      value = value.slice(4);
    }
    return path.win32.normalize(value.replace(/\//g, '\\')).toLowerCase();
  }
  return path.resolve(input);
}

export interface PathContainmentOptions {
  platform?: NodeJS.Platform;
  allowEqual?: boolean;
}

/** Strict containment (or equality when requested) with win32 case/drive normalization. */
export function isPathInside(
  parent: string,
  child: string,
  options: PathContainmentOptions = {}
): boolean {
  const platform = options.platform ?? process.platform;
  const pathMod = platform === 'win32' ? path.win32 : path;
  const parentNorm = normalizePathForCompare(parent, platform);
  const childNorm = normalizePathForCompare(child, platform);
  const relative = pathMod.relative(parentNorm, childNorm);
  if (relative === '') return options.allowEqual === true;
  if (pathMod.isAbsolute(relative)) return false;
  return (
    relative !== '..' && !relative.startsWith(`..${pathMod.sep}`) && !relative.startsWith('../')
  );
}

function parseNodeVersion(name: string): number[] {
  return name
    .replace(/^v/i, '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
}

function compareNodeVersionsDesc(a: string, b: string): number {
  const left = parseNodeVersion(a);
  const right = parseNodeVersion(b);
  const length = Math.max(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const delta = (right[index] ?? 0) - (left[index] ?? 0);
    if (delta !== 0) return delta;
  }
  return b.localeCompare(a);
}

function latestNvmNodeBin(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  exists: (candidate: string) => boolean
): string | null {
  const nvmDir = env.NVM_DIR?.trim()
    ? path.resolve(env.NVM_DIR.trim())
    : path.join(homeDir, '.nvm');
  const versionsDir = path.join(nvmDir, 'versions', 'node');
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(versionsDir, { withFileTypes: true });
  } catch {
    return null;
  }
  const candidates = entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort(compareNodeVersionsDesc)
    .map((name) => path.join(versionsDir, name, 'bin'))
    .filter((binDir) => exists(binDir));
  return candidates[0] ?? null;
}

/**
 * Finder / Dock launches on macOS inherit only `/usr/bin:/bin:/usr/sbin:/sbin`.
 * Prepend the standard Homebrew, user, nvm and TeX tool directories so local
 * binaries (ffmpeg, whisper-cli, node, pdftoppm, ...) remain discoverable.
 * Windows never receives POSIX Homebrew/TeX paths: only existing app-local
 * `resources\bin`, `%LOCALAPPDATA%\StudyDesk\tools` and `scoop\shims` dirs.
 * Idempotent: duplicates and empty PATH segments are removed.
 */
export function enrichGuiPath(
  env: NodeJS.ProcessEnv = process.env,
  options: EnrichGuiPathOptions = {}
): string {
  const platform = options.platform ?? process.platform;
  const delimiter = options.delimiter ?? (platform === 'win32' ? ';' : ':');
  const homeDir = options.homeDir ?? env.HOME?.trim() ?? env.USERPROFILE?.trim() ?? os.homedir();
  const exists = options.exists ?? ((candidate: string) => fs.existsSync(candidate));
  const existing = (env.PATH ?? '')
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter(Boolean);
  let candidates: string[] = [];
  if (platform === 'darwin') {
    const nvmBin = latestNvmNodeBin(env, homeDir, exists);
    candidates = [
      ...STANDARD_MACOS_TOOL_DIRS,
      path.join(homeDir, '.local', 'bin'),
      ...(nvmBin ? [nvmBin] : []),
      TEX_BIN_DIR
    ];
  } else if (platform === 'win32') {
    const win = path.win32;
    const userProfile = env.USERPROFILE?.trim() || homeDir;
    const localAppData = env.LOCALAPPDATA?.trim() || win.join(userProfile, 'AppData', 'Local');
    const bundledBinDir = options.resourcesDir?.trim()
      ? win.join(options.resourcesDir.trim(), 'bin')
      : '';
    candidates = [
      bundledBinDir,
      win.join(localAppData, 'StudyDesk', 'tools'),
      win.join(userProfile, 'scoop', 'shims')
    ].filter((dir) => Boolean(dir) && exists(dir));
  }
  const seen = new Set<string>();
  const merged: string[] = [];
  for (const entry of [...candidates, ...existing]) {
    if (!entry) continue;
    const key = platform === 'win32' ? entry.toLowerCase() : entry;
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  env.PATH = merged.join(delimiter);
  return env.PATH;
}

function hasAppPayload(dir: string): boolean {
  return (
    fs.existsSync(path.join(dir, 'package.json')) ||
    fs.existsSync(path.join(dir, 'dist', 'main', 'main.js'))
  );
}

function isInside(parent: string, child: string): boolean {
  const relative = path.relative(parent, child);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

/**
 * Resolves the bundled payload root in both `electron .` (repo root) and a
 * packaged `StudyDesk.app/Contents/Resources/app/` bundle.
 *
 * - `appDir`: directory containing package.json, dist/, resources/, extension/,
 *   scripts/ and docs/.
 * - `extraDir`: packaged `Contents/Resources` (for bundle-level assets such as
 *   StudyDesk.icns), or `appDir` in development.
 */
export function resolvePackagedAssetRoot(
  appRoot: string,
  resourcesPath?: string
): PackagedAssetRoots {
  const resolvedRoot = path.resolve(appRoot || '.');
  const resolvedResources = resourcesPath ? path.resolve(resourcesPath) : '';
  if (resolvedResources && isInside(resolvedResources, resolvedRoot)) {
    return { appDir: resolvedRoot, extraDir: resolvedResources };
  }
  const parent = path.dirname(resolvedRoot);
  if (path.basename(resolvedRoot) === 'app' && path.basename(parent) === 'Resources') {
    return { appDir: resolvedRoot, extraDir: parent };
  }
  if (!hasAppPayload(resolvedRoot)) {
    const nested = path.join(resolvedRoot, 'app');
    if (hasAppPayload(nested)) {
      return { appDir: nested, extraDir: resolvedRoot };
    }
    const macNested = path.join(resolvedRoot, 'Contents', 'Resources', 'app');
    if (hasAppPayload(macNested)) {
      return { appDir: macNested, extraDir: path.dirname(macNested) };
    }
    if (resolvedResources) {
      const resourcesApp = path.join(resolvedResources, 'app');
      if (hasAppPayload(resourcesApp)) {
        return { appDir: resourcesApp, extraDir: resolvedResources };
      }
    }
  }
  return { appDir: resolvedRoot, extraDir: resolvedRoot };
}

export interface NodeBinaryLookupOptions {
  env?: NodeJS.ProcessEnv;
  homeDir?: string;
  platform?: NodeJS.Platform;
  delimiter?: string;
  exists?: (candidate: string) => boolean;
}

function isExecutableFile(candidate: string): boolean {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolves the real `node` executable the app itself uses (M05).
 *
 * GUI clients launched from Finder do not inherit the user's shell PATH, so
 * handing them bare `"node"` can fail even though in-app self-checks pass.
 * Lookup order: explicit env overrides, npm's node exec path, the newest nvm
 * Node, PATH, then the standard macOS tool directories.
 */
export function resolveNodeBinary(options: NodeBinaryLookupOptions = {}): string | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const delimiter = options.delimiter ?? (platform === 'win32' ? ';' : ':');
  const pathMod = platform === 'win32' ? path.win32 : path;
  const homeDir = options.homeDir ?? env.HOME?.trim() ?? env.USERPROFILE?.trim() ?? os.homedir();
  const exists = options.exists ?? isExecutableFile;
  const binaryName = platform === 'win32' ? 'node.exe' : 'node';
  const candidates: string[] = [];
  const explicit = env.STUDYDESK_NODE_PATH?.trim();
  if (explicit) candidates.push(explicit);
  const npmNode = env.npm_node_execpath?.trim();
  if (npmNode) candidates.push(npmNode);
  const nvmBin = latestNvmNodeBin(env, homeDir, (candidate) =>
    exists(pathMod.join(candidate, binaryName))
  );
  if (nvmBin) candidates.push(pathMod.join(nvmBin, binaryName));
  for (const entry of (env.PATH ?? '').split(delimiter)) {
    const dir = entry.trim();
    if (dir) candidates.push(pathMod.join(dir, binaryName));
  }
  if (platform === 'darwin') {
    for (const dir of [...STANDARD_MACOS_TOOL_DIRS, '/usr/bin']) {
      candidates.push(pathMod.join(dir, binaryName));
    }
  }
  if (platform === 'win32') {
    const win = path.win32;
    const userProfile = env.USERPROFILE?.trim() || homeDir;
    const localAppData = env.LOCALAPPDATA?.trim() || win.join(userProfile, 'AppData', 'Local');
    const windowsDirs = [
      env.NVM_SYMLINK?.trim() || '',
      env.ProgramFiles?.trim() || 'C:\\Program Files\\nodejs',
      env['ProgramFiles(x86)']?.trim() || 'C:\\Program Files (x86)\\nodejs',
      win.join(localAppData, 'Programs', 'nodejs'),
      win.join(userProfile, 'scoop', 'shims')
    ].filter(Boolean);
    for (const dir of windowsDirs) {
      candidates.push(win.join(dir, binaryName));
    }
  }
  for (const candidate of candidates) {
    if (exists(candidate)) return pathMod.resolve(candidate);
  }
  return null;
}

export interface ResolveMcpRuntimeOptions extends NodeBinaryLookupOptions {
  /** `app.isPackaged` from Electron main. */
  isPackaged?: boolean;
  /** Usually `process.execPath`. */
  execPath?: string;
  /** Usually `app.getAppPath()` / packed app payload root. */
  appPath?: string;
}

export interface McpRuntime {
  command: string;
  env: Record<string, string>;
  mode: 'bundled-electron' | 'node';
}

const PACKAGED_APP_ROOT_PATTERNS = [
  /\.app[/\\]contents[/\\]resources(?:[/\\]|$)/i,
  /(?:^|[/\\])resources[/\\]app(?:\.asar)?(?:[/\\]|$)/i
];

/** Recognizes macOS `.app/Contents/Resources` and Windows/Linux `resources/app` payloads. */
export function isPackagedAppPath(candidate: string | null | undefined): boolean {
  if (!candidate) return false;
  return PACKAGED_APP_ROOT_PATTERNS.some((pattern) => pattern.test(candidate));
}

/**
 * Picks the MCP runtime that can launch `scripts/mcp.mjs` without a host Node:
 * packaged builds reuse the Electron binary via `ELECTRON_RUN_AS_NODE=1`;
 * dev/unpacked builds fall back to a real Node executable; otherwise `null`
 * (never fabricate a bare `"node"` command).
 */
export function resolveMcpRuntime(options: ResolveMcpRuntimeOptions = {}): McpRuntime | null {
  const execPath = (options.execPath ?? process.execPath ?? '').trim();
  const packaged =
    options.isPackaged === true ||
    isPackagedAppPath(options.appPath) ||
    isPackagedAppPath(execPath);
  if (packaged && execPath) {
    return {
      command: execPath,
      env: { ELECTRON_RUN_AS_NODE: '1' },
      mode: 'bundled-electron'
    };
  }
  const nodePath = resolveNodeBinary(options);
  if (!nodePath) return null;
  return { command: nodePath, env: {}, mode: 'node' };
}

export interface DemoReadyOptions {
  appRoot: string;
  env?: NodeJS.ProcessEnv;
  exists?: (candidate: string) => boolean;
}

/** Where `scripts/mcp.mjs --demo` looks for the isolated demo store. */
export function resolveDemoDir(appRoot: string, env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.STUDYDESK_DEMO_DIR?.trim();
  if (explicit) return path.resolve(explicit);
  if (isPackagedAppPath(appRoot)) {
    const home = os.homedir();
    const userData =
      env.STUDYDESK_USER_DATA ||
      (process.platform === 'darwin'
        ? path.join(home, 'Library', 'Application Support', 'StudyDesk')
        : process.platform === 'win32'
          ? path.join(env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'StudyDesk')
          : path.join(env.XDG_CONFIG_HOME || path.join(home, '.config'), 'StudyDesk'));
    return path.join(path.resolve(userData), 'demo', 'studydesk');
  }
  return path.join(path.resolve(appRoot), '.demo', 'studydesk');
}

/** A store database or a loadable built-in seed is required by the launcher. */
export function isDemoReady(options: DemoReadyOptions): boolean {
  const exists = options.exists ?? ((candidate: string) => fs.existsSync(candidate));
  const demoDir = resolveDemoDir(options.appRoot, options.env ?? process.env);
  if (exists(path.join(demoDir, 'store', 'studydesk.db'))) return true;
  const modulePath = path.join(options.appRoot, 'dist', 'entities', 'vpm', 'demoPack.js');
  if (!exists(modulePath)) return false;
  try {
    // The packaged CommonJS module must be loaded dynamically from the selected app root.
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    return typeof require(modulePath).seedDemoPack === 'function';
  } catch {
    return false;
  }
}

export interface McpServerSnippetOptions {
  command: string;
  scriptPath: string;
  extraArgs?: string[];
  /** User data dir passed to external clients so they read the same config (M05). */
  userDataDir?: string;
  /** Controlled non-secret env passthrough (only ELECTRON_RUN_AS_NODE is honored). */
  env?: Record<string, string>;
}

export interface McpServerDescriptor {
  command: string;
  args: string[];
  env?: Record<string, string>;
}

/**
 * M05: single descriptor shared by in-app self-checks and the copyable MCP
 * client config. Only `STUDYDESK_USER_DATA` and `ELECTRON_RUN_AS_NODE=1` are
 * exported — never the receiver token or any other secret from the parent
 * environment.
 */
export function buildMcpServerDescriptor(options: McpServerSnippetOptions): McpServerDescriptor {
  const descriptor: McpServerDescriptor = {
    command: options.command,
    args: [options.scriptPath, ...(options.extraArgs ?? [])]
  };
  const env: Record<string, string> = {};
  const userDataDir = typeof options.userDataDir === 'string' ? options.userDataDir.trim() : '';
  if (userDataDir) env.STUDYDESK_USER_DATA = userDataDir;
  if (options.env?.ELECTRON_RUN_AS_NODE === '1') env.ELECTRON_RUN_AS_NODE = '1';
  if (Object.keys(env).length > 0) descriptor.env = env;
  return descriptor;
}

/** Builds a copy-pasteable MCP client config with the resolved node binary. */
export function buildMcpServerSnippet(options: McpServerSnippetOptions): string {
  return `${JSON.stringify(
    { mcpServers: { studiedesk: buildMcpServerDescriptor(options) } },
    null,
    2
  )}\n`;
}

export function buildDemoHint(demoReady: boolean): string {
  if (demoReady) {
    return '演示素材已随应用就绪：复制上方演示配置即可直连（2 帧 / 6 秒音频 / 时长 10 秒，覆盖不完整，不污染真实数据）。';
  }
  return '当前构建缺少演示素材：开发环境运行 npm run build:main 构建内置演示样本（2 帧 / 6 秒音频 / 时长 10 秒，覆盖不完整，不污染真实数据），或改用正常配置连接应用。';
}
