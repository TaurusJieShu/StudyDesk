import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { hasNoteContent } from '../notes/notesVault';
import { splitDocument } from '../notes/frontmatterCodec';
import { normalizeFrontmatterKey, resolveAlignedDistillPairs } from '../notes/notesVault';
import { hasControlCharacters } from '../notes/obsidianUri';
import { computeVideoFileSha256, isAllowedVideoExtension } from '../notes/vaultVideoStorage';
import { canonicalizeLessonUrl, normalizeCourseUrl } from '../../shared/url';
import {
  isPrivateOrLocalHost,
  safeUrlDisplayLabel
} from '../../shared/urlPrivacy';
import { platformVideoIdFromUrl } from '../../shared/mediaIdentity';

export const SHORT_LINK_HOSTS: ReadonlySet<string> = new Set([
  'b23.tv',
  'bili2233.cn',
  't.cn',
  'bit.ly',
  'tinyurl.com',
  'dwz.cn',
  'url.cn',
  'goo.gl',
  'rebrand.ly',
  'cutt.ly',
  'shorturl.at',
  'is.gd',
  'v.gd',
  'ow.ly',
  'buff.ly',
  't.co',
  'rb.gy',
  'bl.ink',
  'n9.cl',
  'clck.ru',
  'u.nu',
  's.id',
  'lnkd.in',
  'adf.ly',
  'bc.vc',
  'soo.gd',
  'suo.im',
  'mrw.so',
  'mtw.so',
  'xiaomark.com',
  'ur.cn',
  'tny.im',
  '6url.com',
  'v.douyin.com',
  'xhslink.com'
]);

export const LOCAL_HASH_CONCURRENCY = 2;
export const MAX_LOCAL_HASH_CONCURRENCY = 4;

const MAX_NOTE_FILE_BYTES = 16 * 1024 * 1024;
const MAX_NOTE_SCAN_ENTRIES = 50_000;
const MAX_NOTE_SCAN_DEPTH = 16;
const NO_FOLLOW = fs.constants.O_NOFOLLOW ?? 0;
const NONBLOCK = fs.constants.O_NONBLOCK ?? 0;

export type WebSourceInvalidReason =
  | 'empty'
  | 'invalid_url'
  | 'unsupported_scheme'
  | 'credentials_rejected'
  | 'pseudo_url'
  | 'short_link'
  | 'conflicting_part'
  | 'conflicting_bvid'
  | 'invalid_part';

export type WebSourceParseSuccess = {
  ok: true;
  status: 'valid';
  sourceKey: string;
  /** Absolute opening URL; keeps the user's original host/query when valid. */
  sourceUrl: string;
  /** Stable comparison URL with tracking stripped and remaining params sorted. */
  canonicalUrl: string;
  platform: 'bilibili' | 'youtube' | 'generic';
  bvid: string | null;
  page: number | null;
  label: string;
};

export type WebSourceParseFailure = {
  ok: false;
  status: 'invalid';
  reason: WebSourceInvalidReason;
  message: string;
};

export type WebSourceParseResult = WebSourceParseSuccess | WebSourceParseFailure;

export interface LocalFileIdentityProof {
  localPath: string;
  dev: string;
  ino: string;
  size: number;
  mtimeNs: string;
  ctimeNs: string;
}

export type LocalVideoIdentityFailureCode =
  | 'invalid_input'
  | 'invalid_path'
  | 'symlink_rejected'
  | 'not_regular_file'
  | 'unsupported_format'
  | 'empty_file'
  | 'source_unavailable'
  | 'source_changed'
  | 'hash_failed';

export type LocalVideoIdentitySuccess = {
  ok: true;
  status: 'valid';
  sourceKey: string;
  sha256: string;
  bytes: number;
  localPath: string;
  vaultRelPath: string | null;
  proof: LocalFileIdentityProof;
};

export type LocalVideoIdentityFailure = {
  ok: false;
  status: 'invalid';
  code: LocalVideoIdentityFailureCode;
  error: string;
};

export type LocalVideoIdentityResult = LocalVideoIdentitySuccess | LocalVideoIdentityFailure;

export interface VaultDistillNoteBinding {
  /** POSIX path relative to the Vault root, e.g. `notes/数学/高数/极限.md`. */
  relPath: string;
  taskId: string | null;
  packId: string | null;
  taskIds?: string[];
  packIds?: string[];
  sourceUrls?: string[];
  bytes: number;
  mtimeMs: number;
}

export interface VaultDistillNoteIndex {
  notes: VaultDistillNoteBinding[];
  byTaskId: Map<string, VaultDistillNoteBinding[]>;
  byPackId: Map<string, VaultDistillNoteBinding[]>;
  errors: string[];
}

export type VaultNoteMatchResult =
  | { status: 'none'; note: null; conflict: false; reason: null; notes: [] }
  | { status: 'verified'; note: VaultDistillNoteBinding; conflict: false; reason: null; notes: [] }
  | {
      status: 'conflict';
      note: null;
      conflict: true;
      reason: 'multiple_notes' | 'pack_mismatch';
      notes: VaultDistillNoteBinding[];
    };

export type BatchTextClassification =
  | { kind: 'empty' }
  | { kind: 'todo'; text: string }
  | { kind: 'web_video'; source: WebSourceParseSuccess }
  | { kind: 'invalid'; reason: string; message: string; label: string };

