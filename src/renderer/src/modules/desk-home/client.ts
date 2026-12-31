import type { DistillTaskStatus } from '../../../../shared/tasks';
import {
  canonicalizeLessonUrl,
  formatLessonLabel,
  normalizeCourseUrl
} from '../../../../shared/url';
import {
  DESK_ERROR_CODES,
  DESK_IPC_CHANNELS,
  DESK_LIMITS,
  type DeskActionHookResult,
  type DeskArchiveProjectResult,
  type DeskBatchAddDetail,
  type DeskBatchAddInput,
  type DeskBatchAddResult,
  type DeskBatchEntryInput,
  type DeskBatchOutcome,
  type DeskErrorCode,
  type DeskErrorResult,
  type DeskHideItemResult,
  type DeskHomeClient,
  type DeskItemKind,
  type DeskItemStatus,
  type DeskPickLocalResult,
  type DeskProjectColor,
  type DeskSaveProjectInput,
  type DeskSaveProjectResult,
  type DeskStartDistillResult,
  type DeskUpdateItemInput,
  type DeskUpdateItemResult,
  type DeskWindowBridge,
  type DeskVaultVideoListResult,
  type DeskVaultVideoOption,
  type IntakeAnalysis,
  type IntakeLineAnalysis,
  type IntakeLineClassification,
  type StudyDeskItem,
  type StudyDeskSnapshot,
  type StudyDeskSnapshotCounts,
  type StudyProject,
  type StudyProjectProgress,
  type DeskProjectSummary
} from './types';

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

const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const DNS_LABEL_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const URL_SCHEME_RE = /^([a-z][a-z0-9+.-]*):/i;

const ACTIVE_TASK_STATUSES: ReadonlySet<DistillTaskStatus> = new Set([
  'queued',
  'preparing',
  'ready_for_agent'
]);
const RETRYABLE_TASK_STATUSES: ReadonlySet<DistillTaskStatus> = new Set(['failed', 'cancelled']);

const BATCH_INPUT_KEYS = new Set([
  'entries',
  'text',
  'lines',
  'projectId',
  'newProjectName',
  'dueDate',
  'vaultVideoId',
  'vaultVideoIds',
  'localPickToken',
  'localPickTokens'
]);
const BATCH_ENTRY_KEYS = new Set([
  'kind',
  'text',
  'url',
  'title',
  'dueDate',
  'vaultVideoId',
  'localPickToken'
]);
const UPDATE_ITEM_KEYS = new Set(['id', 'title', 'projectId', 'dueDate', 'sortOrder', 'todoDone']);
const SAVE_PROJECT_KEYS = new Set([
  'id',
  'name',
  'goal',
  'color',
  'startDate',
  'targetDate',
  'sortOrder'
]);
const ENTRY_KINDS = new Set(['auto', 'todo', 'web_video', 'local_video', 'vault_video']);

type UnknownRecord = Record<string, unknown>;

function isRecord(value: unknown): value is UnknownRecord {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isDeskErrorCode(value: unknown): value is DeskErrorCode {
  return (
    typeof value === 'string' &&
    (Object.values(DESK_ERROR_CODES) as readonly string[]).includes(value)
  );
}

function normalizeErrorText(error: unknown, fallback = '操作失败'): string {
  const raw =
    error instanceof Error ? error.message : typeof error === 'string' ? error : String(error);
  const trimmed = raw.trim();
  return (trimmed || fallback).slice(0, 240);
}

function hasControlCharacters(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code < 32 || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function charLength(value: string): number {
  return Array.from(value).length;
}

export function isValidIsoDate(value: string): boolean {
  const match = ISO_DATE_RE.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day
  );
}

function isShortLinkHost(host: string): boolean {
  for (const shortHost of SHORT_LINK_HOSTS) {
    if (host === shortHost || host.endsWith(`.${shortHost}`)) return true;
  }
  return false;
}

const DOUYIN_SHORT_CODE_PATH_RE = /^\/[A-Za-z0-9_-]{1,64}\/?$/;

/**
 * Pure check for `https://v.douyin.com/<shortCode>` links eligible for
 * main-process whitelist expansion upon submission (zero network in renderer).
 */
export function isResolvableDouyinShortUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || hasControlCharacters(trimmed)) return false;
  if (/\s/.test(trimmed) || trimmed.includes('\\')) return false;
  if (!/^https:\/\//i.test(trimmed)) return false;
  const authority = rawAuthorityOf(trimmed) ?? '';
  if (!authority || authority.includes('@')) return false;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  if (parsed.port !== '' && parsed.port !== '443') return false;
  if (parsed.hostname.toLowerCase() !== 'v.douyin.com') return false;
  if (/%(?:2f|5c|00)/i.test(parsed.pathname)) return false;
  return DOUYIN_SHORT_CODE_PATH_RE.test(parsed.pathname);
}

function isDouyinHost(host: string): boolean {
  const normalized = host.toLowerCase().replace(/\.+$/, '');
  return normalized === 'douyin.com' || normalized.endsWith('.douyin.com');
}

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

export interface ParsedWebVideoSource {
  ok: true;
  sourceKey: string;
  /** Normalized original destination; keeps tracking params for opening later. */
  sourceUrl: string;
  canonicalUrl: string;
  label: string;
  title: string;
  platform: 'bilibili' | 'youtube' | 'generic';
  bvid: string | null;
  page: number | null;
}

export interface ParsedWebVideoFailure {
  ok: false;
  reason: string;
  message: string;
}

export type ParsedWebVideoSourceResult = ParsedWebVideoSource | ParsedWebVideoFailure;

function invalidWeb(reason: string, message: string): ParsedWebVideoFailure {
  return { ok: false, reason, message };
}

/**
 * Renderer-side mirror of the main-process URL validation, used only for
 * immediate intake hints and the pure-Node in-memory client. The main process
 * remains the authority on every submitted batch.
 */
export function parseWebVideoSource(raw: unknown): ParsedWebVideoSourceResult {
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

  const schemeMatch = URL_SCHEME_RE.exec(trimmed);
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
  if (isShortLinkHost(host)) {
    if (isResolvableDouyinShortUrl(trimmed)) {
      return {
        ok: true,
        sourceKey: `web:url:${normalized}`,
        sourceUrl: normalized,
        canonicalUrl: normalized,
        label: '抖音分享短链（提交时自动展开）',
        title: '抖音分享短链（提交时自动展开）',
        platform: 'generic',
        bvid: null,
        page: null
      };
    }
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
  const platform: ParsedWebVideoSource['platform'] = isBilibili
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
      const label = page > 1 ? `${bvid} · P${page}` : bvid;
      return {
        ok: true,
        sourceKey: `web:bvid:${bvid}:p=${page}`,
        sourceUrl: normalized,
        canonicalUrl,
        label,
        title: label,
        platform,
        bvid,
        page
      };
    }
  }

  const canonicalUrl = canonicalizeLessonUrl(normalized);
  if (!canonicalUrl) return invalidWeb('invalid_url', '链接格式无效');
  const label = formatLessonLabel('', canonicalUrl);
  return {
    ok: true,
    sourceKey: `web:url:${canonicalUrl}`,
    sourceUrl: normalized,
    canonicalUrl,
    label,
    title: label,
    platform,
    bvid: null,
    page: null
  };
}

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