function invalidWeb(reason: WebSourceInvalidReason, message: string): WebSourceParseFailure {
  return { ok: false, status: 'invalid', reason, message };
}

function isShortLinkHost(host: string): boolean {
  for (const shortHost of SHORT_LINK_HOSTS) {
    if (host === shortHost || host.endsWith(`.${shortHost}`)) return true;
  }
  return false;
}

function isDouyinHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/\.+$/, '');
  return normalized === 'douyin.com' || normalized.endsWith('.douyin.com');
}

/**
 * A single Douyin video must be addressed by `/video/<id>` (or an equivalent
 * `modal_id`/`aweme_id` query). Pure feed roots such as `/` or `/jingxuan`
 * identify a stream page, not one video, so they must never become a
 * permanent dedupe credential.
 */
function douyinSingleVideoIdentity(url: URL): boolean {
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  if (/^\/(?:video|note|slides)\/[A-Za-z0-9_-]+(?:\/|$)/i.test(pathname)) return true;
  for (const [key, value] of url.searchParams.entries()) {
    const lower = key.toLowerCase();
    if ((lower === 'modal_id' || lower === 'aweme_id' || lower === 'vid') && value.trim()) {
      return true;
    }
  }
  return false;
}

/** True for Douyin feed/container URLs that do not identify one specific video. */
export function isDouyinFeedContainerUrl(raw: unknown): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const normalized = normalizeCourseUrl(raw.trim());
  if (!normalized) return false;
  try {
    const url = new URL(normalized);
    const host = url.hostname.toLowerCase().replace(/\.+$/, '');
    if (!isDouyinHost(host) || isShortLinkHost(host)) return false;
    return !douyinSingleVideoIdentity(url);
  } catch {
    return false;
  }
}

const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function isPlausibleHttpHost(hostname: string): boolean {
  if (!hostname) return false;
  if (hostname.startsWith('[') && hostname.endsWith(']')) return hostname.length > 2;
  if (hostname.includes(':')) return /^[0-9a-f:]+$/i.test(hostname);
  if (IPV4_RE.test(hostname)) return true;
  const normalized = hostname.endsWith('.') ? hostname.slice(0, -1) : hostname;
  if (!normalized || normalized.length > 253 || normalized.includes('..')) return false;
  const labels = normalized.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((label) => DNS_LABEL_RE.test(label))) return false;
  const tld = labels[labels.length - 1] ?? '';
  return !/^\d+$/.test(tld) && (tld.length >= 2 || tld.startsWith('xn--'));
}

function rawAuthorityOf(raw: string): string | null {
  const withoutScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const end = withoutScheme.search(/[/?#\\]/);
  return end >= 0 ? withoutScheme.slice(0, end) : withoutScheme;
}

function isKnownContainerUrl(url: URL, host: string): boolean {
  const pathname = url.pathname.replace(/\/+$/, '') || '/';
  const isBilibili = host === 'bilibili.com' || host.endsWith('.bilibili.com');
  const isYoutube =
    host === 'youtube.com' ||
    host.endsWith('.youtube.com') ||
    host === 'youtu.be' ||
    host.endsWith('.youtu.be');
  if (isYoutube) {
    if (pathname === '/playlist' && !url.searchParams.get('v')) return true;
    if (pathname === '/watch' && !url.searchParams.get('v')) return true;
    if (
      /^\/(?:channel\/[^/]+|@[^/]+|c\/[^/]+|user\/[^/]+|feed\/[^/]+|results|#)/i.test(pathname)
    ) {
      return true;
    }
    if (pathname === '/' && !url.searchParams.get('v')) return true;
  }
  if (isBilibili) {
    if (host === 'space.bilibili.com') return true;
    if (pathname === '/video') return true;
    if (
      /^\/(?:space\/|v\/|favlist|medialist|list|channel\/|account\/|bangumi\/)/i.test(pathname)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Validates and normalizes a pasted video/web URL without any network access.
 * Short links are rejected so the main process can never follow arbitrary
 * redirects; the user is asked to paste the complete destination link.
 */
export function parseWebSource(raw: unknown): WebSourceParseResult {
  if (typeof raw !== 'string') return invalidWeb('empty', '链接不能为空');
  const trimmed = raw.trim();
  if (!trimmed) return invalidWeb('empty', '链接不能为空');
  if (hasControlCharacters(trimmed)) {
    return invalidWeb('invalid_url', '链接包含非法控制字符');
  }
  if (/\s/.test(trimmed) || trimmed.includes('\\')) {
    return invalidWeb('invalid_url', '链接格式无效，请粘贴完整的 http(s) 链接');
  }

  const beforePath = trimmed.split(/[/?#]/, 1)[0] ?? '';
  if (!/^https?:\/\//i.test(trimmed) && beforePath.includes('@')) {
    return invalidWeb('credentials_rejected', '链接不能包含账号或密码信息');
  }

  const schemeMatch = /^([a-z][a-z0-9+.-]*):/i.exec(trimmed);
  const looksLikeHostPort =
    schemeMatch !== null && /^[a-z0-9.-]+:\d{1,5}(?:[/?#]|$)/i.test(trimmed);
  if (schemeMatch && !looksLikeHostPort) {
    if (!/^https?:\/\//i.test(trimmed)) {
      const scheme = (schemeMatch[1] ?? '').toLowerCase();
      if (scheme === 'http' || scheme === 'https') {
        return invalidWeb('pseudo_url', '链接格式不完整，请粘贴完整的 http(s) 链接');
      }
      return invalidWeb('unsupported_scheme', `不支持 ${scheme}: 链接，仅允许 http/https`);
    }
  } else if (trimmed.startsWith('//') || trimmed.includes('://')) {
    return invalidWeb('pseudo_url', '链接格式无效，请粘贴完整的 http(s) 链接');
  }

  const normalized = normalizeCourseUrl(trimmed);
  if (!normalized) {
    return invalidWeb('invalid_url', '链接格式无效，请粘贴完整的 http(s) 链接');
  }

  let url: URL;
  try {
    url = new URL(normalized);
  } catch {
    return invalidWeb('invalid_url', '链接格式无效，请粘贴完整的 http(s) 链接');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return invalidWeb('unsupported_scheme', '仅允许 http/https 链接');
  }
  const authority = rawAuthorityOf(normalized) ?? '';
  if (url.username || url.password || authority.includes('@')) {
    return invalidWeb('credentials_rejected', '链接不能包含账号或密码信息');
  }

  const host = url.hostname.toLowerCase().replace(/\.+$/, '');
  if (!isPlausibleHttpHost(host)) {
    return invalidWeb('pseudo_url', '链接缺少有效域名，请粘贴完整的视频链接');
  }
  if (isPrivateOrLocalHost(host)) {
    return invalidWeb('pseudo_url', '仅支持公开单视频链接，不能使用本机、局域网或私有地址');
  }
  if (isKnownContainerUrl(url, host)) {
    return invalidWeb('invalid_url', '该链接是播放列表、频道或列表页，请粘贴具体单视频链接');
  }
  if (isShortLinkHost(host)) {
    return invalidWeb('short_link', '检测到短链接，无法在本地确认完整视频地址；请粘贴完整视频链接');
  }
  if (isDouyinHost(host) && !douyinSingleVideoIdentity(url)) {
    return invalidWeb(
      'invalid_url',
      '抖音信息流页面无法锁定单条视频；请打开具体视频后复制链接（含 /video/ 或 modal_id=）'
    );
  }

  const isBilibili = host === 'bilibili.com' || host.endsWith('.bilibili.com');
  const isYoutube =
    host === 'youtube.com' ||
    host.endsWith('.youtube.com') ||
    host === 'youtu.be' ||
    host.endsWith('.youtu.be');
  const platform: WebSourceParseSuccess['platform'] = isBilibili
    ? 'bilibili'
    : isYoutube
      ? 'youtube'
      : 'generic';

  if (isBilibili) {
    const cleanPath = url.pathname.length > 1 ? url.pathname.replace(/\/+$/, '') : url.pathname;
    const bvMatch = /^\/video\/(BV[0-9A-Za-z]{10})(?:\/|$)/.exec(cleanPath);
    if (bvMatch?.[1]) {
      const bvid = bvMatch[1];
      let page: number | null = null;
      for (const [key, rawValue] of url.searchParams.entries()) {
        const lower = key.toLowerCase();
        if (lower === 'p') {
          if (rawValue !== rawValue.trim() || !/^[1-9]\d*$/.test(rawValue)) {
            return invalidWeb('invalid_part', 'B 站分 P 参数无效');
          }
          const parsed = Number(rawValue);
          if (!Number.isSafeInteger(parsed) || parsed <= 0) {
            return invalidWeb('invalid_part', 'B 站分 P 参数无效');
          }
          if (page === null) page = parsed;
          else if (page !== parsed) {
            return invalidWeb('conflicting_part', '链接包含冲突的 B 站分 P 参数');
          }
        } else if (lower === 'bvid') {
          if (rawValue !== bvid) {
            return invalidWeb('conflicting_bvid', '链接中的 BV 号与视频路径冲突');
          }
        }
      }
      if (page === null) page = 1;
      const canonicalUrl = `https://www.bilibili.com/video/${bvid}${page > 1 ? `?p=${page}` : ''}`;
      return {
        ok: true,
        status: 'valid',
        sourceKey: `web:bvid:${bvid}:p=${page}`,
        sourceUrl: normalized,
        canonicalUrl,
        platform,
        bvid,
        page,
        label: page > 1 ? `${bvid} · P${page}` : bvid
      };
    }
  }

  const canonicalUrl = canonicalizeLessonUrl(normalized);
  if (!canonicalUrl) {
    return invalidWeb('invalid_url', '链接格式无效');
  }
  const mediaIdentity = platform === 'youtube' ? platformVideoIdFromUrl(url.toString()) : null;
  const youtubeLabel =
    mediaIdentity?.videoId && /^[A-Za-z0-9_-]{6,20}$/.test(mediaIdentity.videoId)
      ? `YouTube ${mediaIdentity.videoId}`
      : null;
  return {
    ok: true,
    status: 'valid',
    sourceKey: `web:url:${canonicalUrl}`,
    sourceUrl: normalized,
    canonicalUrl,
    platform,
    bvid: null,
    page: null,
    label: youtubeLabel ?? safeUrlDisplayLabel(canonicalUrl)
  };
}

/**
 * Heuristic for pasted batch lines: URL-looking but malformed text is marked
 * invalid instead of silently becoming a Todo.
 */
export function looksLikeWebUrlInput(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  if (trimmed.includes('://') || trimmed.startsWith('//')) return true;
  if (/^https?\/\//i.test(trimmed)) return true;
  if (/^[a-z][a-z0-9+.-]*:(?:\/|[^\s])/i.test(trimmed)) return true;
  if (/^www\./i.test(trimmed) || /\bwww\./i.test(trimmed)) return true;
  if (/^[a-z0-9-]+\.{2,}[a-z0-9]/i.test(trimmed)) return true;
  return /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+[a-z]{2,}(?::\d{1,5})?(?:[/?#]|$)/i.test(trimmed);
}

export function classifyBatchTextLine(raw: string): BatchTextClassification {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: 'empty' };
  if (!looksLikeWebUrlInput(trimmed)) return { kind: 'todo', text: trimmed };
  const parsed = parseWebSource(trimmed);
  if (parsed.ok) return { kind: 'web_video', source: parsed };
  let label = '链接';
  try {
    const withoutScheme = trimmed.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const authority = withoutScheme.split(/[/?#]/, 1)[0] ?? '';
    label = authority.replace(/^[^@]*@/, '').slice(0, 80) || '链接';
  } catch {
    label = '链接';
  }
  return { kind: 'invalid', reason: parsed.reason, message: parsed.message, label };
}

export function localVideoSourceKey(sha256: string): string {
  return `local:sha256:${sha256.toLowerCase()}`;
}

export function normalizeLocalPath(filePath: string): string {
  const normalized = path.normalize(filePath);
  return process.platform === 'win32' ? normalized.replace(/^\\\\\?\\/, '') : normalized;
}

export function isSafeVaultVideoRelPath(relPath: string): boolean {
  if (typeof relPath !== 'string' || !relPath) return false;
  if (
    relPath.includes('\0') ||
    hasControlCharacters(relPath) ||
    relPath.includes('\\') ||
    relPath.startsWith('/')
  ) {
    return false;
  }
  const parts = relPath.split('/');
  if (parts.length < 3 || parts[0] !== 'media' || parts[1] !== 'videos') return false;
  if (parts.some((part) => !part || part === '.' || part === '..')) return false;
  return isAllowedVideoExtension(parts[parts.length - 1] ?? '');
}

export function isSafeVaultNoteRelPath(relPath: string): boolean {
  if (typeof relPath !== 'string' || !relPath) return false;
  if (
    relPath.includes('\0') ||
    hasControlCharacters(relPath) ||
    relPath.includes('\\') ||
    relPath.startsWith('/')
  ) {
    return false;
  }
  const parts = relPath.split('/');
  if (parts.length < 2 || parts[0] !== 'notes' || !relPath.toLowerCase().endsWith('.md')) {
    return false;
  }
  return !parts.some((part) => !part || part === '.' || part === '..');
}

function isStrictlyInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative !== '' &&
    !path.isAbsolute(relative) &&
    relative !== '..' &&
    !relative.startsWith(`..${path.sep}`)
  );
}

function sameFileIdentity(left: fs.BigIntStats, right: fs.BigIntStats): boolean {
  return (
    left.isFile() &&
    !left.isSymbolicLink() &&
    right.isFile() &&
    !right.isSymbolicLink() &&
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function validateLocalPathInput(
  rawPath: unknown
): { ok: true; resolved: string } | LocalVideoIdentityFailure {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    return {
      ok: false,
      status: 'invalid',
      code: 'invalid_input',
      error: '视频文件路径不能为空'
    };
  }
  const rooted = rawPath.trim();
  if (rooted.includes('\0') || hasControlCharacters(rooted)) {
    return {
      ok: false,
      status: 'invalid',
      code: 'invalid_path',
      error: '视频文件路径包含非法控制字符'
    };
  }
  if (!path.isAbsolute(rooted)) {
    return {
      ok: false,
      status: 'invalid',
      code: 'invalid_path',
      error: '视频文件路径必须是绝对路径'
    };
  }
  if (rooted.split(/[\\/]+/).some((part) => part === '..')) {
    return {
      ok: false,
      status: 'invalid',
      code: 'invalid_path',
      error: '视频文件路径不能包含目录穿越'
    };
  }
  return { ok: true, resolved: path.resolve(rooted) };
}

export type AuthorizeLocalVideoPathResult =
  { ok: true; path: string } | { ok: false; code: LocalVideoIdentityFailureCode; error: string };

/**
 * Cheap synchronous check used when issuing a picker token: regular non-empty
 * video file, allowed extension, no symlink. No file contents are hashed here.
 */
export function authorizeLocalVideoPath(rawPath: unknown): AuthorizeLocalVideoPathResult {
  const checked = validateLocalPathInput(rawPath);
  if (!checked.ok) return { ok: false, code: checked.code, error: checked.error };
  let stat: fs.BigIntStats;
  try {
    stat = fs.lstatSync(checked.resolved, { bigint: true });
  } catch {
    return { ok: false, code: 'source_unavailable', error: '视频文件不存在或无法访问' };
  }
  if (stat.isSymbolicLink()) {
    return { ok: false, code: 'symlink_rejected', error: '不支持符号链接视频文件，请选择真实文件' };
  }
  if (!stat.isFile()) {
    return { ok: false, code: 'not_regular_file', error: '视频必须是普通文件' };
  }
  if (stat.size <= 0n) {
    return { ok: false, code: 'empty_file', error: '视频文件为空（0 字节）' };
  }
  if (stat.size > BigInt(Number.MAX_SAFE_INTEGER)) {
    return { ok: false, code: 'invalid_path', error: '视频文件过大，超出安全校验范围' };
  }
  if (!isAllowedVideoExtension(checked.resolved)) {
    return {
      ok: false,
      code: 'unsupported_format',
      error: '不支持的视频格式；支持 mp4 / mkv / mov / webm / m4v / avi / flv / ts'
    };
  }
  let realPath: string;
  try {
    realPath = normalizeLocalPath(fs.realpathSync(checked.resolved));
  } catch {
    return { ok: false, code: 'source_unavailable', error: '视频文件不存在或无法访问' };
  }
  let realStat: fs.BigIntStats;
  try {
    realStat = fs.lstatSync(realPath, { bigint: true });
  } catch {
    return { ok: false, code: 'source_unavailable', error: '视频文件不存在或无法访问' };
  }
  if (realStat.isSymbolicLink() || !realStat.isFile()) {
    return { ok: false, code: 'not_regular_file', error: '视频必须是普通文件' };
  }
  if (realStat.dev !== stat.dev || realStat.ino !== stat.ino || realStat.size !== stat.size) {
    return { ok: false, code: 'source_changed', error: '视频文件在校验期间发生变化，请重试' };
  }
  return { ok: true, path: realPath };
}

/**
 * Derives the POSIX `media/videos/...` path only when the resolved file really
 * lives under a validated, non-symlinked `<vault>/media/videos` directory.
 */
export function deriveVaultVideoRelPath(
  vaultRoot: string | null | undefined,
  realFilePath: string
): string | null {
  if (typeof vaultRoot !== 'string' || !vaultRoot.trim()) return null;
  if (!path.isAbsolute(vaultRoot) || hasControlCharacters(vaultRoot)) return null;
  let rootReal: string;
  try {
    rootReal = normalizeLocalPath(fs.realpathSync(vaultRoot));
    const rootStat = fs.lstatSync(rootReal, { bigint: true });
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return null;
  } catch {
    return null;
  }
  let current = rootReal;
  for (const segment of ['media', 'videos']) {
    current = path.join(current, segment);
    try {
      const before = fs.lstatSync(current, { bigint: true });
      if (before.isSymbolicLink() || !before.isDirectory()) return null;
      const real = normalizeLocalPath(fs.realpathSync(current));
      if (!isStrictlyInside(rootReal, real)) return null;
      const after = fs.lstatSync(current, { bigint: true });
      if (
        after.isSymbolicLink() ||
        !after.isDirectory() ||
        after.dev !== before.dev ||
        after.ino !== before.ino
      ) {
        return null;
      }
      current = real;
    } catch {
      return null;
    }
  }
  const normalizedFile = normalizeLocalPath(realFilePath);
  const relative = path.relative(current, normalizedFile);
  if (
    !relative ||
    path.isAbsolute(relative) ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`)
  ) {
    return null;
  }
  const parts = relative.split(path.sep);
  if (parts.some((part) => !part || part === '.' || part === '..')) return null;
  const posixRel = parts.join('/');
  if (!isAllowedVideoExtension(posixRel)) return null;
  return `media/videos/${posixRel}`;
}

/**
 * Resolves full local-video identity OUTSIDE any SQLite transaction. Hashing is
 * streamed through `computeVideoFileSha256` (same helper used for Vault video
 * hosting) and the file identity is checked before AND after the stream.
 */
export async function resolveLocalVideoIdentity(
  rawPath: string,
  options: { vaultRoot?: string | null } = {}
): Promise<LocalVideoIdentityResult> {
  const authorized = authorizeLocalVideoPath(rawPath);
  if (!authorized.ok) {
    return { ok: false, status: 'invalid', code: authorized.code, error: authorized.error };
  }
  const localPath = authorized.path;
  let before: fs.BigIntStats;
  try {
    before = fs.lstatSync(localPath, { bigint: true });
  } catch {
    return {
      ok: false,
      status: 'invalid',
      code: 'source_unavailable',
      error: '视频文件不存在或无法访问'
    };
  }
  if (before.isSymbolicLink() || !before.isFile() || before.size <= 0n) {
    return {
      ok: false,
      status: 'invalid',
      code: before.size <= 0n ? 'empty_file' : 'not_regular_file',
      error: before.size <= 0n ? '视频文件为空（0 字节）' : '视频必须是普通文件'
    };
  }
  const hashed = await computeVideoFileSha256(localPath);
  if (!hashed.ok) {
    const changed = /变化|changed|变化期间/i.test(hashed.error);
    return {
      ok: false,
      status: 'invalid',
      code: changed ? 'source_changed' : 'hash_failed',
      error: changed ? '视频文件在校验期间发生变化，请重试' : '读取视频内容失败，请重试'
    };
  }
  let after: fs.BigIntStats;
  try {
    after = fs.lstatSync(localPath, { bigint: true });
  } catch {
    return {
      ok: false,
      status: 'invalid',
      code: 'source_changed',
      error: '视频文件在校验期间发生变化，请重试'
    };
  }
  if (!sameFileIdentity(before, after)) {
    return {
      ok: false,
      status: 'invalid',
      code: 'source_changed',
      error: '视频文件在校验期间发生变化，请重试'
    };
  }
  const bytes = Number(after.size);
  const sha256 = hashed.sha256.toLowerCase();
  if (
    hashed.bytes !== bytes ||
    bytes <= 0 ||
    !Number.isSafeInteger(bytes) ||
    !/^[0-9a-f]{64}$/.test(sha256)
  ) {
    return {
      ok: false,
      status: 'invalid',
      code: 'source_changed',
      error: '视频文件在校验期间发生变化，请重试'
    };
  }
  return {
    ok: true,
    status: 'valid',
    sourceKey: localVideoSourceKey(sha256),
    sha256,
    bytes,
    localPath,
    vaultRelPath: deriveVaultVideoRelPath(options.vaultRoot, localPath),
    proof: {
      localPath,
      dev: after.dev.toString(),
      ino: after.ino.toString(),
      size: bytes,
      mtimeNs: after.mtimeNs.toString(),
      ctimeNs: after.ctimeNs.toString()
    }
  };
}

/**
 * Synchronous pre-commit check (safe inside BEGIN IMMEDIATE): proves the file
 * at the recorded realpath is still the exact same inode/size/mtime/ctime that
 * was hashed. No hashing or await is performed here.
 */
export function revalidateLocalVideoIdentity(
  identity: LocalVideoIdentitySuccess,
  options: { vaultRoot?: string | null } = {}
): { ok: true } | { ok: false; error: string } {
  const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
  if (!identity?.ok || !identity.proof) return fail('视频身份记录无效');
  const localPath = identity.localPath;
  if (!path.isAbsolute(localPath) || hasControlCharacters(localPath)) {
    return fail('视频路径无效');
  }
  if (!isAllowedVideoExtension(localPath)) return fail('视频格式无效');
  let realPath: string;
  try {
    realPath = normalizeLocalPath(fs.realpathSync(localPath));
  } catch {
    return fail('视频文件已不可访问');
  }
  if (realPath !== normalizeLocalPath(localPath)) return fail('视频真实路径已变化');
  let lstat: fs.BigIntStats;
  try {
    lstat = fs.lstatSync(localPath, { bigint: true });
  } catch {
    return fail('视频文件已不可访问');
  }
  if (lstat.isSymbolicLink() || !lstat.isFile()) return fail('视频不再是普通文件');
  if (
    lstat.dev.toString() !== identity.proof.dev ||
    lstat.ino.toString() !== identity.proof.ino ||
    lstat.size !== BigInt(identity.bytes) ||
    lstat.mtimeNs.toString() !== identity.proof.mtimeNs ||
    lstat.ctimeNs.toString() !== identity.proof.ctimeNs
  ) {
    return fail('视频文件在录入前发生变化，请重试');
  }
  let fd: number | undefined;
  try {
    fd = fs.openSync(localPath, fs.constants.O_RDONLY | NO_FOLLOW | NONBLOCK);
    const fstat = fs.fstatSync(fd, { bigint: true });
    if (
      !fstat.isFile() ||
      fstat.dev !== lstat.dev ||
      fstat.ino !== lstat.ino ||
      fstat.size !== lstat.size ||
      fstat.mtimeNs !== lstat.mtimeNs ||
      fstat.ctimeNs !== lstat.ctimeNs
    ) {
      return fail('视频文件在录入前发生变化，请重试');
    }
  } catch {
    return fail('视频文件在当前环境中无法复核');
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // best effort
      }
    }
  }
  if (identity.vaultRelPath) {
    if (!options.vaultRoot) return fail('Vault 视频路径无法复核');
    const current = deriveVaultVideoRelPath(options.vaultRoot, localPath);
    if (current !== identity.vaultRelPath) return fail('Vault 视频位置已变化');
  }
  return { ok: true };
}

export async function resolveLocalVideoIdentities(
  rawPaths: readonly string[],
  options: { vaultRoot?: string | null; concurrency?: number } = {}
): Promise<LocalVideoIdentityResult[]> {
  const paths = rawPaths.map((entry) => (typeof entry === 'string' ? entry : ''));
  const results = new Array<LocalVideoIdentityResult>(paths.length);
  const requested = options.concurrency ?? LOCAL_HASH_CONCURRENCY;
  const concurrency = Math.max(
    1,
    Math.min(MAX_LOCAL_HASH_CONCURRENCY, Number.isFinite(requested) ? Math.floor(requested) : 1)
  );
  let cursor = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = cursor;
      cursor += 1;
      if (index >= paths.length) return;
      const pathEntry = paths[index] ?? '';
      try {
        results[index] = await resolveLocalVideoIdentity(pathEntry, options);
      } catch {
        results[index] = {
          ok: false,
          status: 'invalid',
          code: 'hash_failed',
          error: '读取视频内容失败，请重试'
        };
      }
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, paths.length) }, () => worker());
  await Promise.all(workers);
  return results;
}

function uniqueFrontmatterValues(
  properties: ReadonlyArray<{ key: string; displayValue: string; readonlyReason?: string }>
): Map<string, { value: string | null; conflict: boolean }> {
  const grouped = new Map<string, Array<{ value: string; duplicate: boolean }>>();
  for (const property of properties) {
    const key = normalizeFrontmatterKey(property.key);
    if (!key) continue;
    const list = grouped.get(key) ?? [];
    list.push({
      value: property.displayValue.trim(),
      duplicate: property.readonlyReason === 'Duplicate key'
    });
    grouped.set(key, list);
  }
  const out = new Map<string, { value: string | null; conflict: boolean }>();
  for (const [key, values] of grouped.entries()) {
    const first = values[0]?.value ?? '';
    const conflict = values.length > 1 || values.some((entry) => entry.duplicate || entry.value !== first);
    out.set(key, { value: first || null, conflict });
  }
  return out;
}

function frontmatterPositionalListValues(
  properties: ReadonlyArray<{ key: string; valueType: string; items?: string[] }>,
  key: string
): { present: boolean; valid: boolean; items: string[] } {
  const target = normalizeFrontmatterKey(key);
  const matches = properties.filter((property) => normalizeFrontmatterKey(property.key) === target);
  if (matches.length === 0) return { present: false, valid: true, items: [] };
  if (matches.length > 1) return { present: true, valid: false, items: [] };
  const property = matches[0]!;
  if (property.valueType !== 'list' || !Array.isArray(property.items)) {
    return { present: true, valid: false, items: [] };
  }
  return {
    present: true,
    valid: true,
    items: property.items.map((item) => item.trim())
  };
}

function frontmatterListValues(
  properties: ReadonlyArray<{ key: string; valueType: string; items?: string[] }>,
  key: string
): string[] {
  const parsed = frontmatterPositionalListValues(properties, key);
  if (!parsed.present || !parsed.valid) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const trimmed of parsed.items) {
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

/**
 * Scans the Vault ONCE and builds the `taskId/packId -> note` index used by
 * snapshot and dedupe. Only real, non-symlinked, non-empty UTF-8 Markdown files
 * under `notes/` with `studydesk: note` and a distill binding are indexed.
 */
export function scanVaultDistillNotes(vaultRoot: string | null | undefined): VaultDistillNoteIndex {
  const index: VaultDistillNoteIndex = {
    notes: [],
    byTaskId: new Map(),
    byPackId: new Map(),
    errors: []
  };
  if (typeof vaultRoot !== 'string' || !vaultRoot.trim()) return index;
  if (!path.isAbsolute(vaultRoot) || hasControlCharacters(vaultRoot)) {
    index.errors.push('Vault 根目录路径无效');
    return index;
  }

  let rootReal: string;
  try {
    rootReal = normalizeLocalPath(fs.realpathSync(vaultRoot));
    const stat = fs.lstatSync(rootReal, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      index.errors.push('Vault 根目录不是有效目录');
      return index;
    }
  } catch {
    index.errors.push('Vault 根目录不存在或无法访问');
    return index;
  }

  const notesDir = path.join(rootReal, 'notes');
  let notesDirReal: string;
  try {
    const stat = fs.lstatSync(notesDir, { bigint: true });
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      index.errors.push('Vault notes 目录不能是符号链接或非目录');
      return index;
    }
    notesDirReal = normalizeLocalPath(fs.realpathSync(notesDir));
    if (!isStrictlyInside(rootReal, notesDirReal)) {
      index.errors.push('Vault notes 目录逃逸到 Vault 外');
      return index;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return index;
    index.errors.push('Vault notes 目录无法访问');
    return index;
  }

  let scannedEntries = 0;
  const walk = (dir: string, depth: number): void => {
    if (depth > MAX_NOTE_SCAN_DEPTH || scannedEntries >= MAX_NOTE_SCAN_ENTRIES) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      scannedEntries += 1;
      if (scannedEntries > MAX_NOTE_SCAN_ENTRIES) return;
      if (entry.name.startsWith('.')) continue;
      const abs = path.join(dir, entry.name);
      let stat: fs.BigIntStats;
      try {
        stat = fs.lstatSync(abs, { bigint: true });
      } catch {
        continue;
      }
      if (stat.isSymbolicLink()) continue;
      if (stat.isDirectory()) {
        if (entry.name === 'assets') continue;
        let realDir: string;
        try {
          realDir = normalizeLocalPath(fs.realpathSync(abs));
        } catch {
          continue;
        }
        if (!isStrictlyInside(notesDirReal, realDir)) continue;
        const after = (() => {
          try {
            return fs.lstatSync(abs, { bigint: true });
          } catch {
            return null;
          }
        })();
        if (
          !after ||
          after.isSymbolicLink() ||
          !after.isDirectory() ||
          after.dev !== stat.dev ||
          after.ino !== stat.ino
        ) {
          continue;
        }
        walk(realDir, depth + 1);
        continue;
      }
      if (!stat.isFile() || !entry.name.toLowerCase().endsWith('.md')) continue;
      if (stat.size <= 0n || stat.size > BigInt(MAX_NOTE_FILE_BYTES)) continue;
      let realFile: string;
      try {
        realFile = normalizeLocalPath(fs.realpathSync(abs));
      } catch {
        continue;
      }
      if (!isStrictlyInside(notesDirReal, realFile)) continue;
      let finalStat: fs.BigIntStats;
      try {
        finalStat = fs.lstatSync(realFile, { bigint: true });
      } catch {
        continue;
      }
      if (
        finalStat.isSymbolicLink() ||
        !finalStat.isFile() ||
        finalStat.dev !== stat.dev ||
        finalStat.ino !== stat.ino ||
        finalStat.size !== stat.size
      ) {
        continue;
      }
      let buffer: Buffer;
      try {
        buffer = fs.readFileSync(realFile);
      } catch {
        continue;
      }
      let content: string;
      try {
        content = new TextDecoder('utf-8', { fatal: true }).decode(buffer);
      } catch {
        continue;
      }
      if (!hasNoteContent(content)) continue;
      const parts = splitDocument(buffer);
      if (!parts.hasFrontmatter) continue;
      const fields = uniqueFrontmatterValues(parts.properties);
      if (
        fields.get('studydesk')?.conflict ||
        fields.get('distill_task_id')?.conflict ||
        fields.get('distill_pack_id')?.conflict ||
        fields.get('distill_task_ids')?.conflict ||
        fields.get('distill_pack_ids')?.conflict ||
        fields.get('distill_source_urls')?.conflict
      ) {
        continue;
      }
      if ((fields.get('studydesk')?.value ?? '').toLowerCase() !== 'note') continue;
      const scalarTaskId = fields.get('distill_task_id')?.value ?? null;
      const scalarPackId = fields.get('distill_pack_id')?.value ?? null;
      const rawTaskList = frontmatterPositionalListValues(parts.properties, 'distill_task_ids');
      const rawPackList = frontmatterPositionalListValues(parts.properties, 'distill_pack_ids');
      const rawSourceUrls = frontmatterPositionalListValues(parts.properties, 'distill_source_urls');
      if (!rawTaskList.valid || !rawPackList.valid || !rawSourceUrls.valid) continue;
      const aligned = resolveAlignedDistillPairs({
        scalarTaskId,
        scalarPackId,
        hasTaskList: rawTaskList.present,
        hasPackList: rawPackList.present,
        listTaskIds: rawTaskList.items,
        listPackIds: rawPackList.items
      });
      if (!aligned.ok) continue;
      const { taskIds, packIds } = aligned;
      const sourceUrls = frontmatterListValues(parts.properties, 'distill_source_urls');
      if (taskIds.length === 0 && packIds.length === 0) continue;
      const relPath = path.relative(rootReal, realFile).split(path.sep).join('/');
      if (!isSafeVaultNoteRelPath(relPath)) continue;
      const binding: VaultDistillNoteBinding = {
        relPath,
        taskId: aligned.taskId,
        packId: aligned.packId,
        taskIds,
        packIds,
        sourceUrls,
        bytes: Number(finalStat.size),
        mtimeMs: Number(finalStat.mtimeMs)
      };
      index.notes.push(binding);
      for (const id of taskIds) {
        const list = index.byTaskId.get(id) ?? [];
        list.push(binding);
        index.byTaskId.set(id, list);
      }
      for (const id of new Set(packIds)) {
        if (!id) continue;
        const list = index.byPackId.get(id) ?? [];
        list.push(binding);
        index.byPackId.set(id, list);
      }
    }
  };
  walk(notesDirReal, 0);
  return index;
}

/**
 * Resolves the finished note for a task/pack binding. A task-id match with an
 * explicit conflicting pack is a conflict (never treated as verified). A pack
 * match is accepted when the task id is absent or belongs to the same pack.
 */
export function matchVaultDistillNote(
  index: VaultDistillNoteIndex,
  binding: { taskId?: string | null; packId?: string | null }
): VaultNoteMatchResult {
  const taskId =
    typeof binding.taskId === 'string' && binding.taskId.trim() ? binding.taskId.trim() : null;
  const packId =
    typeof binding.packId === 'string' && binding.packId.trim() ? binding.packId.trim() : null;
  if (!taskId && !packId) {
    return { status: 'none', note: null, conflict: false, reason: null, notes: [] };
  }
  const taskMatches = taskId ? (index.byTaskId.get(taskId) ?? []) : [];
  if (taskMatches.length > 0 && packId !== null) {
    const mismatched = taskMatches.filter((note) => {
      const noteTaskIds = note.taskIds ?? (note.taskId ? [note.taskId] : []);
      const notePackIds = note.packIds ?? (note.packId ? [note.packId] : []);
      const idx = noteTaskIds.indexOf(taskId!);
      if (idx < 0) return true;
      if (notePackIds.length === 0 && noteTaskIds.length === 1) return false;
      return (notePackIds[idx] ?? '') !== packId;
    });
    if (mismatched.length > 0) {
      return {
        status: 'conflict',
        note: null,
        conflict: true,
        reason: 'pack_mismatch',
        notes: taskMatches
      };
    }
  }
  const unique = new Map<string, VaultDistillNoteBinding>();
  for (const note of taskMatches) unique.set(note.relPath, note);
  if (packId) {
    for (const note of index.byPackId.get(packId) ?? []) unique.set(note.relPath, note);
  }
  if (unique.size === 1) {
    const note = Array.from(unique.values())[0]!;
    return { status: 'verified', note, conflict: false, reason: null, notes: [] };
  }
  if (unique.size > 1) {
    return {
      status: 'conflict',
      note: null,
      conflict: true,
      reason: 'multiple_notes',
      notes: Array.from(unique.values())
    };
  }
  return { status: 'none', note: null, conflict: false, reason: null, notes: [] };
}

export function hashOpaqueVaultVideoId(displayName: string): string {
  return `vaultvid_${crypto
    .createHash('sha256')
    .update(`studydesk-vault-video-v1:${displayName}`)
    .digest('hex')
    .slice(0, 32)}`;
}