function fallbackLinkLabel(raw: string): string {
  try {
    const withoutScheme = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const authority = withoutScheme.split(/[/?#]/, 1)[0] ?? '';
    return authority.replace(/^[^@]*@/, '').slice(0, 80) || '链接';
  } catch {
    return '链接';
  }
}

export function classifyIntakeLine(raw: string): IntakeLineClassification {
  const trimmed = raw.trim();
  if (!trimmed) return { kind: 'empty' };
  if (!looksLikeWebUrlInput(trimmed)) {
    return { kind: 'todo', text: trimmed, title: trimmed.slice(0, DESK_LIMITS.MAX_TITLE_CHARS) };
  }
  const parsed = parseWebVideoSource(trimmed);
  if (parsed.ok) {
    return {
      kind: 'web_video',
      sourceKey: parsed.sourceKey,
      sourceUrl: parsed.sourceUrl,
      canonicalUrl: parsed.canonicalUrl,
      title: parsed.title,
      label: parsed.label
    };
  }
  return {
    kind: 'invalid',
    reason: parsed.reason,
    message: parsed.message,
    label: fallbackLinkLabel(trimmed)
  };
}

export function analyzeIntakeText(text: string): IntakeAnalysis {
  const lines: IntakeLineAnalysis[] = [];
  let videoCount = 0;
  let todoCount = 0;
  let invalidCount = 0;
  const physicalLines = text.split(/\r?\n/);
  for (let index = 0; index < physicalLines.length; index += 1) {
    const raw = physicalLines[index] ?? '';
    const classified = classifyIntakeLine(raw);
    if (classified.kind === 'empty') continue;
    lines.push({ ...classified, raw, lineNumber: index + 1 });
    if (classified.kind === 'web_video') videoCount += 1;
    else if (classified.kind === 'todo') todoCount += 1;
    else if (classified.kind === 'invalid') invalidCount += 1;
  }
  return { lines, videoCount, todoCount, invalidCount };
}

// ---------------------------------------------------------------------------
// Window bridge adapter
// ---------------------------------------------------------------------------

function emptyBatchResult(ok: boolean, code: DeskErrorCode, error: string): DeskBatchAddResult {
  return {
    ok,
    code,
    error,
    added: 0,
    skippedDistilled: 0,
    skippedDuplicate: 0,
    linkedExisting: 0,
    invalid: 0,
    needsVerification: 0,
    details: []
  };
}

function failure(code: DeskErrorCode, error: string): DeskErrorResult {
  return { ok: false, code, error };
}

function isSnapshotLike(value: unknown): value is StudyDeskSnapshot {
  if (!isRecord(value)) return false;
  return (
    Array.isArray(value.projects) &&
    Array.isArray(value.archivedProjects) &&
    Array.isArray(value.items) &&
    Array.isArray(value.warnings) &&
    isRecord(value.counts) &&
    typeof value.generatedAt === 'string'
  );
}

function isBridgeLike(value: unknown): value is DeskWindowBridge {
  if (!isRecord(value)) return false;
  const methodNames = [
    'snapshot',
    'getSnapshot',
    'listProjectSummaries',
    'pickLocal',
    'listVaultVideos',
    'addBatch',
    'updateItem',
    'hideItem',
    'saveProject',
    'archiveProject',
    'startDistill',
    'openSource',
    'openNote',
    'invoke'
  ];
  return methodNames.some((name) => typeof value[name] === 'function');
}

async function callBridge(
  bridge: DeskWindowBridge,
  methodNames: readonly string[],
  channel: string,
  args: unknown[]
): Promise<unknown> {
  const record = bridge as unknown as UnknownRecord;
  for (const name of methodNames) {
    const candidate = record[name];
    if (typeof candidate === 'function') {
      return await (candidate as (...input: unknown[]) => unknown).apply(bridge, args);
    }
  }
  if (typeof bridge.invoke === 'function') {
    return await bridge.invoke(channel, ...args);
  }
  throw new Error('案头服务尚未就绪');
}

function countValue(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.floor(value) : 0;
}

function normalizeBatchBridgeResult(raw: unknown): DeskBatchAddResult {
  if (!isRecord(raw) || typeof raw.ok !== 'boolean') {
    return emptyBatchResult(false, 'INTERNAL_ERROR', '批量录入返回结果无效');
  }
  if (!raw.ok) {
    return emptyBatchResult(
      false,
      isDeskErrorCode(raw.code) ? raw.code : 'INTERNAL_ERROR',
      normalizeErrorText(raw.error, '批量录入失败')
    );
  }
  const details = Array.isArray(raw.details)
    ? raw.details.filter((entry): entry is DeskBatchAddDetail => isRecord(entry))
    : [];
  return {
    ok: true,
    added: countValue(raw.added),
    skippedDistilled: countValue(raw.skippedDistilled),
    skippedDuplicate: countValue(raw.skippedDuplicate),
    linkedExisting: countValue(raw.linkedExisting),
    invalid: countValue(raw.invalid),
    needsVerification: countValue(raw.needsVerification),
    details
  };
}

function normalizeActionBridgeResult(raw: unknown): DeskActionHookResult {
  if (!isRecord(raw) || typeof raw.ok !== 'boolean') {
    return { ok: false, code: 'INTERNAL_ERROR', error: '操作返回结果无效' };
  }
  if (raw.ok) {
    return {
      ok: true,
      ...(typeof raw.itemId === 'string' ? { itemId: raw.itemId } : {}),
      ...(typeof raw.taskId === 'string' ? { taskId: raw.taskId } : {}),
      ...(typeof raw.packId === 'string' || raw.packId === null ? { packId: raw.packId } : {})
    };
  }
  return {
    ok: false,
    error: normalizeErrorText(raw.error, '操作失败'),
    ...(isDeskErrorCode(raw.code) ? { code: raw.code } : {})
  };
}

/**
 * Adapts the preload bridge (`window.studyDesk.desk`) into the typed client.
 * Supports both named methods and a generic `invoke(channel, ...args)` bridge.
 */
export function createDeskHomeClientFromBridge(bridge: DeskWindowBridge): DeskHomeClient {
  return {
    async getSnapshot(): Promise<StudyDeskSnapshot> {
      const raw = await callBridge(
        bridge,
        ['snapshot', 'getSnapshot'],
        DESK_IPC_CHANNELS.snapshot,
        []
      );
      if (!isSnapshotLike(raw)) throw new Error('案头快照格式无效');
      return raw;
    },

    async listProjectSummaries(): Promise<DeskProjectSummary[]> {
      const raw = await callBridge(
        bridge,
        ['listProjectSummaries'],
        DESK_IPC_CHANNELS.listProjectSummaries,
        []
      );
      if (!Array.isArray(raw)) throw new Error('案头项目摘要格式无效');
      return raw.flatMap((entry) => {
        if (!isRecord(entry) || typeof entry.id !== 'string' || typeof entry.name !== 'string') {
          return [];
        }
        return [
          {
            id: entry.id,
            name: entry.name,
            archivedAt: typeof entry.archivedAt === 'string' ? entry.archivedAt : null
          }
        ];
      });
    },

    async pickLocal(options?: { mode?: 'files' | 'directory' }): Promise<DeskPickLocalResult> {
      try {
        const raw = await callBridge(
          bridge,
          ['pickLocal'],
          DESK_IPC_CHANNELS.pickLocal,
          options ? [options] : []
        );
        if (!isRecord(raw) || typeof raw.ok !== 'boolean') {
          return {
            ok: false,
            canceled: false,
            code: 'INTERNAL_ERROR',
            error: '本地视频选择结果无效'
          };
        }
        if (raw.ok) {
          if (typeof raw.token !== 'string' || !raw.token) {
            return {
              ok: false,
              canceled: false,
              code: 'INVALID_PICK_TOKEN',
              error: '本地视频选择凭证无效，请重新选择'
            };
          }
          return { ...(raw as unknown as DeskPickLocalResult), ok: true };
        }
        return {
          ok: false,
          canceled: raw.canceled === true,
          error: normalizeErrorText(raw.error, '本地视频选择失败'),
          ...(isDeskErrorCode(raw.code) ? { code: raw.code } : {})
        };
      } catch (error) {
        return {
          ok: false,
          canceled: false,
          code: 'INTERNAL_ERROR',
          error: normalizeErrorText(error, '本地视频选择失败')
        };
      }
    },

    async listVaultVideos(): Promise<DeskVaultVideoListResult> {
      try {
        const raw = await callBridge(
          bridge,
          ['listVaultVideos'],
          DESK_IPC_CHANNELS.listVaultVideos,
          []
        );
        if (!isRecord(raw) || typeof raw.ok !== 'boolean') {
          return failure('INTERNAL_ERROR', 'Vault 视频列表返回结果无效');
        }
        if (!raw.ok) {
          return failure(
            isDeskErrorCode(raw.code) ? raw.code : 'INTERNAL_ERROR',
            normalizeErrorText(raw.error, '读取 Vault 视频失败')
          );
        }
        const videos = Array.isArray(raw.videos)
          ? raw.videos
              .filter(
                (video): video is { id: string; displayName: string } =>
                  isRecord(video) &&
                  typeof video.id === 'string' &&
                  typeof video.displayName === 'string'
              )
              .map((video) => ({ id: video.id, displayName: video.displayName }))
          : null;
        if (!videos) return failure('INTERNAL_ERROR', 'Vault 视频列表返回结果无效');
        return { ok: true, videos };
      } catch (error) {
        return failure('INTERNAL_ERROR', normalizeErrorText(error, '读取 Vault 视频失败'));
      }
    },

    async addBatch(input: DeskBatchAddInput): Promise<DeskBatchAddResult> {
      try {
        const raw = await callBridge(bridge, ['addBatch'], DESK_IPC_CHANNELS.addBatch, [input]);
        return normalizeBatchBridgeResult(raw);
      } catch (error) {
        return emptyBatchResult(false, 'INTERNAL_ERROR', normalizeErrorText(error, '批量录入失败'));
      }
    },

    async updateItem(input: DeskUpdateItemInput): Promise<DeskUpdateItemResult> {
      try {
        const raw = await callBridge(bridge, ['updateItem'], DESK_IPC_CHANNELS.updateItem, [input]);
        if (!isRecord(raw) || typeof raw.ok !== 'boolean') {
          return failure('INTERNAL_ERROR', '条目更新返回结果无效');
        }
        if (!raw.ok) {
          return failure(
            isDeskErrorCode(raw.code) ? raw.code : 'INTERNAL_ERROR',
            normalizeErrorText(raw.error, '条目更新失败')
          );
        }
        if (!isRecord(raw.item)) return failure('INTERNAL_ERROR', '条目更新返回结果无效');
        return { ok: true, item: raw.item as unknown as StudyDeskItem };
      } catch (error) {
        return failure('INTERNAL_ERROR', normalizeErrorText(error, '条目更新失败'));
      }
    },

    async hideItem(itemId: string): Promise<DeskHideItemResult> {
      try {
        const raw = await callBridge(bridge, ['hideItem'], DESK_IPC_CHANNELS.hideItem, [itemId]);
        if (!isRecord(raw) || typeof raw.ok !== 'boolean') {
          return failure('INTERNAL_ERROR', '移出条目返回结果无效');
        }
        if (!raw.ok) {
          return failure(
            isDeskErrorCode(raw.code) ? raw.code : 'INTERNAL_ERROR',
            normalizeErrorText(raw.error, '移出条目失败')
          );
        }
        return { ok: true, itemId: typeof raw.itemId === 'string' ? raw.itemId : itemId };
      } catch (error) {
        return failure('INTERNAL_ERROR', normalizeErrorText(error, '移出条目失败'));
      }
    },

    async saveProject(input: DeskSaveProjectInput): Promise<DeskSaveProjectResult> {
      try {
        const raw = await callBridge(bridge, ['saveProject'], DESK_IPC_CHANNELS.saveProject, [
          input
        ]);
        if (!isRecord(raw) || typeof raw.ok !== 'boolean') {
          return failure('INTERNAL_ERROR', '项目保存返回结果无效');
        }
        if (!raw.ok) {
          return failure(
            isDeskErrorCode(raw.code) ? raw.code : 'INTERNAL_ERROR',
            normalizeErrorText(raw.error, '项目保存失败')
          );
        }
        if (!isRecord(raw.project)) return failure('INTERNAL_ERROR', '项目保存返回结果无效');
        return { ok: true, project: raw.project as unknown as StudyProject };
      } catch (error) {
        return failure('INTERNAL_ERROR', normalizeErrorText(error, '项目保存失败'));
      }
    },

    async archiveProject(projectId: string): Promise<DeskArchiveProjectResult> {
      try {
        const raw = await callBridge(bridge, ['archiveProject'], DESK_IPC_CHANNELS.archiveProject, [
          projectId
        ]);
        if (!isRecord(raw) || typeof raw.ok !== 'boolean') {
          return failure('INTERNAL_ERROR', '项目归档返回结果无效');
        }
        if (!raw.ok) {
          return failure(
            isDeskErrorCode(raw.code) ? raw.code : 'INTERNAL_ERROR',
            normalizeErrorText(raw.error, '项目归档失败')
          );
        }
        if (!isRecord(raw.project)) return failure('INTERNAL_ERROR', '项目归档返回结果无效');
        return { ok: true, project: raw.project as unknown as StudyProject };
      } catch (error) {
        return failure('INTERNAL_ERROR', normalizeErrorText(error, '项目归档失败'));
      }
    },

    async startDistill(itemId: string): Promise<DeskStartDistillResult> {
      try {
        const raw = await callBridge(bridge, ['startDistill'], DESK_IPC_CHANNELS.startDistill, [
          itemId
        ]);
        if (!isRecord(raw) || typeof raw.ok !== 'boolean') {
          return { ok: false, code: 'INTERNAL_ERROR', error: '开始蒸馏返回结果无效' };
        }
        if (raw.ok) return { ...(raw as unknown as DeskStartDistillResult), ok: true };
        return {
          ok: false,
          error: normalizeErrorText(raw.error, '开始蒸馏失败'),
          ...(isDeskErrorCode(raw.code) || raw.code === 'YTDLP_MISSING'
            ? { code: raw.code as DeskErrorCode }
            : {}),
          ...(typeof raw.noteRelPath === 'string' ? { noteRelPath: raw.noteRelPath } : {}),
          ...(typeof raw.noteMissing === 'boolean' ? { noteMissing: raw.noteMissing } : {})
        };
      } catch (error) {
        return {
          ok: false,
          code: 'INTERNAL_ERROR',
          error: normalizeErrorText(error, '开始蒸馏失败')
        };
      }
    },

    async moveItems(input) {
      try {
        return (await callBridge(bridge, ['moveItems'], 'desk:move-items', [input])) as Awaited<
          ReturnType<NonNullable<DeskHomeClient['moveItems']>>
        >;
      } catch (error) {
        return failure('INTERNAL_ERROR', normalizeErrorText(error));
      }
    },
    async refreshTitle(input) {
      try {
        return (await callBridge(bridge, ['refreshTitle'], 'desk:refresh-title', [
          input
        ])) as Awaited<ReturnType<NonNullable<DeskHomeClient['refreshTitle']>>>;
      } catch (error) {
        return failure('INTERNAL_ERROR', normalizeErrorText(error));
      }
    },
    async openSource(itemId: string): Promise<DeskActionHookResult> {
      try {
        const raw = await callBridge(bridge, ['openSource'], DESK_IPC_CHANNELS.openSource, [
          itemId
        ]);
        return normalizeActionBridgeResult(raw);
      } catch (error) {
        return {
          ok: false,
          code: 'INTERNAL_ERROR',
          error: normalizeErrorText(error, '打开来源失败')
        };
      }
    },

    async openNote(itemId: string): Promise<DeskActionHookResult> {
      try {
        const raw = await callBridge(bridge, ['openNote'], DESK_IPC_CHANNELS.openNote, [itemId]);
        return normalizeActionBridgeResult(raw);
      } catch (error) {
        return {
          ok: false,
          code: 'INTERNAL_ERROR',
          error: normalizeErrorText(error, '打开笔记失败')
        };
      }
    }
  };
}

interface DeskGlobalWindow {
  studyDesk?: { desk?: unknown };
  studydesk?: { desk?: unknown };
}

export function resolveWindowDeskHomeClient(win?: Window | null): DeskHomeClient | null {
  const host = win ?? (typeof window === 'undefined' ? null : window);
  if (!host) return null;
  const globals = host as unknown as DeskGlobalWindow;
  const candidates = [globals.studyDesk?.desk, globals.studydesk?.desk, globals.studyDesk];
  for (const candidate of candidates) {
    if (isBridgeLike(candidate)) return createDeskHomeClientFromBridge(candidate);
  }
  return null;
}

// ---------------------------------------------------------------------------
// In-memory client (pure Node tests and renderer previews)
// ---------------------------------------------------------------------------

export type InMemoryProjectSeed = Pick<StudyProject, 'id' | 'name'> & Partial<StudyProject>;

export type InMemoryDeskItemSeed = Partial<StudyDeskItem> &
  Pick<StudyDeskItem, 'id' | 'kind' | 'title'>;

export interface InMemoryDeskTaskSeed {
  id: string;
  sourceKey: string;
  status: DistillTaskStatus;
  packId?: string | null;
  noteRelPath?: string | null;
  noteMissing?: boolean;
  noteConflict?: boolean;
  title?: string;
}

export interface InMemoryLocalPickSeed {
  fileName?: string;
  relativeDir?: string | null;
  rootName?: string;
  files?: InMemoryLocalPickSeed[];
  title?: string;
  sha256?: string;
  bytes?: number;
  error?: string;
  code?: DeskErrorCode;
}

export interface InMemoryDeskHomeOptions {
  projects?: InMemoryProjectSeed[];
  archivedProjects?: InMemoryProjectSeed[];
  items?: InMemoryDeskItemSeed[];
  vaultVideos?: DeskVaultVideoOption[];
  localPicks?: InMemoryLocalPickSeed[];
  existingTasks?: InMemoryDeskTaskSeed[];
  warnings?: string[];
  now?: () => string;
}

export interface InMemoryDeskHomeInspection {
  openedSources: string[];
  openedNotes: string[];
  startedDistill: string[];
}

export interface InMemoryDeskHomeClient extends DeskHomeClient {
  inspect(): InMemoryDeskHomeInspection;
}

function normalizeProjectColor(value: unknown, fallback: DeskProjectColor = 0): DeskProjectColor {
  return value === 0 || value === 1 || value === 2 || value === 3 || value === 4 ? value : fallback;
}

function normalizeProjectSeed(
  seed: InMemoryProjectSeed,
  index: number,
  stamp: string,
  archivedAt?: string
): StudyProject {
  return {
    id: seed.id,
    name: seed.name,
    goal: seed.goal ?? null,
    color: normalizeProjectColor(seed.color, 0),
    startDate: seed.startDate ?? null,
    targetDate: seed.targetDate ?? null,
    sortOrder: seed.sortOrder ?? index,
    archivedAt: seed.archivedAt ?? archivedAt ?? null,
    createdAt: seed.createdAt ?? stamp,
    updatedAt: seed.updatedAt ?? stamp
  };
}

function statusFromTask(status: DistillTaskStatus | null): DeskItemStatus {
  switch (status) {
    case 'queued':
      return 'video_queued';
    case 'preparing':
      return 'video_preparing';
    case 'ready_for_agent':
      return 'video_ready_for_agent';
    case 'failed':
      return 'video_failed';
    case 'cancelled':
      return 'video_cancelled';
    case 'distilled':
      return 'video_distilled_note_missing';
    default:
      return 'video_waiting';
  }
}

function normalizeItemSeed(
  seed: InMemoryDeskItemSeed,
  index: number,
  stamp: string
): StudyDeskItem {
  const inferredStatus: DeskItemStatus =
    seed.kind === 'todo'
      ? seed.todoDoneAt
        ? 'todo_done'
        : 'todo_open'
      : seed.noteRelPath
        ? 'video_distilled'
        : seed.distilledAt
          ? 'video_distilled_note_missing'
          : 'video_waiting';
  const status = seed.status ?? inferredStatus;
  const todoDoneAt = seed.todoDoneAt ?? (status === 'todo_done' ? stamp : null);
  const isDistilledStatus =
    status === 'video_distilled' ||
    status === 'video_distilled_note_missing' ||
    status === 'video_distilled_conflict';
  const distilledAt = seed.distilledAt ?? (isDistilledStatus ? stamp : null);
  const noteMissing = seed.noteMissing ?? status === 'video_distilled_note_missing';
  const noteConflict = seed.noteConflict ?? status === 'video_distilled_conflict';
  const completed = seed.completed ?? (status === 'todo_done' || status === 'video_distilled');
  return {
    relativeDir: seed.relativeDir ?? null,
    linkedTaskError: seed.linkedTaskError ?? null,
    id: seed.id,
    kind: seed.kind,
    title: seed.title,
    projectId: seed.projectId ?? null,
    projectName: seed.projectName ?? null,
    projectColor: seed.projectColor ?? null,
    projectArchived: seed.projectArchived ?? false,
    sourceKey:
      seed.sourceKey !== undefined
        ? seed.sourceKey
        : seed.kind === 'todo'
          ? null
          : `${seed.kind}:${seed.id}`,
    sourceUrl: seed.sourceUrl ?? null,
    localPath: seed.localPath ?? null,
    vaultRelPath: seed.vaultRelPath ?? null,
    sha256: seed.sha256 ?? null,
    bytes: seed.bytes ?? null,
    taskId: seed.taskId ?? null,
    packId: seed.packId ?? null,
    noteRelPath: seed.noteRelPath ?? null,
    distilledAt,
    todoDoneAt,
    dueDate: seed.dueDate ?? null,
    sortOrder: seed.sortOrder ?? index,
    hidden: seed.hidden ?? false,
    claimId: seed.claimId ?? null,
    createdAt: seed.createdAt ?? stamp,
    updatedAt: seed.updatedAt ?? stamp,
    status,
    linkedTaskStatus: seed.linkedTaskStatus ?? null,
    completed,
    noteMissing,
    noteConflict
  };
}

function sortItems(list: StudyDeskItem[]): StudyDeskItem[] {
  return [...list].sort(
    (left, right) =>
      left.sortOrder - right.sortOrder ||
      right.createdAt.localeCompare(left.createdAt) ||
      left.id.localeCompare(right.id)
  );
}

function sortProjects(list: StudyProject[]): StudyProject[] {
  return [...list].sort(
    (left, right) =>
      left.sortOrder - right.sortOrder ||
      left.createdAt.localeCompare(right.createdAt) ||
      left.id.localeCompare(right.id)
  );
}

function fileStem(name: string): string {
  const normalized = name.replace(/\\/g, '/');
  const base = normalized.slice(normalized.lastIndexOf('/') + 1);
  const stem = base.replace(/\.[^.]+$/, '').trim();
  return stem || base || '本地视频';
}

function titleFromUrl(url: string): string {
  try {
    const parsed = new URL(url);
    const tail = `${parsed.hostname}${parsed.pathname === '/' ? '' : parsed.pathname}`;
    return tail.length > 60 ? `${tail.slice(0, 59)}…` : tail;
  } catch {
    return url.slice(0, 60);
  }
}

interface DistilledEvidence {
  distilled: boolean;
  noteRelPath: string | null;
  noteMissing: boolean;
  noteConflict: boolean;
  taskId: string | null;
  packId: string | null;
  distilledAt: string | null;
}

interface PreparedCandidate {
  kind: DeskItemKind | null;
  title: string | null;
  label: string | null;
  dueDate: string | null;
  sourceKey: string | null;
  sourceUrl: string | null;
  localPath: string | null;
  vaultRelPath: string | null;
  sha256: string | null;
  bytes: number | null;
  relativeDir?: string | null;
  invalid?: {
    outcome: 'invalid' | 'needsVerification';
    reason: string;
    message: string;
  };
}

function batchDetail(
  index: number,
  outcome: DeskBatchOutcome,
  kind: DeskItemKind | null,
  title: string | null,
  label: string | null,
  reason: string,
  message: string,
  extra: Partial<DeskBatchAddDetail> = {}
): DeskBatchAddDetail {
  return { index, outcome, kind, title, label, reason, message, ...extra };
}

function summarizeDetails(details: DeskBatchAddDetail[]): DeskBatchAddResult {
  const result: DeskBatchAddResult = {
    ok: true,
    added: 0,
    skippedDistilled: 0,
    skippedDuplicate: 0,
    linkedExisting: 0,
    invalid: 0,
    needsVerification: 0,
    details
  };
  for (const detail of details) {
    result[detail.outcome] += 1;
  }
  return result;
}

/**
 * Complete in-memory implementation of the desk contract for pure Node tests
 * and previews. Mirrors the frozen three-layer dedup priorities:
 * distilled red line -> existing item duplicate/restore -> active task link -> add.
 */
export function createInMemoryDeskHomeClient(
  options: InMemoryDeskHomeOptions = {}
): InMemoryDeskHomeClient {
  const now = options.now ?? (() => new Date().toISOString());
  const initialStamp = now();
  const projects: StudyProject[] = [
    ...(options.projects ?? []).map((project, index) =>
      normalizeProjectSeed(project, index, initialStamp)
    ),
    ...(options.archivedProjects ?? []).map((project, index) =>
      normalizeProjectSeed(
        project,
        (options.projects?.length ?? 0) + index,
        initialStamp,
        initialStamp
      )
    )
  ];
  const items: StudyDeskItem[] = (options.items ?? []).map((item, index) =>
    normalizeItemSeed(item, index, initialStamp)
  );
  const vaultVideos: DeskVaultVideoOption[] = (options.vaultVideos ?? []).map((video) => ({
    id: video.id,
    displayName: video.displayName
  }));
  const localPicks: InMemoryLocalPickSeed[] = [...(options.localPicks ?? [])];
  const tasks: InMemoryDeskTaskSeed[] = (options.existingTasks ?? []).map((task) => ({
    ...task
  }));
  const warnings = [...(options.warnings ?? [])];
  const pickTokens = new Map<string, { expiresAtMs: number; file: InMemoryLocalPickSeed }>();
  const openedSources: string[] = [];
  const openedNotes: string[] = [];
  const startedDistillItems: string[] = [];
  let itemSequence = 0;
  let projectSequence = 0;
  let taskSequence = 0;
  let tokenSequence = 0;

  const nextItemId = (): string => {
    let candidate = '';
    do {
      itemSequence += 1;
      candidate = `desk_mem_${itemSequence}`;
    } while (items.some((item) => item.id === candidate));
    return candidate;
  };

  const nextProjectId = (): string => {
    let candidate = '';
    do {
      projectSequence += 1;
      candidate = `proj_mem_${projectSequence}`;
    } while (projects.some((project) => project.id === candidate));
    return candidate;
  };

  const nextTaskId = (): string => {
    let candidate = '';
    do {
      taskSequence += 1;
      candidate = `task_mem_${taskSequence}`;
    } while (tasks.some((task) => task.id === candidate));
    return candidate;
  };

  const findProject = (id: string | null): StudyProject | undefined =>
    id ? projects.find((project) => project.id === id) : undefined;

  const hydrateItem = (item: StudyDeskItem): StudyDeskItem => {
    const project = findProject(item.projectId);
    return {
      ...item,
      projectName: project?.name ?? null,
      projectColor: project?.color ?? null,
      projectArchived: project?.archivedAt != null
    };
  };

  const visibleItemById = (id: string): StudyDeskItem | undefined =>
    items.find((item) => item.id === id && !item.hidden);

  const buildSnapshot = (): StudyDeskSnapshot => {
    const visibleItems = sortItems(items.filter((item) => !item.hidden)).map(hydrateItem);
    const activeProjects: StudyProjectProgress[] = sortProjects(
      projects.filter((project) => project.archivedAt === null)
    ).map((project) => {
      const bucket = visibleItems.filter((item) => item.projectId === project.id);
      const doneCount = bucket.filter((item) => item.completed).length;
      const totalCount = bucket.length;
      return {
        ...project,
        totalCount,
        doneCount,
        progress: totalCount > 0 ? doneCount / totalCount : 0
      };
    });
    const archivedProjects = sortProjects(
      projects.filter((project) => project.archivedAt !== null)
    ).map((project) => ({ ...project }));
    const counts: StudyDeskSnapshotCounts = {
      visibleItems: visibleItems.length,
      openTodos: visibleItems.filter((item) => item.kind === 'todo' && !item.completed).length,
      confirmedVideos: visibleItems.filter((item) => item.kind !== 'todo' && item.completed).length,
      missingNotes: visibleItems.filter((item) => item.noteMissing).length,
      noteConflicts: visibleItems.filter((item) => item.noteConflict).length,
      unprojected: visibleItems.filter((item) => item.projectId === null).length
    };
    return {
      generatedAt: now(),
      projects: activeProjects,
      archivedProjects,
      items: visibleItems,
      counts,
      warnings: [...warnings]
    };
  };

  const computeDistilledEvidence = (
    existing: StudyDeskItem | undefined,
    matchingTasks: InMemoryDeskTaskSeed[]
  ): DistilledEvidence => {
    const existingDistilled =
      existing !== undefined &&
      existing.kind !== 'todo' &&
      (existing.distilledAt !== null ||
        existing.noteRelPath !== null ||
        existing.status === 'video_distilled' ||
        existing.status === 'video_distilled_note_missing' ||
        existing.status === 'video_distilled_conflict');
    const distilledTasks = matchingTasks.filter((task) => task.status === 'distilled');
    const verifiedNotes = new Set<string>();
    let noteConflict = false;
    if (existingDistilled && existing) {
      if (existing.noteConflict || existing.status === 'video_distilled_conflict') {
        noteConflict = true;
      } else if (
        existing.noteRelPath &&
        !existing.noteMissing &&
        (existing.status === 'video_distilled' || existing.distilledAt !== null)
      ) {
        verifiedNotes.add(existing.noteRelPath);
      }
    }
    for (const task of distilledTasks) {
      if (task.noteConflict) noteConflict = true;
      else if (task.noteRelPath && !task.noteMissing) verifiedNotes.add(task.noteRelPath);
    }
    if (verifiedNotes.size > 1) noteConflict = true;
    const distilled = existingDistilled || distilledTasks.length > 0 || noteConflict;
    if (!distilled) {
      return {
        distilled: false,
        noteRelPath: null,
        noteMissing: false,
        noteConflict: false,
        taskId: existing?.taskId ?? null,
        packId: existing?.packId ?? null,
        distilledAt: null
      };
    }
    const representativeTask = distilledTasks[0];
    const taskId = representativeTask?.id ?? existing?.taskId ?? null;
    const packId = representativeTask?.packId ?? existing?.packId ?? null;
    const distilledAt = existing?.distilledAt ?? initialStamp;
    if (noteConflict) {
      return {
        distilled: true,
        noteRelPath: null,
        noteMissing: false,
        noteConflict: true,
        taskId,
        packId,
        distilledAt
      };
    }
    if (verifiedNotes.size === 1) {
      return {
        distilled: true,
        noteRelPath: Array.from(verifiedNotes)[0] ?? null,
        noteMissing: false,
        noteConflict: false,
        taskId,
        packId,
        distilledAt
      };
    }
    return {
      distilled: true,
      noteRelPath: null,
      noteMissing: true,
      noteConflict: false,
      taskId,
      packId,
      distilledAt
    };
  };

  const applyDistilledFields = (
    item: StudyDeskItem,
    evidence: DistilledEvidence,
    stamp: string
  ): void => {
    item.taskId = evidence.taskId ?? item.taskId;
    item.packId = evidence.packId ?? item.packId;
    item.noteRelPath = evidence.noteRelPath;
    item.distilledAt = evidence.distilledAt ?? stamp;
    item.noteMissing = evidence.noteMissing;
    item.noteConflict = evidence.noteConflict;
    item.completed = !evidence.noteMissing && !evidence.noteConflict;
    item.status = evidence.noteConflict
      ? 'video_distilled_conflict'
      : evidence.noteMissing
        ? 'video_distilled_note_missing'
        : 'video_distilled';
    item.updatedAt = stamp;
  };

  const applyTaskLink = (item: StudyDeskItem, task: InMemoryDeskTaskSeed): void => {
    item.taskId = task.id;
    item.packId = task.packId ?? null;
    item.linkedTaskStatus = task.status;
    item.status = statusFromTask(task.status);
    item.completed = task.status === 'distilled';
    if (task.status === 'distilled') item.distilledAt = item.distilledAt ?? now();
  };

  const validateOptionalDate = (
    raw: unknown
  ): { ok: true; value: string | null | undefined } | { ok: false; error: string } => {
    if (raw === undefined) return { ok: true, value: undefined };
    if (raw === null || raw === '') return { ok: true, value: null };
    if (typeof raw !== 'string' || !isValidIsoDate(raw)) {
      return { ok: false, error: '日期格式无效，请使用 YYYY-MM-DD' };
    }
    return { ok: true, value: raw };
  };

  const validateTitle = (
    raw: unknown
  ): { ok: true; value: string } | { ok: false; error: string } => {
    if (typeof raw !== 'string') return { ok: false, error: '标题格式无效' };
    const trimmed = raw.trim();
    if (!trimmed) return { ok: false, error: '标题不能为空' };
    if (hasControlCharacters(trimmed)) return { ok: false, error: '标题不能包含控制字符' };
    if (charLength(trimmed) > DESK_LIMITS.MAX_TITLE_CHARS) {
      return { ok: false, error: '标题过长' };
    }
    return { ok: true, value: trimmed };
  };

  const findBySourceKey = (sourceKey: string): StudyDeskItem | undefined =>
    items.find((item) => item.sourceKey === sourceKey);

  const makeItem = (input: {
    kind: DeskItemKind;
    title: string;
    projectId: string | null;
    sourceKey: string | null;
    sourceUrl: string | null;
    localPath: string | null;
    vaultRelPath: string | null;
    sha256: string | null;
    bytes: number | null;
    taskId: string | null;
    packId: string | null;
    noteRelPath: string | null;
    distilledAt: string | null;
    dueDate: string | null;
    hidden: boolean;
    claimId: string | null;
    status: DeskItemStatus;
    linkedTaskStatus: DistillTaskStatus | null;
    completed: boolean;
    noteMissing: boolean;
    noteConflict: boolean;
    stamp: string;
  }): StudyDeskItem => {
    const item: StudyDeskItem = {
      id: nextItemId(),
      kind: input.kind,
      title: input.title,
      projectId: input.projectId,
      projectName: null,
      projectColor: null,
      projectArchived: false,
      sourceKey: input.sourceKey,
      sourceUrl: input.sourceUrl,
      localPath: input.localPath,
      vaultRelPath: input.vaultRelPath,
      relativeDir: null,
      sha256: input.sha256,
      bytes: input.bytes,
      taskId: input.taskId,
      packId: input.packId,
      noteRelPath: input.noteRelPath,
      distilledAt: input.distilledAt,
      todoDoneAt: null,
      dueDate: input.dueDate,
      sortOrder: items.reduce((max, entry) => Math.max(max, entry.sortOrder), -1) + 1,
      hidden: input.hidden,
      claimId: input.claimId,
      createdAt: input.stamp,
      updatedAt: input.stamp,
      status: input.status,
      linkedTaskStatus: input.linkedTaskStatus,
      linkedTaskError: null,
      completed: input.completed,
      noteMissing: input.noteMissing,
      noteConflict: input.noteConflict
    };
    items.push(item);
    return item;
  };

  return {
    async getSnapshot(): Promise<StudyDeskSnapshot> {
      return buildSnapshot();
    },

    async listProjectSummaries(): Promise<DeskProjectSummary[]> {
      return projects.map((project) => ({
        id: project.id,
        name: project.name,
        archivedAt: project.archivedAt
      }));
    },

    async pickLocal(): Promise<DeskPickLocalResult> {
      const file = localPicks.shift();
      if (!file) return { ok: false, canceled: true, error: '已取消选择' };
      if (file.error) {
        return {
          ok: false,
          canceled: false,
          code: file.code ?? 'INVALID_LOCAL_VIDEO',
          error: file.error
        };
      }
      tokenSequence += 1;
      const token = `deskpick_mem_${tokenSequence}`;
      const expiresAtMs = Date.now() + DESK_LIMITS.LOCAL_PICK_TOKEN_TTL_MS;
      pickTokens.set(token, { expiresAtMs, file });
      return {
        ok: true,
        canceled: false,
        token,
        fileCount: file.files?.length ?? 1,
        expiresAt: new Date(expiresAtMs).toISOString()
      };
    },

    async listVaultVideos(): Promise<DeskVaultVideoListResult> {
      const videos = vaultVideos
        .filter((video) => typeof video.id === 'string' && typeof video.displayName === 'string')
        .map((video) => ({ id: video.id, displayName: video.displayName }));
      return { ok: true, videos };
    },

    async addBatch(input: DeskBatchAddInput): Promise<DeskBatchAddResult> {
      if (!isRecord(input)) {
        return emptyBatchResult(false, 'INVALID_INPUT', '批量录入参数无效');
      }
      if (Object.keys(input).some((key) => !BATCH_INPUT_KEYS.has(key))) {
        return emptyBatchResult(
          false,
          'INVALID_INPUT',
          '批量录入不接受路径、哈希或完成态等客户端字段'
        );
      }
      if (
        input.text !== undefined &&
        (typeof input.text !== 'string' ||
          new TextEncoder().encode(input.text).length > DESK_LIMITS.MAX_TEXT_BYTES)
      ) {
        return emptyBatchResult(false, 'INVALID_INPUT', '粘贴文本格式或长度无效');
      }

      let projectId: string | null = null;
      if (input.projectId !== undefined && input.projectId !== null && input.projectId !== '') {
        if (typeof input.projectId !== 'string') {
          return emptyBatchResult(false, 'INVALID_INPUT', '项目 ID 格式无效');
        }
        const project = findProject(input.projectId.trim());
        if (!project) return emptyBatchResult(false, 'PROJECT_NOT_FOUND', '项目不存在');
        if (project.archivedAt !== null) {
          return emptyBatchResult(false, 'PROJECT_ARCHIVED', '项目已归档');
        }
        projectId = project.id;
      }

      const batchDue = validateOptionalDate(input.dueDate);
      if (!batchDue.ok) return emptyBatchResult(false, 'VALIDATION_FAILED', batchDue.error);

      const prepared: PreparedCandidate[] = [];
      let localPicksRootName: string | null = null;

      const pushInvalid = (
        kind: DeskItemKind | null,
        title: string | null,
        label: string | null,
        reason: string,
        message: string,
        outcome: 'invalid' | 'needsVerification' = 'invalid'
      ): void => {
        prepared.push({
          kind,
          title,
          label,
          dueDate: null,
          sourceKey: null,
          sourceUrl: null,
          localPath: null,
          vaultRelPath: null,
          sha256: null,
          bytes: null,
          invalid: { outcome, reason, message }
        });
      };

      const pushAutoText = (
        rawText: string,
        explicitTitle: string | null | undefined,
        dueDate: string | null | undefined
      ): void => {
        const classified = classifyIntakeLine(rawText);
        if (classified.kind === 'empty') return;
        if (classified.kind === 'todo') {
          const text = explicitTitle ?? classified.text ?? '';
          if (!text.trim()) {
            pushInvalid('todo', explicitTitle ?? null, '待办', 'empty_todo', '待办内容不能为空');
            return;
          }
          if (charLength(text) > DESK_LIMITS.MAX_TITLE_CHARS) {
            pushInvalid('todo', explicitTitle ?? null, '文本', 'title_too_long', '待办内容过长');
            return;
          }
          prepared.push({
            kind: 'todo',
            title: text.trim(),
            label: null,
            dueDate: dueDate ?? null,
            sourceKey: null,
            sourceUrl: null,
            localPath: null,
            vaultRelPath: null,
            sha256: null,
            bytes: null
          });
          return;
        }
        if (classified.kind === 'web_video') {
          prepared.push({
            kind: 'web_video',
            title: explicitTitle ?? classified.title ?? null,
            label: classified.sourceUrl ?? classified.label ?? null,
            dueDate: dueDate ?? null,
            sourceKey: classified.sourceKey ?? null,
            sourceUrl: classified.sourceUrl ?? null,
            localPath: null,
            vaultRelPath: null,
            sha256: null,
            bytes: null
          });
          return;
        }
        pushInvalid(
          'web_video',
          explicitTitle ?? null,
          classified.label ?? '链接',
          classified.reason ?? 'invalid_url',
          classified.message ?? '链接格式无效'
        );
      };

      const entryTitle = (
        raw: unknown
      ): { ok: true; value: string | null } | { ok: false; error: string } => {
        if (raw === undefined || raw === null || raw === '') return { ok: true, value: null };
        const checked = validateTitle(raw);
        return checked.ok
          ? { ok: true, value: checked.value }
          : { ok: false, error: checked.error };
      };

      const addVaultVideoId = (rawId: unknown): void => {
        if (typeof rawId !== 'string' || !rawId.trim()) {
          pushInvalid(
            'local_video',
            null,
            'Vault 视频',
            'invalid_vault_video',
            '缺少受管视频标识，请重新从 Vault 视频列表选择'
          );
          return;
        }
        const id = rawId.trim();
        const option = vaultVideos.find((video) => video.id === id);
        if (!option) {
          pushInvalid(
            'local_video',
            null,
            'Vault 视频',
            'invalid_vault_video',
            '受管视频标识无效，请重新从 Vault 视频列表选择'
          );
          return;
        }
        prepared.push({
          kind: 'local_video',
          title: fileStem(option.displayName),
          label: option.displayName,
          dueDate: null,
          sourceKey: `vault:${option.id}`,
          sourceUrl: null,
          localPath: null,
          vaultRelPath: `media/videos/${option.displayName}`,
          sha256: null,
          bytes: null
        });
      };

      const addLocalPickToken = (
        rawToken: unknown,
        explicitTitle: string | null | undefined,
        dueDate: string | null | undefined
      ): void => {
        if (typeof rawToken !== 'string' || !rawToken.trim()) {
          pushInvalid(
            'local_video',
            explicitTitle ?? null,
            '本地视频',
            'invalid_pick_token',
            '本地视频选择凭证无效，请重新选择'
          );
          return;
        }
        const token = rawToken.trim();
        const issued = pickTokens.get(token);
        if (!issued) {
          pushInvalid(
            'local_video',
            explicitTitle ?? null,
            '本地视频',
            'invalid_pick_token',
            '本地视频选择凭证无效或已使用，请重新选择'
          );
          return;
        }
        pickTokens.delete(token);
        if (issued.expiresAtMs <= Date.now()) {
          pushInvalid(
            'local_video',
            explicitTitle ?? null,
            '本地视频',
            'pick_token_expired',
            '本地视频选择凭证已过期，请重新选择'
          );
          return;
        }
        localPicksRootName ||= issued.file.rootName ?? null;
        for (const [fileIndex, file] of (issued.file.files ?? [issued.file]).entries()) {
          const fileName = file.fileName ?? '本地视频.mp4';
          const sha = (file.sha256 ?? `mem-${token}-${fileIndex}`).toLowerCase();
          prepared.push({
            kind: 'local_video',
            title: explicitTitle ?? file.title ?? fileStem(fileName),
            label: fileName,
            dueDate: dueDate ?? null,
            sourceKey: `local:sha256:${sha}`,
            sourceUrl: null,
            localPath: null,
            vaultRelPath: null,
            sha256: sha,
            bytes: file.bytes ?? 1024,
            relativeDir: file.relativeDir ?? null
          });
        }
      };

      if (input.entries !== undefined) {
        if (!Array.isArray(input.entries) || input.entries.length > DESK_LIMITS.MAX_BATCH_ENTRIES) {
          return emptyBatchResult(false, 'INVALID_INPUT', '批量条目数量无效');
        }
        for (const rawEntry of input.entries) {
          if (!isRecord(rawEntry)) {
            return emptyBatchResult(false, 'INVALID_INPUT', '批量条目格式无效');
          }
          if (Object.keys(rawEntry).some((key) => !BATCH_ENTRY_KEYS.has(key))) {
            return emptyBatchResult(
              false,
              'INVALID_INPUT',
              '批量条目不接受路径、哈希或完成态等客户端字段'
            );
          }
          const entry = rawEntry as DeskBatchEntryInput;
          const kind = entry.kind ?? 'auto';
          if (!ENTRY_KINDS.has(kind)) {
            pushInvalid(null, entry.title ?? null, '条目', 'invalid_kind', '条目类型无效');
            continue;
          }
          const due = validateOptionalDate(entry.dueDate);
          if (!due.ok) {
            pushInvalid(
              kind === 'web_video' ? 'web_video' : kind === 'todo' ? 'todo' : 'local_video',
              entry.title ?? null,
              '条目',
              'invalid_due_date',
              due.error
            );
            continue;
          }
          const title = entryTitle(entry.title);
          if (!title.ok) {
            pushInvalid(
              kind === 'web_video' ? 'web_video' : kind === 'todo' ? 'todo' : 'local_video',
              entry.title ?? null,
              '条目',
              'invalid_title',
              title.error
            );
            continue;
          }
          if (kind === 'auto') {
            pushAutoText(entry.text ?? entry.url ?? '', title.value, due.value);
            continue;
          }
          if (kind === 'todo') {
            if (!(entry.text ?? '').trim()) {
              pushInvalid('todo', title.value, '待办', 'empty_todo', '待办内容不能为空');
            } else {
              pushAutoText(entry.text ?? '', title.value, due.value);
            }
            continue;
          }
          if (kind === 'web_video') {
            const parsed = parseWebVideoSource(entry.url ?? entry.text ?? '');
            if (!parsed.ok) {
              pushInvalid('web_video', title.value, '链接', parsed.reason, parsed.message);
            } else {
              prepared.push({
                kind: 'web_video',
                title: title.value ?? parsed.title,
                label: parsed.sourceUrl,
                dueDate: due.value ?? null,
                sourceKey: parsed.sourceKey,
                sourceUrl: parsed.sourceUrl,
                localPath: null,
                vaultRelPath: null,
                sha256: null,
                bytes: null
              });
            }
            continue;
          }
          if (kind === 'vault_video') {
            if (!entry.vaultVideoId) {
              pushInvalid(
                'local_video',
                title.value,
                'Vault 视频',
                'invalid_vault_video',
                '缺少受管视频标识，请重新从 Vault 视频列表选择'
              );
            } else {
              addVaultVideoId(entry.vaultVideoId);
              const last = prepared[prepared.length - 1];
              if (last && title.value) last.title = title.value;
              if (last) last.dueDate = due.value ?? null;
            }
            continue;
          }
          addLocalPickToken(entry.localPickToken, title.value, due.value);
        }
      }

      const textLines: string[] = [
        ...(typeof input.text === 'string' ? input.text.split(/\r?\n/) : []),
        ...(Array.isArray(input.lines) ? input.lines : [])
      ];
      if (textLines.length > DESK_LIMITS.MAX_PASTED_LINES) {
        return emptyBatchResult(false, 'INVALID_INPUT', '粘贴行数过多');
      }
      for (const line of textLines) pushAutoText(line, null, null);

      const rawVaultIds: string[] = [];
      if (typeof input.vaultVideoId === 'string' && input.vaultVideoId.trim()) {
        rawVaultIds.push(input.vaultVideoId.trim());
      }
      if (input.vaultVideoIds !== undefined) {
        if (
          !Array.isArray(input.vaultVideoIds) ||
          input.vaultVideoIds.length > DESK_LIMITS.MAX_BATCH_ENTRIES
        ) {
          return emptyBatchResult(false, 'INVALID_INPUT', 'Vault 视频标识列表无效');
        }
        rawVaultIds.push(...input.vaultVideoIds);
      }
      for (const id of rawVaultIds) addVaultVideoId(id);

      const localTokens: string[] = [];
      const rawLocalPickToken = input.localPickToken;
      if (rawLocalPickToken !== undefined && rawLocalPickToken !== null) {
        if (typeof rawLocalPickToken !== 'string') {
          return emptyBatchResult(false, 'INVALID_INPUT', '本地视频授权令牌格式无效');
        }
        localTokens.push(rawLocalPickToken);
      }
      if (input.localPickTokens !== undefined) {
        if (
          !Array.isArray(input.localPickTokens) ||
          input.localPickTokens.length > DESK_LIMITS.MAX_PICK_PATHS
        ) {
          return emptyBatchResult(false, 'INVALID_INPUT', '本地视频凭证列表无效');
        }
        localTokens.push(...input.localPickTokens);
      }
      for (const token of localTokens) addLocalPickToken(token, null, null);

      if (prepared.length === 0) {
        return emptyBatchResult(false, 'INVALID_INPUT', '没有可录入的内容');
      }
      if (prepared.length > DESK_LIMITS.MAX_BATCH_ENTRIES) {
        return emptyBatchResult(false, 'INVALID_INPUT', '批量条目数量过多');
      }

      const details: DeskBatchAddDetail[] = [];

      for (let index = 0; index < prepared.length; index += 1) {
        const candidate = prepared[index];
        if (!candidate) continue;
        if (candidate.invalid) {
          details.push(
            batchDetail(
              index,
              candidate.invalid.outcome,
              candidate.kind,
              candidate.title,
              candidate.label,
              candidate.invalid.reason,
              candidate.invalid.message
            )
          );
          continue;
        }

        const stamp = now();
        const effectiveDueDate = candidate.dueDate ?? batchDue.value ?? null;

        if (candidate.kind === 'todo') {
          const title = (candidate.title ?? '').trim();
          if (!title || charLength(title) > DESK_LIMITS.MAX_TITLE_CHARS) {
            details.push(
              batchDetail(
                index,
                'invalid',
                'todo',
                candidate.title,
                null,
                title ? 'title_too_long' : 'empty_todo',
                title ? '待办内容过长' : '待办内容不能为空'
              )
            );
            continue;
          }
          const item = makeItem({
            kind: 'todo',
            title,
            projectId,
            sourceKey: null,
            sourceUrl: null,
            localPath: null,
            vaultRelPath: null,
            sha256: null,
            bytes: null,
            taskId: null,
            packId: null,
            noteRelPath: null,
            distilledAt: null,
            dueDate: effectiveDueDate,
            hidden: false,
            claimId: null,
            status: 'todo_open',
            linkedTaskStatus: null,
            completed: false,
            noteMissing: false,
            noteConflict: false,
            stamp
          });
          details.push(
            batchDetail(index, 'added', 'todo', title, null, 'added', '已添加到案头清单', {
              itemId: item.id
            })
          );
          continue;
        }

        const sourceKey = candidate.sourceKey;
        if (!sourceKey) {
          details.push(
            batchDetail(
              index,
              'invalid',
              candidate.kind,
              candidate.title,
              candidate.label,
              'missing_source',
              '无法识别来源，请重新录入'
            )
          );
          continue;
        }
        const kind: DeskItemKind = candidate.kind === 'web_video' ? 'web_video' : 'local_video';
        const existing = findBySourceKey(sourceKey);
        const matchingTasks = tasks.filter((task) => task.sourceKey === sourceKey);
        const evidence = computeDistilledEvidence(existing, matchingTasks);
        const title =
          candidate.title ||
          (candidate.sourceUrl ? titleFromUrl(candidate.sourceUrl) : null) ||
          (candidate.label ?? '未命名视频');

        if (evidence.distilled) {
          let itemId: string;
          if (existing) {
            applyDistilledFields(existing, evidence, stamp);
            itemId = existing.id;
          } else {
            const credential = makeItem({
              kind,
              title,
              projectId,
              sourceKey,
              sourceUrl: candidate.sourceUrl,
              localPath: candidate.localPath,
              vaultRelPath: candidate.vaultRelPath,
              sha256: candidate.sha256,
              bytes: candidate.bytes,
              taskId: evidence.taskId,
              packId: evidence.packId,
              noteRelPath: evidence.noteRelPath,
              distilledAt: evidence.distilledAt ?? stamp,
              dueDate: effectiveDueDate,
              hidden: true,
              claimId: 'credential',
              status: evidence.noteConflict
                ? 'video_distilled_conflict'
                : evidence.noteMissing
                  ? 'video_distilled_note_missing'
                  : 'video_distilled',
              linkedTaskStatus: null,
              completed: !evidence.noteMissing && !evidence.noteConflict,
              noteMissing: evidence.noteMissing,
              noteConflict: evidence.noteConflict,
              stamp
            });
            itemId = credential.id;
          }
          details.push(
            batchDetail(
              index,
              'skippedDistilled',
              kind,
              title,
              candidate.label,
              evidence.noteConflict
                ? 'distilled_note_conflict'
                : evidence.noteMissing
                  ? 'distilled_note_missing'
                  : 'already_distilled',
              evidence.noteConflict
                ? '成品笔记绑定存在冲突，请先修复 Vault 绑定后再录入'
                : evidence.noteMissing
                  ? '已蒸馏 · 笔记待找回'
                  : '该来源已蒸馏，不能重复录入',
              {
                itemId,
                sourceKey,
                ...(evidence.taskId ? { taskId: evidence.taskId } : {}),
                ...(evidence.noteRelPath ? { noteRelPath: evidence.noteRelPath } : {}),
                noteMissing: evidence.noteMissing,
                noteConflict: evidence.noteConflict
              }
            )
          );
          continue;
        }

        const activeTask = matchingTasks.find((task) => ACTIVE_TASK_STATUSES.has(task.status));
        const retryTask = matchingTasks.find((task) => RETRYABLE_TASK_STATUSES.has(task.status));
        const existingTaskId = activeTask?.id ?? retryTask?.id ?? null;

        if (existing) {
          if (!existing.hidden) {
            details.push(
              batchDetail(
                index,
                'skippedDuplicate',
                existing.kind,
                existing.title,
                candidate.label,
                'duplicate_item',
                '该来源已在案头清单中',
                {
                  itemId: existing.id,
                  sourceKey,
                  ...(existingTaskId ? { taskId: existingTaskId } : {})
                }
              )
            );
            continue;
          }
          existing.title = title || existing.title;
          existing.projectId = projectId;
          existing.sourceUrl = candidate.sourceUrl;
          existing.localPath = candidate.localPath;
          existing.vaultRelPath = candidate.vaultRelPath;
          existing.sha256 = candidate.sha256;
          existing.bytes = candidate.bytes;
          existing.dueDate = effectiveDueDate;
          existing.hidden = false;
          existing.sortOrder = items.reduce((max, entry) => Math.max(max, entry.sortOrder), -1) + 1;
          existing.updatedAt = stamp;
          if (activeTask) {
            applyTaskLink(existing, activeTask);
          } else if (retryTask) {
            applyTaskLink(existing, retryTask);
          } else {
            existing.status = 'video_waiting';
            existing.linkedTaskStatus = null;
          }
          details.push(
            batchDetail(
              index,
              'skippedDuplicate',
              existing.kind,
              existing.title,
              candidate.label,
              'restored_hidden_item',
              '已恢复之前隐藏的同来源条目',
              {
                itemId: existing.id,
                sourceKey,
                ...(existingTaskId ? { taskId: existingTaskId } : {})
              }
            )
          );
          continue;
        }

        const chosenTask = activeTask ?? retryTask;
        const outcome: DeskBatchOutcome = chosenTask ? 'linkedExisting' : 'added';
        const item = makeItem({
          kind,
          title,
          projectId,
          sourceKey,
          sourceUrl: candidate.sourceUrl,
          localPath: candidate.localPath,
          vaultRelPath: candidate.vaultRelPath,
          sha256: candidate.sha256,
          bytes: candidate.bytes,
          taskId: chosenTask?.id ?? null,
          packId: chosenTask?.packId ?? null,
          noteRelPath: null,
          distilledAt: null,
          dueDate: effectiveDueDate,
          hidden: false,
          claimId: null,
          status: chosenTask ? statusFromTask(chosenTask.status) : 'video_waiting',
          linkedTaskStatus: chosenTask?.status ?? null,
          completed: false,
          noteMissing: false,
          noteConflict: false,
          stamp
        });
        item.relativeDir = candidate.relativeDir ?? null;
        details.push(
          batchDetail(
            index,
            outcome,
            kind,
            title,
            candidate.label,
            outcome === 'linkedExisting'
              ? retryTask && !activeTask
                ? 'linked_retryable_task'
                : 'linked_active_task'
              : 'added',
            outcome === 'linkedExisting'
              ? retryTask && !activeTask
                ? '已关联未完成的同源任务，可重试蒸馏'
                : '已关联进行中的同源蒸馏任务'
              : '已添加到案头清单',
            {
              itemId: item.id,
              sourceKey,
              ...(chosenTask ? { taskId: chosenTask.id, retryable: !activeTask || undefined } : {})
            }
          )
        );
      }

      const requestedProjectName =
        typeof input.newProjectName === 'string' ? input.newProjectName.trim() : '';
      const eligible = details
        .filter(
          (detail) =>
            detail.itemId &&
            (detail.outcome === 'added' ||
              detail.outcome === 'linkedExisting' ||
              detail.reason === 'restored_hidden_item')
        )
        .map((detail) => items.find((item) => item.id === detail.itemId))
        .filter((item): item is StudyDeskItem => !!item);
      const videos = eligible.filter((item) => item.kind !== 'todo');
      if (!projectId && eligible.length && (requestedProjectName || videos.length > 3)) {
        const stamp = now();
        const name = requestedProjectName || localPicksRootName || '未命名项目';
        const project = normalizeProjectSeed({ id: nextProjectId(), name }, projects.length, stamp);
        projects.push(project);
        (requestedProjectName ? eligible : videos).forEach((item) => {
          item.projectId = project.id;
        });
      }
      return summarizeDetails(details);
    },

    async updateItem(input: DeskUpdateItemInput): Promise<DeskUpdateItemResult> {
      if (!isRecord(input)) return failure('INVALID_INPUT', '条目更新参数无效');
      if (Object.keys(input).some((key) => !UPDATE_ITEM_KEYS.has(key))) {
        return failure('INVALID_INPUT', '仅允许更新标题、项目、期限、排序或完成状态');
      }
      if (typeof input.id !== 'string' || !input.id.trim()) {
        return failure('INVALID_INPUT', '缺少有效的条目 ID');
      }
      const item = items.find((entry) => entry.id === input.id);
      if (!item) return failure('ITEM_NOT_FOUND', '条目不存在');

      let nextTitle: string | undefined;
      if (input.title !== undefined) {
        const checked = validateTitle(input.title);
        if (!checked.ok) return failure('VALIDATION_FAILED', checked.error);
        nextTitle = checked.value;
      }
      let nextProjectId: string | null | undefined;
      if (input.projectId !== undefined) {
        if (input.projectId === null || input.projectId === '') {
          nextProjectId = null;
        } else {
          if (typeof input.projectId !== 'string') {
            return failure('INVALID_INPUT', '项目 ID 格式无效');
          }
          const project = findProject(input.projectId.trim());
          if (!project) return failure('PROJECT_NOT_FOUND', '项目不存在');
          if (project.archivedAt !== null) return failure('PROJECT_ARCHIVED', '项目已归档');
          nextProjectId = project.id;
        }
      }
      let nextDueDate: string | null | undefined;
      if (input.dueDate !== undefined) {
        const parsed = validateOptionalDate(input.dueDate);
        if (!parsed.ok) return failure('VALIDATION_FAILED', parsed.error);
        nextDueDate = parsed.value ?? null;
      }
      if (
        input.sortOrder !== undefined &&
        (typeof input.sortOrder !== 'number' || !Number.isSafeInteger(input.sortOrder))
      ) {
        return failure('INVALID_INPUT', '排序值必须是安全整数');
      }
      if (input.todoDone !== undefined && typeof input.todoDone !== 'boolean') {
        return failure('INVALID_INPUT', 'todoDone 必须是布尔值');
      }
      if (input.todoDone !== undefined && item.kind !== 'todo') {
        return failure('VALIDATION_FAILED', '仅 Todo 条目支持勾选完成');
      }

      const stamp = now();
      if (nextTitle !== undefined) item.title = nextTitle;
      if (nextProjectId !== undefined) item.projectId = nextProjectId;
      if (nextDueDate !== undefined) item.dueDate = nextDueDate;
      if (input.sortOrder !== undefined) item.sortOrder = input.sortOrder;
      if (input.todoDone !== undefined) {
        item.todoDoneAt = input.todoDone ? (item.todoDoneAt ?? stamp) : null;
        item.status = input.todoDone ? 'todo_done' : 'todo_open';
        item.completed = input.todoDone;
      }
      item.updatedAt = stamp;
      return { ok: true, item: hydrateItem(item) };
    },

    async hideItem(itemId: string): Promise<DeskHideItemResult> {
      if (typeof itemId !== 'string' || !itemId.trim()) {
        return failure('INVALID_INPUT', '缺少有效的条目 ID');
      }
      const item = items.find((entry) => entry.id === itemId.trim());
      if (!item) return failure('ITEM_NOT_FOUND', '条目不存在');
      item.hidden = true;
      item.updatedAt = now();
      return { ok: true, itemId: item.id };
    },

    async saveProject(input: DeskSaveProjectInput): Promise<DeskSaveProjectResult> {
      if (!isRecord(input)) return failure('INVALID_INPUT', '项目参数无效');
      if (Object.keys(input).some((key) => !SAVE_PROJECT_KEYS.has(key))) {
        return failure('INVALID_INPUT', '项目包含不允许更新的字段');
      }
      if (typeof input.name !== 'string' || !input.name.trim()) {
        return failure('INVALID_INPUT', '项目名称不能为空');
      }
      const name = input.name.trim();
      if (hasControlCharacters(name)) return failure('INVALID_INPUT', '项目名称不能包含控制字符');
      if (charLength(name) > DESK_LIMITS.MAX_PROJECT_NAME_CHARS) {
        return failure('INVALID_INPUT', '项目名称过长');
      }
      let goal: string | null | undefined;
      if (input.goal !== undefined) {
        if (input.goal === null) goal = null;
        else if (typeof input.goal === 'string') {
          const trimmed = input.goal.trim();
          if (trimmed.includes('\0')) return failure('INVALID_INPUT', '项目目标包含非法字符');
          if (charLength(trimmed) > DESK_LIMITS.MAX_PROJECT_GOAL_CHARS) {
            return failure('INVALID_INPUT', '项目目标过长');
          }
          goal = trimmed || null;
        } else {
          return failure('INVALID_INPUT', '项目目标格式无效');
        }
      }
      if (
        input.color !== undefined &&
        (typeof input.color !== 'number' ||
          !Number.isInteger(input.color) ||
          input.color < 0 ||
          input.color > 4)
      ) {
        return failure('VALIDATION_FAILED', '项目颜色必须为 0-4 的整数');
      }
      const startDate = validateOptionalDate(input.startDate);
      if (!startDate.ok) return failure('VALIDATION_FAILED', startDate.error);
      const targetDate = validateOptionalDate(input.targetDate);
      if (!targetDate.ok) return failure('VALIDATION_FAILED', targetDate.error);
      if (
        input.sortOrder !== undefined &&
        (typeof input.sortOrder !== 'number' || !Number.isSafeInteger(input.sortOrder))
      ) {
        return failure('INVALID_INPUT', '排序值必须是安全整数');
      }

      const stamp = now();
      if (input.id !== undefined) {
        if (typeof input.id !== 'string' || !input.id.trim()) {
          return failure('INVALID_INPUT', '项目 ID 格式无效');
        }
        const existing = projects.find((project) => project.id === input.id);
        if (!existing) return failure('PROJECT_NOT_FOUND', '项目不存在');
        const nextStart = startDate.value === undefined ? existing.startDate : startDate.value;
        const nextTarget = targetDate.value === undefined ? existing.targetDate : targetDate.value;
        if (nextStart && nextTarget && nextStart > nextTarget) {
          return failure('VALIDATION_FAILED', '开始日期不能晚于目标日期');
        }
        existing.name = name;
        if (goal !== undefined) existing.goal = goal;
        if (input.color !== undefined)
          existing.color = normalizeProjectColor(input.color, existing.color);
        existing.startDate = nextStart;
        existing.targetDate = nextTarget;
        if (input.sortOrder !== undefined) existing.sortOrder = input.sortOrder;
        existing.updatedAt = stamp;
        return { ok: true, project: { ...existing } };
      }

      const nextStart = startDate.value ?? null;
      const nextTarget = targetDate.value ?? null;
      if (nextStart && nextTarget && nextStart > nextTarget) {
        return failure('VALIDATION_FAILED', '开始日期不能晚于目标日期');
      }
      const sortOrder =
        input.sortOrder ??
        projects.reduce((max, project) => Math.max(max, project.sortOrder), -1) + 1;
      const project: StudyProject = {
        id: nextProjectId(),
        name,
        goal: goal ?? null,
        color: normalizeProjectColor(input.color, 0),
        startDate: nextStart,
        targetDate: nextTarget,
        sortOrder,
        archivedAt: null,
        createdAt: stamp,
        updatedAt: stamp
      };
      projects.push(project);
      return { ok: true, project: { ...project } };
    },

    async archiveProject(projectId: string): Promise<DeskArchiveProjectResult> {
      if (typeof projectId !== 'string' || !projectId.trim()) {
        return failure('INVALID_INPUT', '缺少有效的项目 ID');
      }
      const project = projects.find((entry) => entry.id === projectId.trim());
      if (!project) return failure('PROJECT_NOT_FOUND', '项目不存在');
      if (project.archivedAt === null) {
        const stamp = now();
        project.archivedAt = stamp;
        project.updatedAt = stamp;
      }
      return { ok: true, project: { ...project } };
    },

    async startDistill(itemId: string): Promise<DeskStartDistillResult> {
      if (typeof itemId !== 'string' || !itemId.trim()) {
        return { ok: false, code: 'INVALID_INPUT', error: '缺少有效的条目 ID' };
      }
      const item = visibleItemById(itemId.trim());
      if (!item) return { ok: false, code: 'ITEM_NOT_FOUND', error: '条目不存在' };
      if (item.kind === 'todo') {
        return { ok: false, code: 'VALIDATION_FAILED', error: '仅视频条目支持蒸馏' };
      }
      const matchingTasks = item.sourceKey
        ? tasks.filter((task) => task.sourceKey === item.sourceKey)
        : [];
      const evidence = computeDistilledEvidence(item, matchingTasks);
      if (evidence.distilled) {
        return {
          ok: false,
          code: 'ALREADY_DISTILLED',
          error: '该内容已蒸馏，不能重复创建任务',
          itemId: item.id,
          ...(evidence.noteRelPath ? { noteRelPath: evidence.noteRelPath } : {}),
          noteMissing: evidence.noteMissing
        };
      }
      const activeTask =
        (item.taskId
          ? tasks.find((task) => task.id === item.taskId && ACTIVE_TASK_STATUSES.has(task.status))
          : undefined) ?? matchingTasks.find((task) => ACTIVE_TASK_STATUSES.has(task.status));
      if (activeTask) {
        applyTaskLink(item, activeTask);
        item.updatedAt = now();
        return {
          ok: true,
          itemId: item.id,
          taskId: activeTask.id,
          packId: activeTask.packId ?? null,
          reused: true
        };
      }
      const retryTask =
        (item.taskId
          ? tasks.find(
              (task) => task.id === item.taskId && RETRYABLE_TASK_STATUSES.has(task.status)
            )
          : undefined) ?? matchingTasks.find((task) => RETRYABLE_TASK_STATUSES.has(task.status));
      if (retryTask) {
        retryTask.status = 'queued';
        applyTaskLink(item, retryTask);
        item.updatedAt = now();
        startedDistillItems.push(item.id);
        return {
          ok: true,
          itemId: item.id,
          taskId: retryTask.id,
          packId: retryTask.packId ?? null,
          reused: true
        };
      }
      const task: InMemoryDeskTaskSeed = {
        id: nextTaskId(),
        sourceKey: item.sourceKey ?? `local:${item.id}`,
        status: 'queued',
        packId: null,
        title: item.title
      };
      tasks.push(task);
      applyTaskLink(item, task);
      item.updatedAt = now();
      startedDistillItems.push(item.id);
      return { ok: true, itemId: item.id, taskId: task.id, packId: null };
    },

    async moveItems(input) {
      const target = input.projectId ? findProject(input.projectId) : null;
      if (input.projectId && (!target || target.archivedAt))
        return failure('PROJECT_NOT_FOUND', '项目不存在或已归档');
      const selected = input.itemIds.map((id) => visibleItemById(id));
      if (!selected.length || selected.some((item) => !item))
        return failure('ITEM_NOT_FOUND', '条目不存在');
      selected.forEach((item) => {
        if (item) item.projectId = input.projectId;
      });
      return { ok: true, moved: selected.length };
    },
    async refreshTitle(input) {
      const item = visibleItemById(input.itemId);
      if (!item || item.kind !== 'web_video') return failure('ITEM_NOT_FOUND', '网页视频不存在');
      return { ok: true, queued: true };
    },
    async openSource(itemId: string): Promise<DeskActionHookResult> {
      if (typeof itemId !== 'string' || !itemId.trim()) {
        return { ok: false, code: 'INVALID_INPUT', error: '缺少有效的条目 ID' };
      }
      const item = visibleItemById(itemId.trim());
      if (!item) return { ok: false, code: 'ITEM_NOT_FOUND', error: '条目不存在' };
      if (item.kind === 'todo') {
        return { ok: false, code: 'VALIDATION_FAILED', error: '待办条目没有可打开的视频来源' };
      }
      openedSources.push(item.id);
      return { ok: true, itemId: item.id };
    },

    async openNote(itemId: string): Promise<DeskActionHookResult> {
      if (typeof itemId !== 'string' || !itemId.trim()) {
        return { ok: false, code: 'INVALID_INPUT', error: '缺少有效的条目 ID' };
      }
      const item = visibleItemById(itemId.trim());
      if (!item) return { ok: false, code: 'ITEM_NOT_FOUND', error: '条目不存在' };
      if (item.noteConflict || item.status === 'video_distilled_conflict') {
        return { ok: false, code: 'NOTE_CONFLICT', error: '成品笔记绑定存在冲突，请先修复' };
      }
      if (item.noteMissing || item.status === 'video_distilled_note_missing') {
        return { ok: false, code: 'NOTE_MISSING', error: '已蒸馏 · 笔记待找回' };
      }
      if (item.status !== 'video_distilled' || !item.noteRelPath) {
        return { ok: false, code: 'NO_NOTE', error: '尚未生成成品笔记' };
      }
      openedNotes.push(item.id);
      return { ok: true, itemId: item.id };
    },

    inspect(): InMemoryDeskHomeInspection {
      return {
        openedSources: [...openedSources],
        openedNotes: [...openedNotes],
        startedDistill: [...startedDistillItems]
      };
    }
  };
}
