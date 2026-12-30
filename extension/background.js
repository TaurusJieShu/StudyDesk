import { loadSettings } from './lib/settings.js';
import { apiRequest, describeApiError } from './lib/api.js';
import {
  captureTargetMatches,
  captionSnapshotMatches,
  isLikelyLessonPageUrl,
  normalizeLessonUrl,
  regionImageFresh,
  viewportFrozenMatches
} from './lib/session.js';
import {
  monitorPlaybackStatus,
  offscreenIdleDecision,
  recordingActivityStatus,
  restoreRecordingContext
} from './lib/recorderStatus.js';
import { countSealedSegments } from './lib/audioStore.js';
import { extractLessonMeta } from './lib/lessonMeta.js';
import {
  SEALED_STATUS,
  buildSealedArchiveEntry,
  mergeSealedArchive,
  normalizeSealedArchive,
  syncSealedArchive,
  updateSealedArchive
} from './lib/sealed.js';
import {
  FRAME_PREVIEW_HEIGHT,
  FRAME_PREVIEW_MAX,
  FRAME_PREVIEW_WIDTH,
  computeSignatureFromRgba,
  normalizeSensitivity,
  seekJumped,
  shouldCaptureFrame,
  thumbnailSizeFor
} from './lib/frameDiff.js';
import {
  PENDING_AUDIO_STORAGE_KEY,
  normalizePendingAudioSnapshot,
  pendingAudioBackgroundForSession,
  pendingAudioHasSessionBreakdown,
  pendingAudioRemainingForSession,
  pendingAudioStateFromOffscreen,
  pendingAudioStateFromRetry,
  pendingAudioUnackedForSession
} from './lib/pendingAudio.js';

const OFFSCREEN_URL = 'offscreen.html';
const AUTO_KEY = 'sd_auto_capture';
// P0-2: durable per-frame operation journal. Only genuinely in-flight frames
// are kept here; an entry is deleted only after its cardId is persisted.
const AUTO_FRAME_JOURNAL_KEY = 'sd_auto_frame_journal';
const AUTO_FRAME_JOURNAL_MAX = 4;
// P1 (round 2): hard byte budget for the in-flight frame journal so a few large
// screenshots can never fill chrome.storage.local or evict older unsettled rows.
const AUTO_FRAME_JOURNAL_BYTE_BUDGET = 4 * 1024 * 1024;
// P1-7: bound fully-promoted history without ever discarding unpromoted work.
const COMPLETED_PROMOTED_MAX = 12;
const LAST_REGION_KEY = 'sd_last_region';
const LAST_REGION_PREVIEW_KEY = 'sd_last_region_preview';
const LAST_RECORDING_KEY = 'sd_last_recording';
// P1-3: durable recording context so a service-worker restart never loses the
// owner/tab/clip-clock baseline while the offscreen recorder keeps running.
const RECORDING_CHECKPOINT_KEY = 'sd_recording_checkpoint';
const LAST_CAPTURE_KEY = 'sd_last_capture';
const AUTO_LABEL = 'web-auto-distill';
const AUTO_MIN_INTERVAL = 3;
const AUTO_MAX_INTERVAL = 120;
const AUTO_DEFAULT_INTERVAL = 6;
const VISIBLE_TAB_MIN_GAP_MS = 560;
const CAPTURE_TIMEOUT_MS = 30000;
// E05: must outlast the full WS 60s + binary fallback 60s upload chain so the
// offscreen document can finish persisting the recording.
const STOP_TIMEOUT_MS = 150000;
// P1-3: bound how long stop waits for an already-in-flight frame upload so a
// stuck capture can never hang the stop button.
const AUTO_STOP_DRAIN_TIMEOUT_MS = 6000;
// P1-3: explicit promote waits at most this long for an in-flight audio stop.
const AUTO_PROMOTE_AUDIO_WAIT_MS = 8000;
// Keep automatic retries polite when StudyDesk is offline while the user is
// still watching a new lesson; explicit settlement events/retry clicks are not
// throttled.
const SEALED_AUTO_PROMOTE_RETRY_MS = 30000;
const ROTATE_LESSON_TIMEOUT_MS = STOP_TIMEOUT_MS;
const OFFSCREEN_START_TIMEOUT_MS = 20000;
const COMMAND_CAPTURE_REGION = 'capture-region';
const COMMAND_TOGGLE_AUDIO_RECORD = 'toggle-audio-record';
const COMMAND_TOGGLE_AUTO_DISTILL = 'toggle-auto-distill';
const PLACEHOLDER_IMAGE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAbCAYAAAA6aQxyAAAAjklEQVR4AdXBsQ3DMBAEwdWBfShiV2rhofgrYAEsj8XIjg0HFkAKvpltP48LY4W30TqOagbCnDAnzAlzwpwwV7ipZrDSaJ07hLnCYqN1PtUMZilMMlrnFzWDmYQ58aCawWzCnHhIzWCFwiQ1g29G66xUWKxmsJIwV7hptM4/EeaEOWFOmBPmhLltP48LYy97Hhgr7pOSvQAAAABJRU5ErkJggg==';

let lastVisibleCaptureAt = 0;
let visibleCaptureChain = Promise.resolve();
let autoTimer = null;
let autoKeepAliveTimer = null;
let autoTickInFlight = false;
// P1-3: the running autoTick promise so handleAutoStop can drain an in-flight
// frame upload before sealing/promoting the session.
let inFlightAutoTickPromise = null;
// P0-6: navigation/lesson rotation is serialized on its own light queue so a
// hanging frame upload can never block A→B truncation.
let lessonRotationChain = Promise.resolve();
// P0-6/P1-3: every read-modify-write of autoState / completedSessions history /
// lastStoppedAutoSession runs through this single serial queue so late frames
// and audio settlements can never overwrite each other with stale snapshots.
let autoStateMutationChain = Promise.resolve();
let stoppingAutoSessionId = null;
let audioStopInFlightPromise = null;
// P1-2: the whole auto-stop pipeline (seal + audio stop + final promote) so an
// auto-archive triggered by a concurrent frame settlement cannot promote the
// stopping lesson before its trailing audio is attached.
let autoStopInFlightPromise = null;
let autoStopSelfPromote = false;
let autoPromoteRunning = false;
let autoPromoteRunPromise = null;
let autoPromoteDeferredAuto = false;
let sealedAutoPromoteRetryAt = 0;
let currentRecordingLabel = null;
let currentRecordingOwnerId = null;
let currentRecordingTabId = null;
let currentRecordingOperationId = null;
let currentRecordingLocalSessionId = null;
let currentRecordingAutoTrack = false;
let currentRecordingClockUnknown = false;
// P1-1: bumps on every recording start/stop so a delayed ROTATE response can
// never repopulate module-level recording state after the recorder finished.
let currentRecordingGeneration = 0;
// P0-6/P1-3: the current lesson's full cue list, cached so an SPA switch can
// still clip Lesson A's last slice with Lesson A's captions (the tab is
// already showing Lesson B by the time the switch is detected).
let currentRecordingCaptions = [];
let currentRecordingCaptionIntervals = [];
let currentRecordingCaptionsTruncated = false;
let currentRecordingCaptionTrackId = '';
let currentRecordingCaptionGeneration = 0;
let currentRecordingLessonUrl = '';
// E03/M09: clock of the slice currently being recorded (advanced on every roll).
let currentSegmentClock = null;
let segmentClockChain = Promise.resolve();
// P1-4: serialized offscreen document creation/disposal.
let documentLifecycleChain = Promise.resolve();
let pendingAudioSegments = { count: 0, lastError: null, updatedAt: null };
// P1-3: frame uploads live independently of the 6s stop drain so a success
// arriving anywhere inside the 30s request window can still merge into its
// original session.
const autoFrameUploadsBySession = new Map();
const autoSessionById = new Map();
let lastStoppedAutoSession = null;
let autoFrameUploadSequence = 0;
// P1-7: settlements whose storage write failed remain in memory (and in the
// durable journal) until a later write succeeds — never silently dropped.
const pendingFrameSettlements = new Map();
// P0-2: in-memory mirror of the durable journal plus its write queue.
let autoFrameJournal = [];
let autoFrameJournalLoaded = false;
let autoFrameJournalLoadPromise = null;
let autoFrameJournalChain = Promise.resolve();
let frameJournalReconcilePromise = null;
// P1 (round 3 #A/#D): replay-loop / auth backoff state.
// - confirmedFrameJournalCards: operationIds whose cardId is already verified
//   in autoState, so retries only need to delete the local journal row (never
//   re-POST the full screenshot).
// - gapRecordedFrameJournalOps: guard against double-counting an unreconciled
//   gap when deleting the journal row keeps failing.
const confirmedFrameJournalCards = new Map();
const gapRecordedFrameJournalOps = new Set();
const FRAME_JOURNAL_BACKOFF_BASE_MS = 2000;
const FRAME_JOURNAL_BACKOFF_MAX_MS = 60000;
let frameJournalNoProgressRounds = 0;
let frameJournalBackoffUntil = 0;
let frameJournalAuthBlockedToken = null;
// P0-6: a detached Lesson A audio upload may settle before the background has
// persisted the new Lesson B session. Hold it until the owning session exists.
const unmatchedAudioSettlements = new Map();
let commandBadgeTimer = null;

function newOwnerId() {
  const source = globalThis.crypto;
  if (source && typeof source.randomUUID === 'function') return `owner-${source.randomUUID()}`;
  return `owner-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

function newOperationId() {
  const source = globalThis.crypto;
  if (source && typeof source.randomUUID === 'function') return `op-${source.randomUUID()}`;
  return `op-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
}

/**
 * P0-1: the single external session string for one automatic lesson. It is
 * generated once per session (independent random key) and persisted with the
 * session snapshot, so audio sidecars, frame `autoDistill.sessionId`, promote
 * top-level and `autoCapture.sessionId` are ALWAYS the exact same string.
 * The numeric `sessionId` remains the local sequence for history addressing
 * only and is never sent as the external identity.
 */
export function newAutoCaptureSessionKey(localSessionId = null) {
  const local = Number(localSessionId);
  const source = globalThis.crypto;
  const suffix =
    source && typeof source.randomUUID === 'function'
      ? source.randomUUID().replace(/-/g, '').slice(0, 12)
      : `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  if (Number.isFinite(local) && local > 0) return `auto-${local}-${suffix}`;
  if (source && typeof source.randomUUID === 'function') {
    return `auto-0-${suffix}`;
  }
  return `auto-0-${suffix}`;
}

export function captureSessionKeyForEntry(entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (typeof entry.captureSessionId === 'string' && entry.captureSessionId.trim()) {
    return entry.captureSessionId.trim();
  }
  const sid = Number(entry.sessionId);
  return Number.isFinite(sid) ? `auto-${sid}` : '';
}

function captureSessionKeyForNumeric(state, sessionId) {
  const target = Number(sessionId);
  if (!Number.isFinite(target)) return '';
  if (state && Number(state.sessionId) === target) return captureSessionKeyForEntry(state);
  for (const list of [
    state && state.completedSessions,
    state && state.sealedSessions
  ]) {
    if (!Array.isArray(list)) continue;
    const found = list.find((entry) => Number(entry && entry.sessionId) === target);
    if (found) return captureSessionKeyForEntry(found);
  }
  return `auto-${target}`;
}

/** P0-1: numeric session attr for an audio result (localSessionId first). */
export function audioResultSessionId(result) {
  if (!result || typeof result !== 'object') return null;
  const local = autoSessionIdFromKey(result.localSessionId);
  if (local !== null) return local;
  return autoSessionIdFromKey(result.sessionId);
}

function newAutoFrameOperationId(sessionId, seq) {
  const source = globalThis.crypto;
  const suffix =
    source && typeof source.randomUUID === 'function'
      ? source.randomUUID()
      : `${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  return `ext-frame-${Number(sessionId) || 0}-${Number(seq) || 0}-${suffix}`;
}

// P0 (round 2): 4xx client rejections mean the server definitely did not write
// the card. Timeouts, disconnects, 5xx and ok:true without a cardId are
// UNKNOWN outcomes and must keep the operationId journal for reconciliation.
const CAPTURE_DEFINITE_REJECT_STATUSES = new Set([400, 401, 403, 413, 422]);

function classifyCaptureResponse(res) {
  if (!res || typeof res !== 'object') {
    return { kind: 'unknown', error: '截图响应无效：结果未知，已保留待对账重放' };
  }
  const json = res.json && typeof res.json === 'object' ? res.json : null;
  const cardId =
    json && typeof json.cardId === 'string' && json.cardId.trim() ? json.cardId.trim() : '';
  if (res.ok === true && cardId) {
    return {
      kind: 'confirmed',
      cardId,
      anchor: typeof json.anchor === 'string' && json.anchor ? json.anchor : null,
      idempotentReplay: json.idempotent_replay === true
    };
  }
  if (res.ok === false && CAPTURE_DEFINITE_REJECT_STATUSES.has(Number(res.status))) {
    return { kind: 'rejected', error: describeApiError(res) };
  }
  return {
    kind: 'unknown',
    error:
      res.ok === true
        ? '截图响应缺少 cardId：结果未知，已保留原 operationId 待对账重放'
        : describeApiError(res)
  };
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errText(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error;
  return error.message || String(error);
}

function nowIso() {
  return new Date().toISOString();
}

/**
 * #250: a video total duration is only trustworthy when it is a finite
 * POSITIVE number. Live streams / metadata-pending players report 0, NaN or
 * Infinity — never send a fake 0. Keep up to 2 decimals.
 */
export function normalizeVideoDurationSeconds(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return Math.round(numeric * 100) / 100;
}

/** #248: segment wall-clock milliseconds (non-negative finite integer). */
export function normalizeAudioDurationMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return Math.round(numeric);
}

/**
 * #250: read a session's own total video duration. An explicit
 * `videoDurationSeconds: null` means "unknown for this lesson" and must not
 * fall back to a legacy/stale field from another session.
 */
export function sessionVideoDurationSeconds(entry) {
  if (!entry || typeof entry !== 'object') return null;
  if (
    Object.prototype.hasOwnProperty.call(entry, 'videoDurationSeconds') &&
    entry.videoDurationSeconds !== undefined
  ) {
    return normalizeVideoDurationSeconds(entry.videoDurationSeconds);
  }
  return normalizeVideoDurationSeconds(entry.durationSeconds ?? entry.lastDurationSeconds);
}

function playbackRateFor(value) {
  const rate = Number(value);
  return Number.isFinite(rate) && rate > 0 ? Math.round(rate * 1000) / 1000 : null;
}

/**
 * #250: shared classifier for "unified one-click distill sync recording".
 * Explicit message flags win; legacy callers that only pass the auto sessionId
 * or the distill-audio label are recognized too (both produced by this
 * extension). Manual region/audio captures keep track='manual'.
 */
export function isWebDistillAudioRequest(message) {
  const source = message && typeof message === 'object' ? message : {};
  if (source.kind === 'web_distill') return true;
  if (source.track === 'distill') return true;
  if (source.audioOnly === true) return true;
  if (
    source.autoDistill === true ||
    (source.autoDistill && typeof source.autoDistill === 'object')
  ) {
    return true;
  }
  const rawSession = source.sessionId;
  if (
    typeof rawSession === 'string' &&
    /^auto-\d+(?:[-:][A-Za-z0-9._-]+)?$/.test(rawSession.trim())
  ) {
    return true;
  }
  const label = typeof source.label === 'string' ? source.label : '';
  return label.startsWith('distill-audio-');
}

function withTimeout(promise, timeoutMs, message) {
  let timer = null;
  const timeout = new Promise((resolve, reject) => {
    timer = setTimeout(() => reject(new Error(message)), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function dataUrlToBlob(dataUrl) {
  const text = String(dataUrl || '');
  const comma = text.indexOf(',');
  if (!text.startsWith('data:') || comma < 0) throw new Error('invalid data URL');
  const header = text.slice(5, comma);
  const mime = header.split(';')[0] || 'image/jpeg';
  const binary = globalThis.atob(text.slice(comma + 1));
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return new Blob([bytes], { type: mime });
}

async function blobToDataUrl(blob) {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return `data:${blob.type || 'image/jpeg'};base64,${globalThis.btoa(binary)}`;
}

/**
 * Turn a captured screenshot into a tiny 120x68 JPEG preview (4-8 KB) plus a
 * 16x9 luma signature for smart dedup. Degrades gracefully to nulls when
 * createImageBitmap / OffscreenCanvas are unavailable (e.g. test mocks).
 */
async function buildFramePreview(imageDataUrl) {
  try {
    if (
      typeof imageDataUrl !== 'string' ||
      !imageDataUrl.startsWith('data:image/') ||
      typeof globalThis.createImageBitmap !== 'function' ||
      typeof globalThis.OffscreenCanvas !== 'function'
    ) {
      return { thumbUrl: null, signature: null, width: null, height: null };
    }
    const bitmap = await globalThis.createImageBitmap(dataUrlToBlob(imageDataUrl));
    try {
      const actualWidth = Math.max(0, Math.round(Number(bitmap.width) || 0));
      const actualHeight = Math.max(0, Math.round(Number(bitmap.height) || 0));
      const size = thumbnailSizeFor(
        bitmap.width,
        bitmap.height,
        FRAME_PREVIEW_WIDTH,
        FRAME_PREVIEW_HEIGHT
      );
      const canvas = new globalThis.OffscreenCanvas(size.width, size.height);
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return { thumbUrl: null, signature: null, width: actualWidth, height: actualHeight };
      ctx.drawImage(bitmap, 0, 0, size.width, size.height);
      const pixels = ctx.getImageData(0, 0, size.width, size.height);
      const signature = computeSignatureFromRgba(pixels.data, size.width, size.height);
      let thumbUrl = null;
      if (typeof canvas.convertToBlob === 'function') {
        const thumbBlob = await canvas.convertToBlob({ type: 'image/jpeg', quality: 0.62 });
        if (thumbBlob && thumbBlob.size > 0) thumbUrl = await blobToDataUrl(thumbBlob);
      } else if (typeof canvas.toDataURL === 'function') {
        thumbUrl = canvas.toDataURL('image/jpeg', 0.62);
      }
      return { thumbUrl, signature, width: actualWidth, height: actualHeight };
    } finally {
      if (typeof bitmap.close === 'function') bitmap.close();
    }
  } catch {
    return { thumbUrl: null, signature: null, width: null, height: null };
  }
}

function compactPageInfo(info) {
  if (!info) return null;
  return {
    url: info.url || '',
    title: info.title || '',
    rawTitle: info.rawTitle || info.title || '',
    course: info.course || '',
    lessonTitle: info.lessonTitle || '',
    t: info.t ?? null,
    duration: normalizeVideoDurationSeconds(info.duration),
    paused: info.paused ?? null,
    playbackRate: info.playbackRate ?? null,
    videoWidth: info.videoWidth ?? null,
    videoHeight: info.videoHeight ?? null,
    videoCount: info.videoCount ?? 0,
    hasEmbeddedPlayer: info.hasEmbeddedPlayer === true,
    dpr: info.dpr ?? null,
    viewport: info.viewport ?? null,
    isFullscreen: !!info.isFullscreen,
    captionSummary: info.captionSummary ?? null
  };
}

function lessonMetaFromPageInfo(info, overrides = {}) {
  const source = info && typeof info === 'object' ? info : {};
  return extractLessonMeta({
    url: overrides.url || source.url || '',
    title: overrides.title || source.rawTitle || source.title || '',
    hints: overrides.hints || source.lessonHints || {}
  });
}

/**
 * P0-6: the complete lesson identity + caption payload for one recording
 * segment. `handleRecordStart` and the SPA lesson switch both build from this
 * helper so Lesson B can never inherit Lesson A's url/title/captions.
 */
export function lessonAudioIdentity(info) {
  const source = info && typeof info === 'object' ? info : {};
  const meta = lessonMetaFromPageInfo(source, { url: source.url || '' });
  const startedAtSeconds =
    typeof source.t === 'number' && Number.isFinite(source.t) ? source.t : null;
  const videoDurationSeconds = normalizeVideoDurationSeconds(
    source.videoDurationSeconds ?? source.durationSeconds ?? source.duration
  );
  const canonicalUrl = normalizeLessonUrl(source.url || '') || source.url || '';
  return {
    // P1-5: send the SAME canonical URL the extension uses for lesson identity
    // so the released v0.7.5 desktop groups cards/audio into one pack/task.
    url: canonicalUrl,
    title: meta.title || source.title || '',
    course: meta.course,
    lessonTitle: meta.lessonTitle,
    t: source.t ?? null,
    ...(startedAtSeconds !== null ? { startedAtSeconds } : {}),
    ...(videoDurationSeconds !== null
      ? { durationSeconds: videoDurationSeconds, videoDurationSeconds }
      : {}),
    captions: Array.isArray(source.captions) && source.captions.length ? source.captions : null,
    captionsTruncated: source.captionsTruncated === true,
    captionCoverageSeconds:
      typeof source.captionCoverageSeconds === 'number' ? source.captionCoverageSeconds : null,
    ...(Array.isArray(source.captionIntervals)
      ? { captionIntervals: source.captionIntervals }
      : {}),
    pageInfo: compactPageInfo(source)
  };
}

/** P1-3: order-preserving, de-duplicated cardId list concatenation. */
export function mergeCardIds(...lists) {
  const out = [];
  for (const list of lists) {
    const items = Array.isArray(list) ? list : list == null ? [] : [list];
    for (const item of items) {
      if (typeof item === 'string' && item && !out.includes(item)) out.push(item);
    }
  }
  return out;
}

export function audioCardIdsForEntry(entry) {
  const source = entry && typeof entry === 'object' ? entry : {};
  return mergeCardIds(source.audioCardIds, source.audioCardId ? [source.audioCardId] : []);
}

/**
 * P1-3: EVERY successfully uploaded audio segment cardId for one recording
 * result, in segment order. Multi-roll recordings must promote all of them,
 * never just the first/last card.
 */
export function collectAudioCardIds(result) {
  const out = [];
  if (result && Array.isArray(result.segments)) {
    const segments = [...result.segments].sort(
      (a, b) => (Number(a && a.segmentIndex) || 0) - (Number(b && b.segmentIndex) || 0)
    );
    for (const segment of segments) {
      if (!segment || segment.ok === false) continue;
      const cardId = typeof segment.cardId === 'string' ? segment.cardId : '';
      if (cardId && !out.includes(cardId)) out.push(cardId);
    }
  }
  const single = result && typeof result.cardId === 'string' ? result.cardId : '';
  if (single && !out.includes(single)) out.push(single);
  return out;
}

export function autoSessionIdFromKey(key) {
  if (typeof key === 'number' && Number.isFinite(key)) return key;
  if (typeof key !== 'string') return null;
  const trimmed = key.trim();
  if (!trimmed) return null;
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  // Accept both the legacy `auto-1` and the unified external
  // `auto-<local>-<random>` key (numeric local sequence stays addressable).
  const match = /^auto-(\d+)(?:[-:][A-Za-z0-9._-]+)?$/.exec(trimmed);
  return match ? Number(match[1]) : null;
}

/**
 * P1-3: read/write the durable recording context checkpoint. It stores the
 * owner, source tab, lesson identity, clip-clock baseline and generation —
 * never a token — so a SW cold start can rebuild everything except the exact
 * tail slice start (which is then marked explicitly unknown).
 */
async function readRecordingCheckpoint() {
  try {
    const stored = await chrome.storage.session
      ? await chrome.storage.session.get(RECORDING_CHECKPOINT_KEY)
      : await chrome.storage.local.get(RECORDING_CHECKPOINT_KEY);
    const raw = stored && stored[RECORDING_CHECKPOINT_KEY];
    return raw && typeof raw === 'object' ? raw : null;
  } catch {
    try {
      const stored = await chrome.storage.local.get(RECORDING_CHECKPOINT_KEY);
      const raw = stored && stored[RECORDING_CHECKPOINT_KEY];
      return raw && typeof raw === 'object' ? raw : null;
    } catch {
      return null;
    }
  }
}

async function writeRecordingCheckpoint(checkpoint) {
  const patch = { [RECORDING_CHECKPOINT_KEY]: checkpoint || null };
  if (chrome.storage && chrome.storage.session && chrome.storage.session.set) {
    try {
      await chrome.storage.session.set(patch);
      return true;
    } catch {
      /* fall back to local */
    }
  }
  try {
    await chrome.storage.local.set(patch);
    return true;
  } catch {
    return false;
  }
}

function recordingContextSnapshot(overrides = {}) {
  const clock = currentSegmentClock || {};
  return {
    v: 1,
    label: currentRecordingLabel || '',
    ownerId: currentRecordingOwnerId || '',
    tabId: Number(currentRecordingTabId) || null,
    operationId: currentRecordingOperationId || '',
    sessionId: typeof clock.sessionId === 'string' ? clock.sessionId : '',
    localSessionId: currentRecordingLocalSessionId ?? null,
    startedAtMs: Number(clock.startedAtMs) || 0,
    segmentStartedAtMs:
      Number(clock.segmentStartedAtMs) || Number(clock.startedAtMs) || 0,
    videoStartSeconds:
      typeof clock.videoStartSeconds === 'number' && Number.isFinite(clock.videoStartSeconds)
        ? clock.videoStartSeconds
        : null,
    playbackRate:
      typeof clock.playbackRate === 'number' && Number.isFinite(clock.playbackRate)
        ? clock.playbackRate
        : null,
    lessonUrl: currentRecordingLessonUrl || '',
    // P1-3/P1-7: tail-slice caption context survives a SW restart so the
    // final slice is still clipped to this lesson instead of an empty patch.
    captions: (Array.isArray(currentRecordingCaptions) ? currentRecordingCaptions : []).map((cue) =>
      cue && typeof cue === 'object' ? { ...cue } : cue
    ),
    captionIntervals: (
      Array.isArray(currentRecordingCaptionIntervals) ? currentRecordingCaptionIntervals : []
    ).map((interval) => (Array.isArray(interval) ? [interval[0], interval[1]] : interval)),
    captionsTruncated: currentRecordingCaptionsTruncated === true,
    captionTrackId: currentRecordingCaptionTrackId || '',
    captionGeneration:
      currentRecordingCaptionGeneration === null ||
      currentRecordingCaptionGeneration === undefined ||
      !Number.isFinite(Number(currentRecordingCaptionGeneration))
        ? null
        : Number(currentRecordingCaptionGeneration),
    autoTrack: currentRecordingAutoTrack === true,
    clockUnknown: currentRecordingClockUnknown === true,
    updatedAt: nowIso(),
    ...overrides
  };
}

async function saveRecordingContextCheckpoint(overrides = {}) {
  await writeRecordingCheckpoint(recordingContextSnapshot(overrides));
}

async function clearRecordingContextCheckpoint() {
  await writeRecordingCheckpoint(null);
}

/**
 * P1-3: rebuild the module-level recording context after a SW restart from
 * (a) the durable checkpoint and (b) the authoritative offscreen STATE. Both
 * must agree on owner/tab/session; otherwise nothing is adopted and the next
 * slice/stop reports the clock as explicitly unknown.
 */
async function restoreRecordingContextOnce() {
  if (currentRecordingOwnerId) return true;
  const checkpoint = await readRecordingCheckpoint();
  if (!checkpoint) return false;
  let state = null;
  try {
    const contexts = await getOffscreenContexts();
    if (!contexts.length) {
      await clearRecordingContextCheckpoint();
      return false;
    }
    state = await sendToOffscreen({ type: 'SD_OFFSCREEN_STATE' }, 4000);
  } catch {
    state = null;
  }
  const restored = restoreRecordingContext(checkpoint, state);
  if (!restored.ok || !restored.context) {
    if (state && state.active && state.active.ownerId && !checkpoint.ownerId) {
      return false;
    }
    currentRecordingClockUnknown = true;
    return false;
  }
  const ctx = restored.context;
  currentRecordingLabel = ctx.label || null;
  currentRecordingOwnerId = ctx.ownerId;
  currentRecordingTabId = ctx.tabId;
  currentRecordingOperationId = ctx.operationId;
  currentRecordingLocalSessionId =
    checkpoint.localSessionId !== undefined && checkpoint.localSessionId !== null
      ? Number(checkpoint.localSessionId)
      : null;
  currentRecordingAutoTrack = ctx.autoTrack === true;
  currentRecordingLessonUrl = normalizeLessonUrl(ctx.lessonUrl || '');
  currentRecordingCaptions = Array.isArray(checkpoint.captions)
    ? checkpoint.captions
        .filter((cue) => cue && typeof cue === 'object')
        .map((cue) => ({ ...cue }))
    : [];
  currentRecordingCaptionIntervals = Array.isArray(checkpoint.captionIntervals)
    ? checkpoint.captionIntervals
        .filter((interval) => Array.isArray(interval))
        .map((interval) => [interval[0], interval[1]])
    : [];
  currentRecordingCaptionsTruncated = checkpoint.captionsTruncated === true;
  currentRecordingCaptionTrackId =
    typeof checkpoint.captionTrackId === 'string' ? checkpoint.captionTrackId : '';
  currentRecordingCaptionGeneration =
    checkpoint.captionGeneration === null || checkpoint.captionGeneration === undefined
      ? null
      : Number.isFinite(Number(checkpoint.captionGeneration))
        ? Number(checkpoint.captionGeneration)
        : null;
  currentRecordingClockUnknown = restored.clockUnknown === true;
  currentSegmentClock = restored.clockUnknown
    ? null
    : {
        ownerId: ctx.ownerId,
        tabId: ctx.tabId,
        operationId: ctx.operationId,
        startedAtMs: ctx.segmentStartedAtMs || ctx.startedAtMs,
        segments: 0,
        videoStartSeconds: ctx.videoStartSeconds,
        playbackRate: ctx.playbackRate,
        sessionId: ctx.sessionId
      };
  return true;
}

/**
 * P0-6/P1-3: attribute audio cardIds (and idempotent operationIds) to the
 * lesson session that owns them across current, completed and sealed entries.
 * Prefers exact full captureSessionId match before falling back to the local
 * numeric sequence, so a restarted session can never steal another lesson's audio.
 */
export function mergeAudioCardIdsIntoAutoState(state, sessionKey, cardIds, operationIds = []) {
  if (!state || typeof state !== 'object') return null;
  const rawKey = typeof sessionKey === 'string' ? sessionKey.trim() : '';
  const isFullKey = /^auto-\d+[-:][A-Za-z0-9._-]+$/i.test(rawKey);
  const targetId = autoSessionIdFromKey(sessionKey);
  if (targetId === null && !isFullKey) return null;
  const incoming = mergeCardIds(cardIds);
  const incomingOps = mergeCardIds(operationIds);
  if (incoming.length === 0 && incomingOps.length === 0) return null;

  const isExact = (entry) =>
    !!entry &&
    typeof entry === 'object' &&
    isFullKey &&
    typeof entry.captureSessionId === 'string' &&
    entry.captureSessionId.trim() === rawKey;
  const isFallback = (entry) => {
    if (!entry || typeof entry !== 'object' || targetId === null) return false;
    if (Number(entry.sessionId) !== targetId) return false;
    if (isFullKey) {
      const entryFull =
        typeof entry.captureSessionId === 'string' ? entry.captureSessionId.trim() : '';
      if (/^auto-\d+[-:][A-Za-z0-9._-]+$/i.test(entryFull) && entryFull !== rawKey) return false;
    }
    return true;
  };
  const mergeIntoEntry = (entry) => {
    const prevAudioCardIds = audioCardIdsForEntry(entry);
    const audioCardIds = mergeCardIds(prevAudioCardIds, incoming);
    const prevOpIds = Array.isArray(entry.audioOperationIds)
      ? entry.audioOperationIds.filter((id) => typeof id === 'string' && id.trim())
      : [];
    const audioOperationIds = mergeCardIds(prevOpIds, incomingOps);
    return {
      entry: {
        ...entry,
        audioCardIds,
        audioCardId: audioCardIds[0] || entry.audioCardId || null,
        cardIds: mergeCardIds(entry.cardIds, audioCardIds),
        ...(audioOperationIds.length > 0 ? { audioOperationIds } : {})
      },
      addedCard: audioCardIds.length > prevAudioCardIds.length
    };
  };

  const completed = Array.isArray(state.completedSessions) ? state.completedSessions : [];
  const sealed = Array.isArray(state.sealedSessions) ? state.sealedSessions : [];
  const hasExact =
    isExact(state) || completed.some(isExact) || sealed.some(isExact);
  const matches = hasExact ? isExact : isFallback;

  let matchedAny = false;
  let next = state;
  let matchedCurrent = false;
  let matchedCompleted = false;
  let newlyAddedSealedEntry = null;

  if (matches(state)) {
    matchedAny = true;
    matchedCurrent = true;
    next = mergeIntoEntry(next).entry;
  }
  if (completed.length > 0) {
    let completedChanged = false;
    const nextCompleted = completed.map((entry) => {
      if (!matches(entry)) return entry;
      matchedAny = true;
      matchedCompleted = true;
      completedChanged = true;
      return mergeIntoEntry(entry).entry;
    });
    if (completedChanged) next = { ...next, completedSessions: nextCompleted };
  }
  if (sealed.length > 0) {
    let sealedChanged = false;
    const nextSealed = sealed.map((entry) => {
      if (!matches(entry)) return entry;
      matchedAny = true;
      sealedChanged = true;
      const merged = mergeIntoEntry(entry);
      if (merged.addedCard && !matchedCurrent && !matchedCompleted) {
        newlyAddedSealedEntry = merged.entry;
        return {
          ...merged.entry,
          archiveStatus: typeof SEALED_STATUS === 'object' ? SEALED_STATUS.PENDING : 'pending',
          archiveError: '检测到补传成功的录音，已保留会话用于合并归档',
          archiveAttemptedAt: nowIso()
        };
      }
      return merged.entry;
    });
    if (sealedChanged) next = { ...next, sealedSessions: nextSealed };
  }
  if (!matchedAny) return null;
  if (newlyAddedSealedEntry) {
    const nextCompleted = Array.isArray(next.completedSessions) ? [...next.completedSessions] : [];
    nextCompleted.push(newlyAddedSealedEntry);
    next = { ...next, completedSessions: nextCompleted };
  }
  return next;
}

function applyAudioResultToSessionEntry(entry, result, stillPending) {
  const incoming = collectAudioCardIds(result);
  const audioCardIds = mergeCardIds(audioCardIdsForEntry(entry), incoming);
  const failed =
    result && result.allSegmentsOk === false
      ? true
      : Array.isArray(result && result.segments)
        ? result.segments.some((segment) => segment && segment.ok === false)
        : false;
  const next = {
    ...entry,
    audioCardIds,
    audioCardId: audioCardIds[0] || entry.audioCardId || null,
    cardIds: mergeCardIds(entry.cardIds, audioCardIds),
    audioPending: stillPending === true,
    audioSettledAt: nowIso(),
    audioError:
      stillPending === true
        ? (result && (result.pendingError || result.error || result.segmentError)) ||
          entry.audioError ||
          null
        : failed
          ? (result && (result.error || result.segmentError)) || entry.audioError || null
          : null
  };
  if (
    result &&
    result.durationMs !== undefined &&
    result.durationMs !== null &&
    Number.isFinite(Number(result.durationMs))
  ) {
    next.audioDurationMs = Number(result.durationMs);
  }
  if (result && typeof result.anchor === 'string' && result.anchor) {
    next.audioAnchor = result.anchor;
  }
  return next;
}

/**
 * P0-6: write a detached upload settlement back to the exact lesson session
 * that produced it. Lesson A can finish while Lesson B is already recording,
 * so the lookup is always by sessionId and never by the current session.
 */
function findAutoSessionEntry(state, targetId) {
  if (!state || typeof state !== 'object') return null;
  const currentId = Number(state.sessionId);
  if (Number.isFinite(currentId) && currentId === targetId) {
    return { entry: state, location: 'current' };
  }
  const completed = Array.isArray(state.completedSessions) ? state.completedSessions : [];
  const completedIndex = completed.findIndex(
    (session) => Number(session && session.sessionId) === targetId
  );
  if (completedIndex >= 0) {
    return { entry: completed[completedIndex], location: 'completed', index: completedIndex };
  }
  const sealed = Array.isArray(state.sealedSessions) ? state.sealedSessions : [];
  const sealedIndex = sealed.findIndex(
    (session) => Number(session && session.sessionId) === targetId
  );
  if (sealedIndex >= 0) {
    return { entry: sealed[sealedIndex], location: 'sealed', index: sealedIndex };
  }
  const remembered = stoppedSessionFromState(state, targetId);
  if (remembered) return { entry: remembered, location: 'remembered' };
  return null;
}

export function settleAudioUploadIntoAutoState(state, sessionKey, result, stillPending = false) {
  if (!state || typeof state !== 'object' || !result || typeof result !== 'object') return null;
  const targetId = autoSessionIdFromKey(sessionKey);
  if (targetId === null) return null;
  const existing = findAutoSessionEntry(state, targetId);
  if (existing && existing.location === 'current') {
    return applyAudioResultToSessionEntry(state, result, stillPending);
  }
  if (existing) {
    const updated = applyAudioResultToSessionEntry(existing.entry, result, stillPending);
    if (existing.location === 'completed') {
      const nextCompleted = [...state.completedSessions];
      nextCompleted[existing.index] = updated;
      return { ...state, completedSessions: nextCompleted };
    }
    const completed = Array.isArray(state.completedSessions) ? [...state.completedSessions] : [];
    const index = completed.findIndex(
      (session) => Number(session && session.sessionId) === targetId
    );
    if (index >= 0) completed[index] = { ...completed[index], ...updated };
    else completed.push(updated);
    let next = { ...state, completedSessions: completed };
    if (existing.location === 'sealed') {
      next = {
        ...next,
        sealedSessions: updateSealedArchive(next.sealedSessions, [targetId], {
          archiveStatus: SEALED_STATUS.PENDING,
          archiveError: '检测到刚结算的录音，已保留会话用于补交',
          archiveAttemptedAt: nowIso()
        })
      };
    }
    return next;
  }
  // P1-1: never drop a session-tagged audio result (e.g. Lesson B's tail after
  // a delayed rotate). Upsert it as its own history entry instead of ever
  // falling back to whichever lesson happens to be current.
  const audioCardIds = collectAudioCardIds(result);
  if (audioCardIds.length === 0 && result.ok !== true) return null;
  const created = {
    sessionId: targetId,
    url: typeof result.url === 'string' ? result.url : '',
    lessonUrl: normalizeLessonUrl(result.url || ''),
    title: typeof result.title === 'string' ? result.title : '',
    course: typeof result.course === 'string' ? result.course : '',
    lessonTitle: typeof result.lessonTitle === 'string' ? result.lessonTitle : '',
    startedAt: result.startedAt || null,
    stoppedAt: result.at || nowIso(),
    capturedFrames: 0,
    skippedDuplicates: 0,
    failedFrames: 0,
    pendingFrameUploads: 0,
    pendingFrameCount: 0,
    withAudio: true,
    audioPending: stillPending === true,
    audioCardId: audioCardIds[0] || null,
    audioCardIds,
    audioAnchor: null,
    audioDurationMs: null,
    cardIds: audioCardIds,
    recentThumbs: [],
    audioError: null
  };
  const updated = applyAudioResultToSessionEntry(created, result, stillPending);
  const completed = Array.isArray(state.completedSessions) ? [...state.completedSessions] : [];
  const index = completed.findIndex((session) => Number(session && session.sessionId) === targetId);
  if (index >= 0) completed[index] = { ...completed[index], ...updated };
  else completed.push(updated);
  return { ...state, completedSessions: completed };
}

/**
 * P1-3: only accept an uploaded frame's cardId when it belongs to the current
 * session, an already-stopped session kept for late confirmation, or a sealed
 * history session. Clearing `stoppingAutoSessionId` after the 6s drain must
 * never discard a frame that is still inside its 30s upload window.
 */
export function autoTickResultAcceptable(latest, sessionId, stoppingSessionId) {
  if (!latest || typeof latest !== 'object') return false;
  const targetId = Number(sessionId);
  if (!Number.isFinite(targetId)) return false;
  if (Number(latest.sessionId) === targetId) {
    return (
      latest.active === true ||
      !!latest.stoppedAt ||
      Number(latest.pendingFrameUploads) > 0 ||
      Number(latest.pendingFrameCount) > 0 ||
      (stoppingSessionId !== null &&
        stoppingSessionId !== undefined &&
        Number(stoppingSessionId) === targetId)
    );
  }
  if (
    Array.isArray(latest.completedSessions) &&
    latest.completedSessions.some((session) => Number(session && session.sessionId) === targetId)
  ) {
    return true;
  }
  if (
    Array.isArray(latest.sealedSessions) &&
    latest.sealedSessions.some((session) => Number(session && session.sessionId) === targetId)
  ) {
    return true;
  }
  return !!(lastStoppedAutoSession && Number(lastStoppedAutoSession.sessionId) === targetId);
}

function rememberAutoSession(state, options = {}) {
  const key = autoSessionIdFromKey(state && state.sessionId);
  if (key === null) return null;
  const snapshot = autoSessionSnapshot(
    state,
    options.stoppedAt || (state && state.stoppedAt) || null
  );
  snapshot.active = !!(state && state.active === true);
  snapshot.pendingFrameUploads = Math.max(
    0,
    Number(state && state.pendingFrameUploads) || 0,
    Number(state && state.pendingFrameCount) || 0
  );
  snapshot.pendingFrameCount = snapshot.pendingFrameUploads;
  autoSessionById.set(key, snapshot);
  if (
    options.stopped === true ||
    (lastStoppedAutoSession && Number(lastStoppedAutoSession.sessionId) === key)
  ) {
    lastStoppedAutoSession = snapshot;
  }
  return snapshot;
}

function autoFrameUploadMap(sessionId, create = false) {
  const key = Number(sessionId);
  if (!Number.isFinite(key)) return null;
  let uploads = autoFrameUploadsBySession.get(key);
  if (!uploads && create) {
    uploads = new Map();
    autoFrameUploadsBySession.set(key, uploads);
  }
  return uploads || null;
}

export function pendingAutoFrameUploadCount(sessionId, excludeUploadId = null) {
  const uploads = autoFrameUploadMap(sessionId, false);
  if (!uploads) return 0;
  let count = 0;
  for (const upload of uploads.values()) {
    if (!upload.settled && upload.uploadId !== excludeUploadId) count += 1;
  }
  return count;
}

function effectivePendingFrameCount(sessionId, options = {}) {
  const key = Number(sessionId);
  if (!Number.isFinite(key)) return 0;
  const excludeUploadId = options.excludeUploadId || null;
  const excludeOperationId = options.excludeOperationId || null;
  const operations = new Set();
  let unjournaledLive = 0;
  const uploads = autoFrameUploadsBySession.get(key);
  if (uploads) {
    for (const upload of uploads.values()) {
      if (upload.settled) continue;
      if (excludeUploadId && upload.uploadId === excludeUploadId) continue;
      if (upload.operationId) {
        if (excludeOperationId && upload.operationId === excludeOperationId) continue;
        operations.add(upload.operationId);
      } else {
        unjournaledLive += 1;
      }
    }
  }
  for (const entry of autoFrameJournal) {
    if (Number(entry.sessionId) !== key) continue;
    if (excludeOperationId && entry.operationId === excludeOperationId) continue;
    operations.add(entry.operationId);
  }
  return operations.size + unjournaledLive;
}

function registerAutoFrameUpload(sessionId, seq) {
  const key = Number(sessionId);
  if (!Number.isFinite(key)) return null;
  let resolveCompletion = null;
  const promise = new Promise((resolve) => {
    resolveCompletion = resolve;
  });
  autoFrameUploadSequence += 1;
  const record = {
    uploadId: `auto-frame-${key}-${Date.now()}-${autoFrameUploadSequence}`,
    sessionId: key,
    seq,
    operationId: null,
    promise,
    settled: false,
    startedAt: Date.now(),
    settledAt: null,
    resolveCompletion
  };
  autoFrameUploadMap(key, true).set(record.uploadId, record);
  return record;
}

function settleAutoFrameUpload(record) {
  if (!record || record.settled) return;
  record.settled = true;
  record.settledAt = Date.now();
  const uploads = autoFrameUploadMap(record.sessionId, false);
  if (uploads) {
    uploads.delete(record.uploadId);
    if (uploads.size === 0) autoFrameUploadsBySession.delete(Number(record.sessionId));
  }
  try {
    record.resolveCompletion(record);
  } catch {
    /* the registry promise is observational */
  }
}

function isFrameOperationLive(operationId) {
  if (!operationId) return false;
  for (const uploads of autoFrameUploadsBySession.values()) {
    for (const upload of uploads.values()) {
      if (!upload.settled && upload.operationId === operationId) return true;
    }
  }
  return false;
}

function stoppedSessionFromState(state, sessionId) {
  const key = Number(sessionId);
  const remembered = autoSessionById.get(key);
  if (remembered) return { ...remembered };
  if (lastStoppedAutoSession && Number(lastStoppedAutoSession.sessionId) === key) {
    return { ...lastStoppedAutoSession };
  }
  if (!state || Number(state.sessionId) !== key) return null;
  return autoSessionSnapshot(state, state.stoppedAt || nowIso());
}

async function savePendingAudioSegments(next) {
  const snapshot = normalizePendingAudioSnapshot(next);
  pendingAudioSegments = snapshot;
  try {
    await chrome.storage.local.set({ [PENDING_AUDIO_STORAGE_KEY]: snapshot });
  } catch {
    /* storage is best-effort for retry status */
  }
  return snapshot;
}

async function loadPendingAudioSegments() {
  try {
    const stored = await chrome.storage.local.get(PENDING_AUDIO_STORAGE_KEY);
    const snapshot = normalizePendingAudioSnapshot(stored[PENDING_AUDIO_STORAGE_KEY]);
    if (snapshot.count > 0 || snapshot.lastError) pendingAudioSegments = snapshot;
  } catch {
    /* keep in-memory state */
  }
  return pendingAudioSegments;
}

async function syncPendingAudioFromOffscreenState(state, now = new Date()) {
  const next = pendingAudioStateFromOffscreen(state, pendingAudioSegments, now);
  return await savePendingAudioSegments(next);
}

async function refreshPendingAudioSegments() {
  const before = normalizePendingAudioSnapshot(pendingAudioSegments);
  let contexts = await getOffscreenContexts();
  if (!contexts.length) {
    const recovered = await recoverPendingAudioFromDurable();
    if (recovered) return recovered;
    contexts = await getOffscreenContexts();
  }
  if (!contexts.length) {
    const durable = await currentDurableAudioCount();
    if (durable > 0) {
      // P1-4: the sealed blobs are durable in IndexedDB; the offscreen
      // document is merely unreachable right now. Never declare them lost.
      return await savePendingAudioSegments({
        ...before,
        count: Math.max(before.count, durable),
        lastError:
          before.lastError ||
          '待上传录音已保存在扩展本地存储，后台录音文档未响应：请稍后点击「立即重传」',
        updatedAt: nowIso()
      });
    }
    const hadPending = before.count > 0 || !!before.lastError;
    if (hadPending) {
      await markPendingAudioLostInAutoState(
        '后台录音文档已关闭，待重传的录音分片缓存已丢失：无法继续补传，请在 StudyDesk 本地库核对已落盘部分'
      );
      return await savePendingAudioSegments({
        count: 0,
        lastError: null,
        updatedAt: nowIso()
      });
    }
    let state = null;
    try {
      state = await readAutoState();
    } catch {
      state = null;
    }
    if (stateHasAudioPending(state)) {
      await markPendingAudioLostInAutoState(
        '后台录音文档已关闭，待补传的录音分片缓存已丢失：无法继续补传，请在 StudyDesk 本地库核对已落盘部分'
      );
    }
    return pendingAudioSegments;
  }
  try {
    const state = await sendToOffscreen({ type: 'SD_OFFSCREEN_STATE' }, 4000);
    return await syncPendingAudioFromOffscreenState(state);
  } catch {
    return pendingAudioSegments;
  }
}

/**
 * P1-4: after a browser/service-worker restart the offscreen document is
 * gone, but its sealed blobs live in extension IndexedDB. Spin up a fresh
 * offscreen document exactly once and sync its restored queue before ever
 * considering the audio "lost".
 */
async function recoverPendingAudioFromDurable() {
  let durable = 0;
  try {
    durable = await countSealedSegments();
  } catch {
    durable = 0;
  }
  if (durable <= 0) return null;
  try {
    await ensureOffscreen();
    const state = await sendToOffscreen({ type: 'SD_OFFSCREEN_STATE' }, 4000);
    if (state && state.ok) return await syncPendingAudioFromOffscreenState(state);
  } catch {
    /* keep existing pending summary; never claim loss without proof */
  }
  return null;
}

async function currentDurableAudioCount() {
  try {
    return await countSealedSegments();
  } catch {
    return 0;
  }
}

async function getActiveTabId() {
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tabs && tabs[0] ? tabs[0].id : null;
  } catch {
    return null;
  }
}

async function getOffscreenContexts() {
  try {
    return await chrome.runtime.getContexts({ contextTypes: ['OFFSCREEN_DOCUMENT'] });
  } catch {
    return [];
  }
}

async function sendToOffscreen(payload, timeoutMs = 8000) {
  const message = { ...payload, target: 'offscreen' };
  const response = await withTimeout(
    chrome.runtime.sendMessage(message),
    timeoutMs,
    `offscreen 响应超时（${timeoutMs}ms）`
  );
  return response || { ok: false, error: 'offscreen 无响应' };
}

// P1-4: create and close share one serial queue so an in-flight start can
// never race an idle-close (or two concurrent starts both create a document).
function enqueueDocumentLifecycle(run) {
  const next = documentLifecycleChain.then(run, run);
  documentLifecycleChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function ensureOffscreen() {
  // P1-4: serialize every create/close so two concurrent starts cannot both
  // create (or one close) the shared offscreen document mid-start.
  const run = async () => {
    const existing = await getOffscreenContexts();
    if (existing.length) {
      let pong = null;
      try {
        pong = await sendToOffscreen({ type: 'SD_OFFSCREEN_PING' }, 1500);
      } catch {
        pong = null;
      }
      if (pong && pong.ok) return { created: false };
      // P1-4: PING timeout is "state unknown", not proof of an idle document.
      // Never tear down a document that may still hold an in-flight upload or
      // a pending audio backlog — retry once, then reuse it and let the
      // offscreen own-lifecycle decide.
      try {
        const retry = await sendToOffscreen({ type: 'SD_OFFSCREEN_STATE' }, 4000);
        if (retry && retry.ok) return { created: false };
      } catch {
        /* unknown; do NOT close */
      }
      return { created: false, unknown: true };
    }
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['USER_MEDIA'],
      justification:
        '在后台录制当前标签页音频，并用 AudioContext 恢复本地扬声器回放，避免录音时静音。'
    });
    for (let attempt = 0; attempt < 25; attempt += 1) {
      await sleep(100);
      try {
        const pong = await sendToOffscreen({ type: 'SD_OFFSCREEN_PING' }, 1200);
        if (pong && pong.ok) return { created: true };
      } catch {
        /* keep waiting for the offscreen document */
      }
    }
    throw new Error('offscreen 文档未响应，无法开始录音');
  };
  return enqueueDocumentLifecycle(run);
}

/** E04/E05: only close the shared offscreen document when it is truly idle. */
async function closeOffscreenIfIdle() {
  await enqueueDocumentLifecycle(async () => {
    try {
      const contexts = await getOffscreenContexts();
      if (!contexts.length) return;
      let state = null;
      let timedOut = false;
      try {
        state = await withTimeout(
          chrome.runtime.sendMessage({ type: 'SD_OFFSCREEN_STATE', target: 'offscreen' }),
          2500,
          null
        );
      } catch {
        state = null;
      }
      if (!state) timedOut = true;
      try {
        const durable = await countSealedSegments();
        if (durable > 0 && state && typeof state === 'object') {
          state = {
            ...state,
            durableAudioCount: Math.max(Number(state.durableAudioCount) || 0, durable)
          };
        }
      } catch {
        /* durable count is best-effort */
      }
      // P1-4: only an explicit idle STATE may close the document. A STATE
      // timeout ("状态未知") or any pending upload/backlog keeps it alive so a
      // slow pending audio upload is never destroyed.
      if (offscreenIdleDecision(state, { timedOut }) !== 'close') return;
      await chrome.offscreen.closeDocument();
    } catch {
      /* ignore */
    }
  });
}

async function sendTabMessage(tabId, message, timeoutMs = 8000) {
  return await withTimeout(
    chrome.tabs.sendMessage(tabId, message),
    timeoutMs,
    `页面响应超时（${timeoutMs}ms）`
  );
}

async function pingContent(tabId) {
  try {
    const res = await sendTabMessage(tabId, { type: 'SD_CONTENT_PING' }, 1500);
    return !!(res && res.ok);
  } catch {
    return false;
  }
}

async function ensureContentScript(tabId) {
  if (await pingContent(tabId)) return { injected: false };
  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['lib/lessonMetaCore.js', 'content.js']
    });
  } catch (error) {
    throw new Error(`无法在当前页面注入脚本：${errText(error)}`);
  }
  for (let attempt = 0; attempt < 12; attempt += 1) {
    await sleep(100);
    if (await pingContent(tabId)) return { injected: true };
  }
  throw new Error('页面脚本注入后未响应（可能是不支持脚本的页面）');
}

async function getPageInfo(tabId, options = {}) {
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    tab = null;
  }
  const fallback = {
    url: (tab && tab.url) || '',
    title: (tab && tab.title) || '',
    rawTitle: (tab && tab.title) || '',
    course: '',
    lessonTitle: '',
    lessonMeta: null,
    lessonHints: {},
    t: null,
    duration: null,
    paused: null,
    playbackRate: null,
    videoWidth: null,
    videoHeight: null,
    videoCount: 0,
    hasVideo: false,
    hasEmbeddedPlayer: false,
    dpr: null,
    viewport: null,
    isFullscreen: false,
    textTracks: [],
    captionSummary: null,
    injectable: false
  };
  let merged = fallback;
  try {
    await ensureContentScript(tabId);
    const res = await sendTabMessage(
      tabId,
      {
        type: 'SD_CONTENT_PAGE_INFO',
        warmCaptions: options.warmCaptions === true,
        includeCaptions: options.includeCaptions === true
      },
      6000
    );
    if (res && res.ok && res.info) merged = { ...fallback, ...res.info, injectable: true };
  } catch {
    /* fall back to tab metadata */
  }
  const meta = lessonMetaFromPageInfo(merged);
  return {
    ...merged,
    title: meta.title || merged.title,
    rawTitle: merged.rawTitle || merged.title || '',
    course: meta.course,
    lessonTitle: meta.lessonTitle,
    lessonMeta: meta
  };
}

function captureVisibleTabRateLimited(windowId, options = {}, beforeCapture = null) {
  const run = async () => {
    const gap = Math.max(0, VISIBLE_TAB_MIN_GAP_MS - (Date.now() - lastVisibleCaptureAt));
    if (gap > 0) await sleep(gap);
    if (typeof beforeCapture === 'function') {
      const allowed = await beforeCapture();
      if (!allowed) return null;
    }
    lastVisibleCaptureAt = Date.now();
    try {
      return await chrome.tabs.captureVisibleTab(windowId, options);
    } catch (error) {
      if (/MAX_CAPTURE_VISIBLE_TAB_CALLS_PER_SECOND/i.test(errText(error))) {
        await sleep(1100);
        // P1-6: a rate-limit retry is a NEW attempt. Re-verify the fixed
        // tab/window/lesson identity (and refresh capturedAt) before capturing;
        // a page switch during the backoff must never hand the wrong pixels
        // back to the original content script.
        if (typeof beforeCapture === 'function') {
          const allowed = await beforeCapture();
          if (!allowed) return null;
        }
        lastVisibleCaptureAt = Date.now();
        return await chrome.tabs.captureVisibleTab(windowId, options);
      }
      throw error;
    }
  };
  const next = visibleCaptureChain.then(run, run);
  visibleCaptureChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

async function pickRecordingImage(tabId, pageInfo) {
  try {
    const stored = await chrome.storage.local.get(LAST_REGION_KEY);
    const region = stored[LAST_REGION_KEY];
    // E02: reuse a cached screenshot only for the SAME tab + SAME canonical
    // lesson URL and only when fresh (<= 5 min). Never match by origin alone.
    if (
      regionImageFresh({
        entry: region,
        tabId,
        pageUrl: (pageInfo && pageInfo.url) || ''
      })
    ) {
      return {
        image: region.image,
        source: 'last-region',
        rect: region.rect || null,
        t: region.t ?? (pageInfo ? pageInfo.t : null)
      };
    }
  } catch {
    /* ignore storage errors */
  }
  try {
    const expected = {
      tabId,
      lessonUrl: (pageInfo && pageInfo.url) || ''
    };
    let tab = await chrome.tabs.get(tabId);
    if (!tab || !tab.active || !/^https?:/i.test(tab.url || '')) throw new Error('tab inactive');
    expected.windowId = tab.windowId;
    const stillSame = async () => {
      try {
        const latest = await chrome.tabs.get(tabId);
        if (!captureTargetMatches(expected, latest)) return false;
        const probe = await getPageInfo(tabId, { warmCaptions: false });
        if (
          expected.lessonUrl &&
          probe &&
          probe.injectable !== false &&
          normalizeLessonUrl(probe.url || '') !== normalizeLessonUrl(expected.lessonUrl)
        ) {
          return false;
        }
        return true;
      } catch {
        return false;
      }
    };
    // P1-6: manual recording companion image shares the same pre/post
    // verification as auto frames and manual crops.
    if (!(await stillSame())) throw new Error('page changed before capture');
    const dataUrl = await captureVisibleTabRateLimited(
      tab.windowId,
      { format: 'jpeg', quality: 82 },
      stillSame
    );
    if (dataUrl && !(await stillSame())) throw new Error('page changed after capture');
    if (typeof dataUrl === 'string' && dataUrl.startsWith('data:image/')) {
      return {
        image: dataUrl,
        source: 'visible-tab',
        rect: null,
        t: pageInfo ? pageInfo.t : null
      };
    }
  } catch {
    /* ignore capture errors and fall through to placeholder */
  }
  return {
    image: PLACEHOLDER_IMAGE,
    source: 'placeholder',
    rect: null,
    t: pageInfo ? pageInfo.t : null
  };
}

async function refreshBadge() {
  try {
    const contexts = await getOffscreenContexts();
    if (contexts.length) {
      let state = null;
      try {
        state = await sendToOffscreen({ type: 'SD_OFFSCREEN_STATE' }, 2500);
      } catch {
        state = null;
      }
      const active = state && state.active ? state.active : null;
      const activity = recordingActivityStatus({
        recorderState: active && active.recorderState,
        trackReadyState: active && active.trackReadyState,
        interruptedAt: active && active.interruptedAt,
        restartError: active && active.restartError,
        finishing: !!(active && active.uploading)
      });
      if ((state && state.starting) || activity.recording || activity.state === 'stopping') {
        await chrome.action.setBadgeBackgroundColor({ color: '#a83b0e' });
        await chrome.action.setBadgeText({ text: 'REC' });
        return;
      }
    }
    const stored = await chrome.storage.local.get(AUTO_KEY);
    const auto = stored[AUTO_KEY];
    if (auto && auto.active) {
      await chrome.action.setBadgeBackgroundColor({ color: '#1f6f5c' });
      await chrome.action.setBadgeText({
        text: String(Math.max(1, Math.min(999, Number(auto.capturedFrames) || 0)))
      });
      return;
    }
    await chrome.action.setBadgeText({ text: '' });
  } catch {
    /* badge is best-effort */
  }
}

function clampInterval(value) {
  const numeric = Number(value);
  if (!Number.isFinite(numeric)) return AUTO_DEFAULT_INTERVAL;
  return Math.max(AUTO_MIN_INTERVAL, Math.min(AUTO_MAX_INTERVAL, Math.round(numeric)));
}

async function readAutoState() {
  const stored = await chrome.storage.local.get(AUTO_KEY);
  const state = stored && stored[AUTO_KEY];
  if (!state || typeof state !== 'object') return null;
  return syncSealedArchiveInState({
    ...state,
    sealedSessions: normalizeSealedArchive(state.sealedSessions)
  });
}

function sealedArchiveSourcesFromState(state) {
  const sources = [];
  for (const session of Array.isArray(state && state.completedSessions)
    ? state.completedSessions
    : []) {
    if (session && typeof session === 'object') sources.push(session);
  }
  return sources;
}

/**
 * Keep the persisted "recently sealed sessions" archive in lockstep with
 * `completedSessions` (late frame/audio settlements included) and migrate any
 * pre-archive history entries so an orphaned Lesson A is immediately visible
 * in Popup and can be re-submitted with one click.
 */
function syncSealedArchiveInState(state) {
  if (!state || typeof state !== 'object') return state;
  const defaultStatus = state.autoPromote === false ? SEALED_STATUS.READY : SEALED_STATUS.PENDING;
  let list = normalizeSealedArchive(state.sealedSessions);
  let changed = false;
  const fromCompleted = syncSealedArchive(list, sealedArchiveSourcesFromState(state), {
    addMissing: true,
    defaultStatus
  });
  if (fromCompleted.changed) {
    list = fromCompleted.list;
    changed = true;
  }
  if (state.active === false && state.stoppedAt && list.length > 0) {
    const currentSnapshot = autoSessionSnapshot(state, state.stoppedAt);
    if (hasSealedMaterial(currentSnapshot)) {
      const fromCurrent = syncSealedArchive(list, [currentSnapshot], { addMissing: false });
      if (fromCurrent.changed) {
        list = fromCurrent.list;
        changed = true;
      }
    }
  }
  if (JSON.stringify(list) !== JSON.stringify(state.sealedSessions)) changed = true;
  return changed ? { ...state, sealedSessions: list } : state;
}

function stripAutoStatePreviews(state) {
  if (!state || typeof state !== 'object') return state;
  const stripSession = (session) =>
    session && typeof session === 'object' ? { ...session, recentThumbs: [] } : session;
  return {
    ...state,
    recentThumbs: [],
    ...(Array.isArray(state.completedSessions)
      ? { completedSessions: state.completedSessions.map(stripSession) }
      : {}),
    ...(Array.isArray(state.sealedSessions)
      ? { sealedSessions: state.sealedSessions.map(stripSession) }
      : {})
  };
}

function hasAnyStateThumbs(state) {
  if (!state || typeof state !== 'object') return false;
  return (
    (Array.isArray(state.recentThumbs) && state.recentThumbs.length > 0) ||
    (Array.isArray(state.completedSessions) &&
      state.completedSessions.some(
        (session) => Array.isArray(session && session.recentThumbs) && session.recentThumbs.length
      )) ||
    (Array.isArray(state.sealedSessions) &&
      state.sealedSessions.some(
        (session) => Array.isArray(session && session.recentThumbs) && session.recentThumbs.length
      ))
  );
}

export function sessionMaterialFingerprint(session) {
  if (!session || typeof session !== 'object') return '';
  const cardIds = Array.isArray(session.cardIds)
    ? [...new Set(session.cardIds.filter((id) => typeof id === 'string' && id))].sort()
    : [];
  const audioCardIds = [...new Set(audioCardIdsForEntry(session))].sort();
  return JSON.stringify({
    cardIds,
    audioCardIds,
    capturedFrames: Number(session.capturedFrames) || 0
  });
}

function pruneCompletedSessions(state) {
  if (!state || typeof state !== 'object') return state;
  const knownSessions = new Set();
  const remember = (value) => {
    const id = Number(value);
    if (Number.isFinite(id)) knownSessions.add(String(id));
  };
  remember(state.sessionId);
  for (const session of Array.isArray(state.completedSessions) ? state.completedSessions : []) {
    remember(session && session.sessionId);
  }
  for (const session of Array.isArray(state.sealedSessions) ? state.sealedSessions : []) {
    remember(session && session.sessionId);
  }
  let next = state;
  if (state.promotedFingerprints && typeof state.promotedFingerprints === 'object') {
    const keptFingerprints = {};
    for (const [key, value] of Object.entries(state.promotedFingerprints)) {
      if (knownSessions.has(String(key))) keptFingerprints[key] = value;
    }
    if (Object.keys(keptFingerprints).length !== Object.keys(state.promotedFingerprints).length) {
      next = { ...state, promotedFingerprints: keptFingerprints };
    }
  }
  const completed = Array.isArray(next.completedSessions) ? next.completedSessions : [];
  if (completed.length <= COMPLETED_PROMOTED_MAX) return next;
  const kept = [];
  const promoted = [];
  for (const session of completed) {
    if (!session || typeof session !== 'object') continue;
    const sid = String(session.sessionId);
    const fingerprint = sessionMaterialFingerprint(session);
    const alreadyPromoted =
      (next.promotedFingerprints &&
        typeof next.promotedFingerprints === 'object' &&
        next.promotedFingerprints[sid] === fingerprint) ||
      (typeof session.promotedFingerprint === 'string' &&
        session.promotedFingerprint === fingerprint);
    if (alreadyPromoted) promoted.push(session);
    else kept.push(session);
  }
  if (promoted.length <= COMPLETED_PROMOTED_MAX) return next;
  return {
    ...next,
    completedSessions: kept.concat(promoted.slice(promoted.length - COMPLETED_PROMOTED_MAX))
  };
}

/**
 * P1-7: never swallow a failed write. Preview thumbnails are best-effort and
 * may be stripped for ONE retry; if that still fails the caller must see the
 * error and keep its in-flight record + journal intact.
 */
async function writeAutoState(state) {
  const pruned = pruneCompletedSessions(state);
  try {
    await chrome.storage.local.set({ [AUTO_KEY]: pruned });
  } catch (firstError) {
    if (!hasAnyStateThumbs(pruned)) throw firstError;
    await chrome.storage.local.set({ [AUTO_KEY]: stripAutoStatePreviews(pruned) });
  }
}

/**
 * Canonical loopback receiver origin (`protocol//host:port`) used to bind a
 * durable frame-journal row to the exact receiver instance that received it.
 */
export function frameJournalTargetOrigin(receiverUrl) {
  try {
    const parsed = new URL(String(receiverUrl ?? ''));
    if (parsed.protocol !== 'http:') return '';
    if (parsed.hostname !== '127.0.0.1' && parsed.hostname !== 'localhost') return '';
    if (parsed.username || parsed.password || parsed.search || parsed.hash) return '';
    if (!parsed.port) return '';
    if (parsed.pathname && parsed.pathname !== '/') return '';
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return '';
  }
}

function normalizeFrameJournalEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const operationId = typeof raw.operationId === 'string' ? raw.operationId.trim() : '';
  const sessionId = Number(raw.sessionId);
  if (!operationId || !Number.isFinite(sessionId)) return null;
  const canReplay = raw.replayable === true && raw.body && typeof raw.body === 'object';
  // P0 (Astra #3): a journal row is bound to the receiver origin that was live
  // when the screenshot was captured. Replaying it after a port change would
  // send the old instance's frames to a different receiver. Empty targetOrigin
  // marks a legacy row: the origin cannot be proven, so it is never replayed.
  const rawOrigin = typeof raw.targetOrigin === 'string' ? raw.targetOrigin.trim() : '';
  const targetOrigin = rawOrigin ? frameJournalTargetOrigin(rawOrigin) : '';
  return {
    operationId,
    sessionId,
    seq: Math.max(0, Math.floor(Number(raw.seq) || 0)),
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : nowIso(),
    targetOrigin,
    replayable: canReplay && Boolean(targetOrigin),
    body: canReplay ? raw.body : null
  };
}

async function loadFrameJournal() {
  if (autoFrameJournalLoaded) return autoFrameJournal;
  if (!autoFrameJournalLoadPromise) {
    autoFrameJournalLoadPromise = (async () => {
      try {
        const stored = await chrome.storage.local.get(AUTO_FRAME_JOURNAL_KEY);
        const list =
          stored && Array.isArray(stored[AUTO_FRAME_JOURNAL_KEY])
            ? stored[AUTO_FRAME_JOURNAL_KEY]
            : [];
        autoFrameJournal = list.map(normalizeFrameJournalEntry).filter(Boolean);
        autoFrameJournalLoaded = true;
        return autoFrameJournal;
      } catch (error) {
        // P0 (round 2): a storage.get rejection must NOT be treated as an empty
        // journal and must NOT mark the journal as loaded. Propagate so callers
        // keep existing entries and retry later.
        autoFrameJournalLoadPromise = null;
        throw error;
      }
    })();
  }
  return autoFrameJournalLoadPromise;
}

function enqueueFrameJournalWrite(task) {
  const run = autoFrameJournalChain.then(task, task);
  autoFrameJournalChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function persistFrameJournal() {
  if (!autoFrameJournalLoaded) return false;
  try {
    await chrome.storage.local.set({ [AUTO_FRAME_JOURNAL_KEY]: autoFrameJournal });
    return true;
  } catch {
    return false;
  }
}

function jsonByteLength(value) {
  try {
    const text = JSON.stringify(value);
    if (typeof globalThis.TextEncoder === 'function') {
      return new globalThis.TextEncoder().encode(text).length;
    }
    return text.length * 2;
  } catch {
    return 0;
  }
}

// P2 (round 3 #6): measure the actual serialized JSON array (brackets and
// commas included) so the 4 MiB cap is exact rather than a per-entry sum.
export function frameJournalSerializedBytes(entries) {
  return jsonByteLength(Array.isArray(entries) ? entries : []);
}

export async function writeFrameJournalEntry(entry) {
  await loadFrameJournal();
  return await enqueueFrameJournalWrite(async () => {
    const normalized = normalizeFrameJournalEntry(entry);
    if (!normalized) {
      return { persisted: false, replayable: false, entry: null, full: false };
    }
    const withoutSame = autoFrameJournal.filter(
      (item) => item.operationId !== normalized.operationId
    );
    // P1 (round 2): never evict an older unsettled entry to make room for a
    // new one. Refuse with `full` so the caller can reconcile first or pause
    // capturing with an explicit warning.
    const candidate = [...withoutSame, normalized];
    const overCount = candidate.length > AUTO_FRAME_JOURNAL_MAX;
    const overBytes = frameJournalSerializedBytes(candidate) > AUTO_FRAME_JOURNAL_BYTE_BUDGET;
    if (overCount || overBytes) {
      return {
        persisted: false,
        replayable: false,
        entry: null,
        full: true,
        reason: overCount ? 'count' : 'bytes'
      };
    }
    autoFrameJournal = candidate;
    let persisted = await persistFrameJournal();
    let degraded = false;
    if (!persisted && normalized.replayable) {
      // Quota fallback: keep lightweight metadata only and explicitly mark the
      // entry non-replayable so boot can expose the gap instead of pretending
      // the frame was confirmed. Older entries are never touched.
      const light = { ...normalized, replayable: false, body: null };
      const lightList = [...withoutSame, light];
      if (frameJournalSerializedBytes(lightList) <= AUTO_FRAME_JOURNAL_BYTE_BUDGET) {
        autoFrameJournal = lightList;
        persisted = await persistFrameJournal();
        degraded = persisted;
      } else {
        autoFrameJournal = withoutSame;
      }
    }
    if (!persisted) {
      // Even the metadata-only fallback could not be written. Keep the
      // in-memory record for this SW lifetime, but never claim it is replayable
      // after a restart.
      const index = autoFrameJournal.findIndex(
        (item) => item.operationId === normalized.operationId
      );
      if (index >= 0) {
        autoFrameJournal[index] = { ...autoFrameJournal[index], replayable: false, body: null };
      }
    }
    const storedEntry =
      autoFrameJournal.find((item) => item.operationId === normalized.operationId) || null;
    const replayable = !!(
      persisted &&
      storedEntry &&
      storedEntry.replayable === true &&
      storedEntry.body
    );
    return { persisted, replayable, degraded, entry: storedEntry, full: false };
  });
}

async function removeFrameJournalEntry(operationId) {
  if (!operationId) return true;
  await loadFrameJournal();
  return await enqueueFrameJournalWrite(async () => {
    const previous = autoFrameJournal;
    const next = previous.filter((item) => item.operationId !== operationId);
    if (next.length === previous.length) return true;
    autoFrameJournal = next;
    const persisted = await persistFrameJournal();
    if (!persisted) {
      // Deleting the durable journal failed — restore the in-memory entry so
      // this SW still knows about the pending reconciliation.
      autoFrameJournal = previous;
      return false;
    }
    return true;
  });
}

async function verifyFrameCardPersisted(sessionId, cardId) {
  const target = Number(sessionId);
  const id = typeof cardId === 'string' ? cardId : '';
  if (!Number.isFinite(target) || !id) return false;
  const state = await readAutoState();
  if (!state) return false;
  const hasCard = (entry) =>
    !!entry &&
    typeof entry === 'object' &&
    Number(entry.sessionId) === target &&
    Array.isArray(entry.cardIds) &&
    entry.cardIds.includes(id);
  if (hasCard(state)) return true;
  if (Array.isArray(state.completedSessions) && state.completedSessions.some(hasCard)) {
    return true;
  }
  return !!(Array.isArray(state.sealedSessions) && state.sealedSessions.some(hasCard));
}

async function finalizeFrameJournalAfterConfirm(operationId, sessionId, cardId) {
  if (!operationId) return { removed: true, confirmed: true };
  const persisted = await verifyFrameCardPersisted(sessionId, cardId);
  if (!persisted) return { removed: false, confirmed: false };
  // P1 (round 3 #A): remember that this operation's cardId is already safely
  // inside autoState. If deleting the journal keeps failing, future cleanup
  // rounds retry ONLY the local delete and never POST the screenshot again.
  confirmedFrameJournalCards.set(operationId, {
    sessionId: Number(sessionId),
    cardId: typeof cardId === 'string' ? cardId : null
  });
  const removed = await removeFrameJournalEntry(operationId);
  if (removed) confirmedFrameJournalCards.delete(operationId);
  return { removed, confirmed: true };
}

function frameJournalBackoffDelayMs(round) {
  const exponent = Math.min(6, Math.max(0, Number(round) || 0));
  return Math.min(FRAME_JOURNAL_BACKOFF_MAX_MS, FRAME_JOURNAL_BACKOFF_BASE_MS * 2 ** exponent);
}

function noteFrameJournalNoProgress(authPending = false, token = null) {
  frameJournalNoProgressRounds += 1;
  frameJournalBackoffUntil =
    Date.now() + frameJournalBackoffDelayMs(frameJournalNoProgressRounds - 1);
  if (authPending) {
    frameJournalAuthBlockedToken =
      typeof token === 'string' ? token : frameJournalAuthBlockedToken || '';
  }
}

function resetFrameJournalBackoff() {
  frameJournalNoProgressRounds = 0;
  frameJournalBackoffUntil = 0;
  frameJournalAuthBlockedToken = null;
}

function syncSessionPendingCountsPure(state, sessionIds) {
  if (!state || typeof state !== 'object' || !(sessionIds instanceof Set)) return state;
  const applyEntry = (entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const id = Number(entry.sessionId);
    if (!sessionIds.has(id)) return entry;
    const count = effectivePendingFrameCount(id);
    if (Number(entry.pendingFrameUploads) === count && Number(entry.pendingFrameCount) === count) {
      return entry;
    }
    return { ...entry, pendingFrameUploads: count, pendingFrameCount: count };
  };
  let next = applyEntry(state);
  let changed = next !== state;
  if (Array.isArray(state.completedSessions)) {
    const completed = state.completedSessions.map(applyEntry);
    if (completed.some((entry, index) => entry !== state.completedSessions[index])) {
      next = { ...next, completedSessions: completed };
      changed = true;
    }
  }
  if (Array.isArray(state.sealedSessions)) {
    const sealed = state.sealedSessions.map(applyEntry);
    if (sealed.some((entry, index) => entry !== state.sealedSessions[index])) {
      next = { ...next, sealedSessions: sealed };
      changed = true;
    }
  }
  return changed ? next : state;
}

function applyPendingFrameSettlementsToState(state) {
  if (!state || pendingFrameSettlements.size === 0) return state;
  let next = state;
  for (const settlement of pendingFrameSettlements.values()) {
    const applied = applyFrameResultToAutoState(
      next,
      settlement.sessionId,
      settlement.options,
      settlement.fallback
    );
    if (applied) next = applied;
  }
  return next;
}

/**
 * P0-6/P1-3: the ONLY write path for `sd_auto_capture`. Each mutation reads
 * the latest persisted state inside the serial queue, merges one focused
 * delta (ids/fields) onto it, writes it back and refreshes the in-memory
 * session caches. Mutators must never await network/offscreen work.
 */
function enqueueAutoStateMutation(mutator) {
  const task = async () => {
    const latest = await readAutoState();
    const hadPendingSettlements = pendingFrameSettlements.size > 0;
    const withPending = hadPendingSettlements
      ? applyPendingFrameSettlementsToState(latest)
      : latest;
    const outcome = await mutator(withPending);
    const candidate = outcome && outcome.state ? outcome.state : withPending;
    let nextState = syncSealedArchiveInState(candidate);
    const changed = nextState !== latest || withPending !== latest;
    if (!changed) {
      return {
        state: latest,
        value: outcome && outcome.value !== undefined ? outcome.value : null,
        changed: false
      };
    }
    // P1-7: the write MUST succeed before we touch caches, release upload
    // records or delete the durable journal entry. Errors propagate to callers.
    await writeAutoState(nextState);
    if (hadPendingSettlements && withPending !== latest) {
      const appliedSettlements = [...pendingFrameSettlements.entries()];
      for (const [uploadId, settlement] of appliedSettlements) {
        pendingFrameSettlements.delete(uploadId);
        if (settlement.record) settleAutoFrameUpload(settlement.record);
      }
      const affectedSessions = new Set(
        appliedSettlements
          .map(([, settlement]) => Number(settlement.sessionId))
          .filter((value) => Number.isFinite(value))
      );
      for (const [, settlement] of appliedSettlements) {
        if (!settlement.operationId) continue;
        const disposition =
          settlement.journalDisposition ||
          (settlement.options && settlement.options.success === true ? 'verify' : 'reject');
        try {
          if (disposition === 'keep') continue;
          if (disposition === 'reject') {
            await removeFrameJournalEntry(settlement.operationId);
            continue;
          }
          await finalizeFrameJournalAfterConfirm(
            settlement.operationId,
            settlement.sessionId,
            settlement.options && settlement.options.cardId
          );
        } catch {
          /* storage.get failed: keep the journal for a later reconciliation */
        }
      }
      if (affectedSessions.size > 0) {
        const recounted = syncSessionPendingCountsPure(nextState, affectedSessions);
        if (recounted !== nextState) {
          await writeAutoState(recounted);
          nextState = recounted;
        }
      }
    }
    rememberAutoSessionsFromState(nextState);
    if (outcome && outcome.stopped === true) rememberAutoSession(nextState, { stopped: true });
    return {
      state: nextState,
      value: outcome && outcome.value !== undefined ? outcome.value : null,
      changed
    };
  };
  const run = autoStateMutationChain.then(task, task);
  autoStateMutationChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

/**
 * P0-6: serialize lesson-switch rotations. Detection/truncation never waits
 * on `autoTickInFlight` (the frame upload lock).
 */
function enqueueLessonRotation(task) {
  const run = lessonRotationChain.then(task, task);
  lessonRotationChain = run.then(
    () => undefined,
    () => undefined
  );
  return run;
}

async function updateAutoState(patch) {
  const outcome = await enqueueAutoStateMutation((latest) => {
    if (!latest) return null;
    const delta = typeof patch === 'function' ? patch(latest) : patch;
    if (!delta) return null;
    return { state: { ...latest, ...delta } };
  });
  return outcome.state;
}

function stopAutoTimers() {
  if (autoTimer) {
    clearInterval(autoTimer);
    autoTimer = null;
  }
  if (autoKeepAliveTimer) {
    clearInterval(autoKeepAliveTimer);
    autoKeepAliveTimer = null;
  }
}

function startAutoTimers(intervalSeconds) {
  stopAutoTimers();
  autoTimer = setInterval(
    () => {
      void autoTick().catch((error) => reportAutoCriticalError(error));
    },
    clampInterval(intervalSeconds) * 1000
  );
  autoKeepAliveTimer = setInterval(() => {
    try {
      void Promise.resolve(chrome.storage.local.get(AUTO_KEY)).catch(() => undefined);
    } catch {
      /* keepalive is best-effort */
    }
  }, 20000);
}

// P0 (round 2 #3): if a critical state write fails after timers were stopped,
// never leave `active: true` with no timer (a zombie session that never
// ticks). Re-read state and restart timers if it is still active, and surface
// a visible warning when possible.
async function restoreAutoTimersIfActive() {
  try {
    const current = await readAutoState();
    if (!current || current.active !== true) return false;
    if (!autoTimer) startAutoTimers(current.intervalSeconds || AUTO_DEFAULT_INTERVAL);
    return true;
  } catch {
    return false;
  }
}

async function reportAutoCriticalError(error) {
  const text = `自动采集状态写入失败：${errText(error)}`;
  try {
    console.warn('[studydesk]', text);
  } catch {
    /* console may be unavailable */
  }
  const restored = await restoreAutoTimersIfActive();
  try {
    if (restored || autoTimer) {
      await chrome.action.setBadgeBackgroundColor({ color: '#a83b0e' });
      await chrome.action.setBadgeText({ text: '!' });
      if (typeof chrome.action.setTitle === 'function') {
        await chrome.action.setTitle({ title: `学习台 · StudyDesk 捕获助手 · ${text}` });
      }
    }
  } catch {
    /* badge warning is best-effort */
  }
}

function hasSealedMaterial(session) {
  if (!session || typeof session !== 'object') return false;
  return (
    (Number(session.capturedFrames) || 0) > 0 ||
    (Array.isArray(session.cardIds) && session.cardIds.length > 0) ||
    (Array.isArray(session.audioCardIds) && session.audioCardIds.length > 0) ||
    (Number(session.pendingFrameUploads) || 0) > 0 ||
    (Number(session.pendingFrameCount) || 0) > 0 ||
    (Number(session.unreconciledFrameCount) || 0) > 0 ||
    session.audioPending === true
  );
}

function applyAutoAudioStopResult(latest, state, audio, stoppedAt) {
  const audioPending = !!(audio && audio.pending);
  const targetSessionId =
    autoSessionIdFromKey(audio && audio.sessionId) ?? autoSessionIdFromKey(latest.sessionId);
  const settled =
    targetSessionId !== null && audio
      ? settleAudioUploadIntoAutoState(latest, targetSessionId, audio || {}, audioPending)
      : null;
  let nextState = {
    ...(settled || latest),
    active: false,
    audio: null,
    audioLabel:
      (latest.audio && latest.audio.label) ||
      (state && state.audio && state.audio.label) ||
      latest.audioLabel ||
      null,
    audioStoppedAt: stoppedAt
  };
  if (audio && audio.ok === false && !audioPending) {
    const targetId = Number(targetSessionId);
    const stopError = audio.error || '停止录音失败';
    if (Number(nextState.sessionId) === targetId) {
      nextState = { ...nextState, audioError: stopError };
    } else if (Array.isArray(nextState.completedSessions)) {
      const completed = [...nextState.completedSessions];
      const index = completed.findIndex(
        (session) => Number(session && session.sessionId) === targetId
      );
      if (index >= 0) {
        completed[index] = { ...completed[index], audioError: stopError };
        nextState = { ...nextState, completedSessions: completed };
      }
    }
  }
  return nextState;
}

/**
 * Tab closed / navigated to an unsupported page: seal the current session with
 * its final audio boundary, persist it in the recent-sealed archive, and run
 * the same auto-archive path as an explicit stop. A failed/offline archive
 * keeps the cardIds and thumbnails for one-click retry in Popup.
 */
async function markAutoStopped(reason, options = {}) {
  try {
    return await runMarkAutoStopped(reason, options);
  } catch (error) {
    // The persisted state may still be active after a failed write — restart
    // timers so the session is not left `active: true` without a ticker.
    await restoreAutoTimersIfActive();
    throw error;
  }
}

async function runMarkAutoStopped(reason, options = {}) {
  stopAutoTimers();
  const before = await readAutoState();
  if (!before) return null;
  if (before.active !== true) {
    if (before.autoPromote !== false) {
      requestAutoArchive('already-stopped', { includeStopped: true });
    }
    await refreshBadge();
    return before;
  }
  const wasActive = true;
  if (options.skipTickDrain !== true) {
    stoppingAutoSessionId = before.sessionId ?? null;
    try {
      await drainInFlightAutoTick();
    } finally {
      stoppingAutoSessionId = null;
    }
  }
  let audio = null;
  if (await autoDistillOwnsRecording(before)) {
    try {
      audio = await handleRecordStop();
    } catch (error) {
      audio = { ok: false, error: errText(error) };
    }
  }
  const sealedAt = nowIso();
  const outcome = await enqueueAutoStateMutation((latest) => {
    if (!latest) return null;
    const pendingFrames = effectivePendingFrameCount(latest.sessionId);
    const withAudioStop = audio
      ? applyAutoAudioStopResult(
          { ...latest, pendingFrameUploads: pendingFrames, pendingFrameCount: pendingFrames },
          before,
          audio,
          sealedAt
        )
      : { ...latest, active: false, audio: null };
    const stoppedState = {
      ...withAudioStop,
      active: false,
      stoppedAt: latest.stoppedAt || sealedAt,
      pendingFrameUploads: pendingFrames,
      pendingFrameCount: pendingFrames,
      rotationGeneration: (Number(latest.rotationGeneration) || 0) + 1,
      lastError: reason || null
    };
    const sealedSnapshot = autoSessionSnapshot(stoppedState, stoppedState.stoppedAt || sealedAt);
    if (!hasSealedMaterial(sealedSnapshot)) {
      return { state: stoppedState, stopped: true };
    }
    const archiveStatus =
      stoppedState.autoPromote === false ? SEALED_STATUS.READY : SEALED_STATUS.PENDING;
    const sealedSessions = mergeSealedArchive(
      stoppedState.sealedSessions,
      buildSealedArchiveEntry(sealedSnapshot, {
        archiveStatus,
        sealedAt: sealedSnapshot.stoppedAt || sealedAt
      })
    );
    return {
      state: { ...stoppedState, sealedSessions },
      stopped: true
    };
  });
  let next = outcome.state;
  if (wasActive && next && next.autoPromote !== false) {
    await handleAutoPromote({ scope: 'all', trigger: 'auto', reason });
    const refreshed = await readAutoState();
    if (refreshed) next = refreshed;
  }
  await refreshBadge();
  return next;
}

async function autoDistillOwnsRecording(state) {
  if (!state || !state.withAudio || !state.audio) return false;
  const storedOwner =
    typeof state.audio.ownerId === 'string' ? state.audio.ownerId.trim() : '';
  if (currentRecordingOwnerId) {
    return !!storedOwner && currentRecordingOwnerId === storedOwner;
  }
  // Service worker restarted: compare the authoritative offscreen owner, not
  // the global recording state of whichever tab happens to be active.
  try {
    const rec = await handleRecordState();
    const active = rec && rec.active ? rec.active : null;
    if (!active) return false;
    if (storedOwner) return active.ownerId === storedOwner;
    // Legacy sessions persisted before ownerId existed: only an automatic
    // track with the exact stored label may count.
    if (active.autoTrack !== true) return false;
    return !!(state.audio.label && active.label === state.audio.label);
  } catch {
    return false;
  }
}

/**
 * P0-2: strict ownership of the ACTIVE recording by one auto session. Both
 * owner and source tab must agree; a session with no explicit owner never
 * matches. Manual recordings in other tabs therefore can never be rotated,
 * stopped or re-tagged by an automatic lesson switch.
 */
function recordingOwnedByAutoSession(activeRecording, state, expected = {}) {
  if (!activeRecording || !state || state.withAudio !== true) return false;
  const audioState = state.audio && typeof state.audio === 'object' ? state.audio : {};
  const expectedOwner =
    typeof expected.ownerId === 'string' && expected.ownerId
      ? expected.ownerId
      : typeof audioState.ownerId === 'string'
        ? audioState.ownerId
        : '';
  const activeOwner =
    typeof activeRecording.ownerId === 'string' ? activeRecording.ownerId.trim() : '';
  if (!expectedOwner || !activeOwner || expectedOwner !== activeOwner) return false;
  const expectedTab = Number(expected.tabId ?? state.tabId);
  const activeTab = Number(activeRecording.tabId);
  if (Number.isFinite(expectedTab) && expectedTab > 0) {
    if (!Number.isFinite(activeTab) || activeTab !== expectedTab) return false;
  }
  const expectedOperation = typeof audioState.operationId === 'string' ? audioState.operationId : '';
  const activeOperation =
    typeof activeRecording.operationId === 'string' ? activeRecording.operationId : '';
  if (expectedOperation && activeOperation && expectedOperation !== activeOperation) return false;
  const expectedSession = captureSessionKeyForEntry(state);
  const activeSession =
    typeof activeRecording.sessionId === 'string' ? activeRecording.sessionId : '';
  if (expectedSession && activeSession && expectedSession !== activeSession) return false;
  return true;
}

/**
 * P0-2/P1-3: authoritative owner for a manual stop/segment call. Never fall
 * back to a global module-level owner when a checkpoint/actor is unknown; the
 * offscreen recorder then refuses instead of touching someone else's audio.
 */
async function resolveStableRecordingOwner(preferred = '') {
  const direct = typeof preferred === 'string' ? preferred.trim() : '';
  if (direct) return direct;
  if (typeof currentRecordingOwnerId === 'string' && currentRecordingOwnerId) {
    return currentRecordingOwnerId;
  }
  const checkpoint = await readRecordingCheckpoint();
  if (checkpoint && typeof checkpoint.ownerId === 'string' && checkpoint.ownerId) {
    return checkpoint.ownerId;
  }
  try {
    const rec = await handleRecordState();
    if (rec && rec.active && typeof rec.active.ownerId === 'string') return rec.active.ownerId || '';
  } catch {
    /* unknown */
  }
  return '';
}

function autoSessionSnapshot(state, stoppedAt) {
  const audioCardIds = audioCardIdsForEntry(state);
  const pendingFrameCount = Math.max(
    0,
    Number(state.pendingFrameUploads) || 0,
    Number(state.pendingFrameCount) || 0
  );
  return {
    sessionId: state.sessionId,
    ...(captureSessionKeyForEntry(state) ? { captureSessionId: captureSessionKeyForEntry(state) } : {}),
    url: state.url || '',
    lessonUrl: state.lessonUrl || normalizeLessonUrl(state.url || ''),
    title: state.title || '',
    course: state.course || state.title || '',
    lessonTitle: state.lessonTitle || state.title || '',
    startedAt: state.startedAt || null,
    stoppedAt: stoppedAt || null,
    lastCaptureAt: state.lastCaptureAt || null,
    capturedFrames: Number(state.capturedFrames) || 0,
    skippedDuplicates: Number(state.skippedDuplicates) || 0,
    failedFrames: Number(state.failedFrames) || 0,
    pendingFrameUploads: pendingFrameCount,
    pendingFrameCount,
    withAudio: state.withAudio === true,
    videoDurationSeconds: sessionVideoDurationSeconds(state),
    audioPending: state.audioPending === true,
    audioError: state.audioError || null,
    audioCardId: audioCardIds[0] || state.audioCardId || null,
    audioCardIds,
    audioAnchor: state.audioAnchor || null,
    audioDurationMs:
      state.audioDurationMs === undefined || state.audioDurationMs === null
        ? null
        : Number(state.audioDurationMs),
    cardIds: Array.isArray(state.cardIds) ? [...state.cardIds] : [],
    recentThumbs: Array.isArray(state.recentThumbs)
      ? state.recentThumbs.slice(-FRAME_PREVIEW_MAX)
      : [],
    unreconciledFrameCount: Math.max(0, Number(state.unreconciledFrameCount) || 0)
  };
}

/**
 * P0-6: the E11 lesson-switch state transition. Seals Lesson A (frames +
 * resolved audio cardIds) into `completedSessions` and opens a clean session
 * for Lesson B with empty card/audio lists so B's audio can never be tagged
 * as A's.
 */
export function buildLessonSwitchState(state, input = {}) {
  const source = state && typeof state === 'object' ? state : {};
  const sealedAt = input.sealedAt || new Date().toISOString();
  const nextVideoDurationSeconds = normalizeVideoDurationSeconds(input.videoDurationSeconds);
  const sealed = autoSessionSnapshot(source, sealedAt);
  const lessonAAudioCardIds = mergeCardIds(
    sealed.audioCardIds,
    Array.isArray(input.audioCardIds) ? input.audioCardIds : []
  );
  const sealedCardIds = mergeCardIds(sealed.cardIds, lessonAAudioCardIds);
  const nextSessionId = (Number(source.sessionId) || 0) + 1;
  const nextCaptureSessionId =
    typeof input.captureSessionId === 'string' && input.captureSessionId.trim()
      ? input.captureSessionId.trim()
      : newAutoCaptureSessionKey(nextSessionId);
  const completed = [];
  let carriedNext = null;
  for (const session of Array.isArray(source.completedSessions) ? source.completedSessions : []) {
    if (Number(session && session.sessionId) === nextSessionId) {
      carriedNext = session;
    } else {
      completed.push(session);
    }
  }
  const sealedSession = {
    ...sealed,
    cardIds: sealedCardIds,
    audioCardId: lessonAAudioCardIds[0] || sealed.audioCardId || null,
    audioCardIds: lessonAAudioCardIds,
    audioPending:
      input.audioPending === undefined ? sealed.audioPending === true : input.audioPending === true,
    ...(input.audioDurationMs !== undefined &&
    input.audioDurationMs !== null &&
    Number.isFinite(Number(input.audioDurationMs))
      ? { audioDurationMs: Number(input.audioDurationMs) }
      : {}),
    ...(typeof input.audioAnchor === 'string' && input.audioAnchor
      ? { audioAnchor: input.audioAnchor }
      : {})
  };
  // P1 (round 3 #C): reuse the single material predicate so a first-frame-only
  // gap (capturedFrames=0, cardIds=[], pending=0, unreconciledFrameCount>0) is
  // still sealed into completedSessions on a real lesson switch.
  if (hasSealedMaterial(sealedSession)) {
    completed.push(sealedSession);
  }
  const audioStopped = input.audioStopped === true;
  const carriedAudioCardIds = carriedNext ? audioCardIdsForEntry(carriedNext) : [];
  const carriedCardIds =
    carriedNext && Array.isArray(carriedNext.cardIds) ? [...carriedNext.cardIds] : [];
  return {
    completed,
    sealedSession,
    state: {
      ...source,
      sessionId: nextSessionId,
      captureSessionId: nextCaptureSessionId,
      rotationGeneration: (Number(source.rotationGeneration) || 0) + 1,
      url: input.url || '',
      lessonUrl: input.lessonUrl || '',
      title: input.title || '',
      course: input.course || '',
      lessonTitle: input.lessonTitle || '',
      startedAt: sealedAt,
      stoppedAt: null,
      // #250: Lesson B starts with its own total duration (or unknown), never
      // Lesson A's cached value.
      videoDurationSeconds: nextVideoDurationSeconds,
      durationSeconds: nextVideoDurationSeconds,
      lastDurationSeconds: null,
      lastCaptureAt: null,
      lastTickAt: sealedAt,
      lastCaptureT: null,
      lastFrameSignature: null,
      captionsAttached: false,
      captionsTruncated: false,
      capturedFrames: 0,
      skippedDuplicates: 0,
      failedFrames: 0,
      pendingFrameUploads: 0,
      pendingFrameCount: 0,
      // P1 (round 2 #6): a new lesson starts with a clean reconciliation gap.
      unreconciledFrameCount: 0,
      recentThumbs: [],
      lastCardId: null,
      lastAnchor: null,
      cardIds: carriedCardIds,
      audioCardId: carriedAudioCardIds[0] || null,
      audioCardIds: carriedAudioCardIds,
      audioAnchor: null,
      audioDurationMs: null,
      audioPending: carriedNext ? carriedNext.audioPending === true : false,
      audioStoppedAt: null,
      completedSessions: completed,
      audio: audioStopped
        ? null
        : source.audio
          ? {
              ...source.audio,
              sessionId: nextCaptureSessionId,
              localSessionId: nextSessionId,
              ...(typeof input.audioOperationId === 'string' && input.audioOperationId
                ? { operationId: input.audioOperationId }
                : {})
            }
          : source.audio || null,
      audioError: input.audioError !== undefined ? input.audioError : source.audioError || null,
      lastError: input.lastError || '检测到换讲：已封口上一节会话并开启新会话'
    }
  };
}

/**
 * E06: re-verify the active tab, focused window, canonical page identity and
 * session state. Any drift => discard the frame without uploading anything.
 */
async function verifyAutoCaptureTarget(state, expectedUrl) {
  if (!state || !state.active) return false;
  const latest = await readAutoState();
  if (!latest || !latest.active || latest.sessionId !== state.sessionId) return false;
  let tab = null;
  try {
    tab = await chrome.tabs.get(state.tabId);
  } catch {
    return false;
  }
  if (!tab || !tab.active) return false;
  if (
    typeof state.windowId === 'number' &&
    typeof tab.windowId === 'number' &&
    state.windowId !== tab.windowId
  ) {
    return false;
  }
  if (typeof tab.windowId === 'number' && chrome.windows && chrome.windows.get) {
    try {
      const win = await chrome.windows.get(tab.windowId);
      if (win && win.focused === false) return false;
    } catch {
      /* windows API unavailable: tab.active remains the signal */
    }
  }
  const expectedNorm = normalizeLessonUrl(expectedUrl || latest.url || '');
  const currentNorm = normalizeLessonUrl(tab.url || '');
  if (!expectedNorm || !currentNorm || expectedNorm !== currentNorm) return false;
  return true;
}

export function autoTick(expectedSessionId) {
  if (autoTickInFlight) {
    // P0-6: the screenshot upload lock must never delay lesson-switch
    // detection/truncation. While a frame upload hangs, the timer keeps
    // driving this lightweight probe on the independent rotation queue.
    return detectAutoLessonSwitch(expectedSessionId);
  }
  autoTickInFlight = true;
  const run = runAutoTick(expectedSessionId).finally(() => {
    autoTickInFlight = false;
    if (inFlightAutoTickPromise === run) inFlightAutoTickPromise = null;
  });
  inFlightAutoTickPromise = run;
  return run;
}

function minimalLessonPageInfo(tab) {
  const url = (tab && tab.url) || '';
  const rawTitle = (tab && tab.title) || '';
  const meta = lessonMetaFromPageInfo({ url, title: rawTitle, rawTitle });
  return {
    url,
    title: meta.title || rawTitle,
    rawTitle,
    course: meta.course,
    lessonTitle: meta.lessonTitle,
    t: null,
    captions: [],
    captionIntervals: [],
    captionsTruncated: false,
    captionCoverageSeconds: null,
    lessonHints: {}
  };
}

async function detectAutoLessonSwitch(expectedSessionId) {
  const state = await readAutoState();
  if (!state || !state.active) return null;
  if (expectedSessionId != null && Number(state.sessionId) !== Number(expectedSessionId)) {
    return null;
  }
  let tab = null;
  try {
    tab = await chrome.tabs.get(state.tabId);
  } catch {
    return null;
  }
  if (!tab) return null;
  const tabUrl = typeof tab.url === 'string' ? tab.url : '';
  if (!tabUrl) {
    // P1-6: a hanging upload must not delay stop when tab.url is hidden and
    // the content probe is unreachable.
    const pageInfo = await getPageInfo(state.tabId);
    const probedUrl = pageInfo && typeof pageInfo.url === 'string' ? pageInfo.url : '';
    if (!pageInfo || !pageInfo.injectable || !probedUrl || !isLikelyLessonPageUrl(probedUrl)) {
      return await enqueueLessonRotation(() =>
        markAutoStopped('已离开视频页（无法访问当前标签页），上一节已自动封口并归档')
      );
    }
    const probedLesson = normalizeLessonUrl(probedUrl);
    const stateLesson = state.lessonUrl || normalizeLessonUrl(state.url || '');
    if (probedLesson && stateLesson && probedLesson !== stateLesson) {
      return await enqueueLessonRotation(() => switchAutoLessonSession(pageInfo));
    }
    return null;
  }
  if (!isLikelyLessonPageUrl(tabUrl)) {
    // P1-6: a timer detected leaving the video page while a frame upload is
    // still hanging → seal + stop capturing instead of rotating to the page.
    return await enqueueLessonRotation(() =>
      markAutoStopped('已离开视频页，上一节已自动封口并归档')
    );
  }
  const tabLessonUrl = normalizeLessonUrl(tabUrl);
  const stateLessonUrl = state.lessonUrl || normalizeLessonUrl(state.url || '');
  if (!tabLessonUrl || !stateLessonUrl || tabLessonUrl === stateLessonUrl) return null;
  return await enqueueLessonRotation(() =>
    switchAutoLessonSession(minimalLessonPageInfo({ ...tab, url: tabUrl }))
  );
}

async function switchAutoLessonSession(incomingPageInfo) {
  // Always re-read the latest state inside the serialized rotation queue:
  // queued callers may arrive after an earlier switch already committed.
  const state = await readAutoState();
  if (!state || !state.active) return null;
  const lessonMeta = lessonMetaFromPageInfo(incomingPageInfo, {
    url: (incomingPageInfo && incomingPageInfo.url) || ''
  });
  const url = (incomingPageInfo && incomingPageInfo.url) || state.url || '';
  const lessonUrl = normalizeLessonUrl(url);
  if (!lessonUrl) return null;
  const currentLessonUrl = state.lessonUrl || normalizeLessonUrl(state.url || '');
  if (currentLessonUrl && currentLessonUrl === lessonUrl) return null;
  const sealedAt = nowIso();
  const baseSessionId = Number(state.sessionId) || 0;
  const baseTabId = Number(state.tabId);
  const expectedGeneration = Number(state.rotationGeneration) || 0;
  const nextSessionId = baseSessionId + 1;
  // P0-1: the new lesson's one external identity, generated exactly once and
  // persisted with the session snapshot (frames/audio/promote all reuse it).
  const nextCaptureSessionId = newAutoCaptureSessionKey(nextSessionId);
  const rotationStartedAt = Date.now();
  const rotation = await rotateLessonAudioForSwitch(
    state,
    nextSessionId,
    incomingPageInfo,
    nextCaptureSessionId
  );
  // P0-6/P1-3: never write the pre-rotation snapshot. Re-read the latest
  // persisted state inside the serial queue and merge only the lesson-switch
  // delta onto it, so a late A frame/audio settlement that landed while the
  // rotate awaited can never be overwritten by a stale completedSessions.
  const outcome = await enqueueAutoStateMutation((latest) => {
    if (!latest) return null;
    if (Number(latest.sessionId) !== baseSessionId) return null;
    if (Number(latest.tabId) !== baseTabId) return null;
    if ((Number(latest.rotationGeneration) || 0) !== expectedGeneration) return null;
    const latestLessonUrl = latest.lessonUrl || normalizeLessonUrl(latest.url || '');
    if (latestLessonUrl && latestLessonUrl === lessonUrl) return null;
    const audioSettledAt =
      typeof latest.audioSettledAt === 'string' ? Date.parse(latest.audioSettledAt) : NaN;
    const rotationCardIds = Array.isArray(rotation.cardIds) ? rotation.cardIds : [];
    const rotationCardsAlreadyApplied =
      rotationCardIds.length > 0 &&
      rotationCardIds.every(
        (cardId) =>
          (Array.isArray(latest.audioCardIds) && latest.audioCardIds.includes(cardId)) ||
          latest.audioCardId === cardId
      );
    const settledDuringRotation =
      (Number.isFinite(audioSettledAt) && audioSettledAt >= rotationStartedAt) ||
      (rotation.audioPending === true &&
        rotationCardsAlreadyApplied &&
        latest.audioPending !== true);
    const resolvedAudioPending = settledDuringRotation
      ? latest.audioPending === true
      : rotation.audioPending === true;
    const switched = buildLessonSwitchState(latest, {
      sealedAt,
      captureSessionId: nextCaptureSessionId,
      url,
      lessonUrl,
      title: lessonMeta.title || (incomingPageInfo && incomingPageInfo.title) || latest.title || '',
      course: lessonMeta.course,
      lessonTitle: lessonMeta.lessonTitle,
      videoDurationSeconds: normalizeVideoDurationSeconds(
        incomingPageInfo &&
          (incomingPageInfo.videoDurationSeconds ??
            incomingPageInfo.durationSeconds ??
            incomingPageInfo.duration)
      ),
      audioCardIds: Array.isArray(rotation.cardIds) ? rotation.cardIds : [],
      audioDurationMs: rotation.durationMs ?? null,
      audioAnchor: rotation.anchor || null,
      audioStopped: rotation.stopped === true,
      audioOperationId: rotation.nextOperationId || null,
      audioPending: resolvedAudioPending,
      audioError:
        rotation.ok === false && !rotation.skipped
          ? `讲次切换时录音处理失败：${rotation.error || '未知错误'}`
          : rotation.segmentError
            ? `上一讲部分录音分片上传失败（待重传）：${rotation.segmentError}`
            : latest.audioError || null,
      lastError:
        rotation.ok === false && !rotation.skipped
          ? '检测到换讲：上一讲录音切换失败，已停止旧录音并开启新会话'
          : '检测到换讲：已封口上一节会话并开启新会话'
    });
    let switchedState = switched.state;
    // P1 (round 2 #8): apply audio that the stopped recorder attributed to
    // another session (e.g. B's tail after a lost ROTATE reply) to THAT
    // session, never to Lesson A.
    for (const item of Array.isArray(rotation.foreignAudio) ? rotation.foreignAudio : []) {
      const foreignId = autoSessionIdFromKey(item && item.sessionId);
      if (foreignId === null) continue;
      const settled = settleAudioUploadIntoAutoState(
        switchedState,
        foreignId,
        (item && item.result) || {},
        item && item.stillPending === true
      );
      if (settled) switchedState = settled;
    }
    const sealed = switched.sealedSession;
    const sealedHasMaterial = hasSealedMaterial(sealed);
    const sealedEntry = sealedHasMaterial
      ? buildSealedArchiveEntry(sealed, {
          archiveStatus: latest.autoPromote === false ? SEALED_STATUS.READY : SEALED_STATUS.PENDING,
          sealedAt
        })
      : null;
    const nextState = sealedEntry
      ? {
          ...switchedState,
          sealedSessions: mergeSealedArchive(latest.sealedSessions, sealedEntry)
        }
      : switchedState;
    return { state: nextState, value: switched };
  });
  if (!outcome.value) return null;
  await flushUnmatchedAudioSettlements();
  if (outcome.value && outcome.state && outcome.state.autoPromote !== false) {
    void requestAutoArchive('lesson-switch', { force: true });
  }
  return {
    state: (await readAutoState()) || outcome.state,
    completed: outcome.value.completed,
    sealedSession: outcome.value.sealedSession,
    rotation
  };
}

async function enrichSwitchedLessonContext(state, pageInfo, operationId) {
  if (!state || !pageInfo) return state;
  const url = pageInfo.url || state.url || '';
  const lessonUrl = normalizeLessonUrl(url);
  if (!lessonUrl || (state.lessonUrl && normalizeLessonUrl(state.lessonUrl) !== lessonUrl)) {
    return state;
  }
  const meta = lessonMetaFromPageInfo(pageInfo, { url });
  // P0-6/P1-3: only merge B's page metadata onto the latest state; never
  // overwrite an autoState that received a late A frame/audio settlement.
  const outcome = await enqueueAutoStateMutation((latest) => {
    if (!latest) return null;
    if (Number(latest.sessionId) !== Number(state.sessionId)) return null;
    const latestLessonUrl = latest.lessonUrl || normalizeLessonUrl(latest.url || '');
    if (latestLessonUrl !== lessonUrl) return null;
    const observedDuration = normalizeVideoDurationSeconds(pageInfo.duration);
    return {
      state: {
        ...latest,
        url,
        lessonUrl,
        title: meta.title || pageInfo.title || latest.title || '',
        course: meta.course || latest.course || '',
        lessonTitle: meta.lessonTitle || latest.lessonTitle || '',
        ...(observedDuration !== null
          ? { videoDurationSeconds: observedDuration, durationSeconds: observedDuration }
          : {})
      }
    };
  });
  if (operationId && currentRecordingOperationId === operationId) {
    currentRecordingCaptions = Array.isArray(pageInfo.captions) ? [...pageInfo.captions] : [];
    currentRecordingCaptionIntervals = Array.isArray(pageInfo.captionIntervals)
      ? pageInfo.captionIntervals.map((interval) =>
          Array.isArray(interval) ? [interval[0], interval[1]] : interval
        )
      : [];
    currentRecordingCaptionsTruncated = pageInfo.captionsTruncated === true;
    currentRecordingCaptionTrackId =
      typeof pageInfo.captionTrackId === 'string'
        ? pageInfo.captionTrackId
        : currentRecordingCaptionTrackId;
    currentRecordingCaptionGeneration = Number.isFinite(Number(pageInfo.captionGeneration))
      ? Number(pageInfo.captionGeneration)
      : currentRecordingCaptionGeneration;
    currentRecordingLessonUrl = lessonUrl;
    const identity = lessonAudioIdentity(pageInfo);
    try {
      await sendToOffscreen(
        {
          type: 'SD_OFFSCREEN_PATCH_META',
          ownerId: currentRecordingOwnerId,
          operationId,
          patch: {
            ...identity,
            captionsTruncated: pageInfo.captionsTruncated === true,
            captionCoverageSeconds:
              typeof pageInfo.captionCoverageSeconds === 'number'
                ? pageInfo.captionCoverageSeconds
                : null,
            pageInfo: compactPageInfo(pageInfo)
          }
        },
        5000
      );
    } catch {
      /* B is already recording with its minimal identity; enrichment is optional */
    }
  }
  return (await readAutoState()) || outcome.state;
}

function applyFrameResultToSessionEntry(entry, options) {
  const source = entry && typeof entry === 'object' ? entry : {};
  const remaining = Math.max(0, Number(options.remaining) || 0);
  const cardId = typeof options.cardId === 'string' && options.cardId ? options.cardId : null;
  const operationId =
    typeof options.operationId === 'string' && options.operationId ? options.operationId : null;
  const anchor = typeof options.anchor === 'string' && options.anchor ? options.anchor : null;
  const capturedAt = options.capturedAt || nowIso();
  const sourceCardIds = Array.isArray(source.cardIds) ? source.cardIds : [];
  const sourceOperationIds = Array.isArray(source.frameOperationIds)
    ? source.frameOperationIds
    : [];
  if (options.unknownResult === true) {
    // P0 (round 2): timeout / disconnect / 5xx / missing cardId is NOT a
    // confirmed failure. Keep the pending reservation (journal-backed) and
    // only surface an explicit "awaiting reconciliation" message.
    return {
      ...source,
      pendingFrameUploads: remaining,
      pendingFrameCount: remaining,
      lastError: options.error || source.lastError || null
    };
  }
  // P1 (round 2): local idempotency for replays/settlements — a cardId already
  // on the session or an already-committed operationId never bumps
  // capturedFrames, fingerprints, seq or thumbnails.
  const alreadyByOperation = !!(operationId && sourceOperationIds.includes(operationId));
  const alreadyByCard = !!(options.success === true && cardId && sourceCardIds.includes(cardId));
  if (alreadyByOperation || alreadyByCard) {
    return {
      ...source,
      cardIds: mergeCardIds(sourceCardIds, cardId ? [cardId] : []),
      frameOperationIds: mergeCardIds(sourceOperationIds, operationId ? [operationId] : []).slice(
        -64
      ),
      pendingFrameUploads: remaining,
      pendingFrameCount: remaining,
      lastError: options.error || options.hint || null
    };
  }
  const thumbEntry =
    options.success && options.preview && options.preview.thumbUrl
      ? {
          cardId,
          t: typeof options.t === 'number' && Number.isFinite(options.t) ? options.t : null,
          anchor,
          thumbUrl: options.preview.thumbUrl,
          capturedAt,
          seq: options.seq
        }
      : null;
  const recentThumbs = thumbEntry
    ? [...(Array.isArray(source.recentThumbs) ? source.recentThumbs : []), thumbEntry].slice(
        -FRAME_PREVIEW_MAX
      )
    : Array.isArray(source.recentThumbs)
      ? source.recentThumbs
      : [];
  return {
    ...source,
    capturedFrames: (Number(source.capturedFrames) || 0) + (options.success === true ? 1 : 0),
    failedFrames: (Number(source.failedFrames) || 0) + (options.success === true ? 0 : 1),
    pendingFrameUploads: remaining,
    pendingFrameCount: remaining,
    cardIds: mergeCardIds(sourceCardIds, cardId ? [cardId] : []),
    frameOperationIds: operationId
      ? mergeCardIds(sourceOperationIds, [operationId]).slice(-64)
      : sourceOperationIds,
    recentThumbs,
    lastCaptureAt: options.success ? capturedAt : source.lastCaptureAt || null,
    lastTickAt: options.success ? capturedAt : source.lastTickAt || null,
    lastCaptureT:
      options.success && typeof options.t === 'number' && Number.isFinite(options.t)
        ? options.t
        : (source.lastCaptureT ?? null),
    lastFrameSignature:
      options.success && options.preview && options.preview.signature
        ? options.preview.signature
        : source.lastFrameSignature || null,
    lastCardId: cardId || source.lastCardId || null,
    lastAnchor: anchor || source.lastAnchor || null,
    captionsAttached: options.attachedCaptions === true ? true : source.captionsAttached === true,
    lastError: options.error || options.hint || null
  };
}

function applyFrameResultToAutoState(latest, sessionId, options, fallbackSession = null) {
  if (!latest || typeof latest !== 'object') return null;
  const targetId = Number(sessionId);
  if (!Number.isFinite(targetId)) return null;
  if (Number(latest.sessionId) === targetId) {
    return applyFrameResultToSessionEntry(latest, options);
  }
  const completed = Array.isArray(latest.completedSessions) ? [...latest.completedSessions] : [];
  let index = completed.findIndex((session) => Number(session && session.sessionId) === targetId);
  const sealed = Array.isArray(latest.sealedSessions) ? latest.sealedSessions : [];
  const sealedEntry = sealed.find((session) => Number(session && session.sessionId) === targetId);
  let target = index >= 0 ? completed[index] : null;
  if (!target && sealedEntry) target = sealedEntry;
  if (!target) target = stoppedSessionFromState(latest, targetId);
  if (!target && fallbackSession && typeof fallbackSession === 'object') {
    const snapshot = autoSessionSnapshot(fallbackSession, fallbackSession.stoppedAt || nowIso());
    snapshot.sessionId = targetId;
    target = snapshot;
  }
  if (!target) return null;
  const beforeFingerprint = sessionMaterialFingerprint(target);
  const updated = applyFrameResultToSessionEntry(target, options);
  const materialChanged = sessionMaterialFingerprint(updated) !== beforeFingerprint;
  // P2 (round 3 #5): a duplicate success for an already-promoted history
  // session with no new material must keep the completed state intact — never
  // re-mark it pending or resurrect it into completedSessions.
  if (
    sealedEntry &&
    sealedEntry.archiveStatus === SEALED_STATUS.PROMOTED &&
    index < 0 &&
    options &&
    options.success === true &&
    !materialChanged
  ) {
    return latest;
  }
  if (index >= 0) completed[index] = updated;
  else completed.push(updated);
  let next = { ...latest, completedSessions: completed };
  if (sealedEntry) {
    // P0-1: a late frame that lands after the session was sealed (or even
    // promoted out of completedSessions) must put it back into the pool.
    const shouldResetPending = !!(options && options.success === true && materialChanged);
    next = {
      ...next,
      sealedSessions: updateSealedArchive(next.sealedSessions, [targetId], {
        archiveStatus: shouldResetPending ? SEALED_STATUS.PENDING : sealedEntry.archiveStatus,
        archiveError: shouldResetPending
          ? '检测到刚结算的新画面，已保留会话用于补交'
          : sealedEntry.archiveError,
        archiveAttemptedAt: nowIso()
      })
    };
  }
  return next;
}

function rememberAutoSessionsFromState(state) {
  if (!state) return;
  rememberAutoSession(state);
  for (const session of Array.isArray(state.completedSessions) ? state.completedSessions : []) {
    rememberAutoSession(session);
  }
}

async function syncPendingFrameUploadCount(sessionId) {
  const targetId = Number(sessionId);
  // P1-3: the pending count is always recomputed from the live upload
  // registry INSIDE the serial state queue, never from a pre-await snapshot.
  const outcome = await enqueueAutoStateMutation((latest) => {
    if (!latest) return null;
    const count = effectivePendingFrameCount(targetId);
    if (Number(latest.sessionId) === targetId) {
      return {
        state: { ...latest, pendingFrameUploads: count, pendingFrameCount: count }
      };
    }
    const completed = Array.isArray(latest.completedSessions) ? [...latest.completedSessions] : [];
    const index = completed.findIndex(
      (session) => Number(session && session.sessionId) === targetId
    );
    let changed = false;
    if (index >= 0) {
      completed[index] = {
        ...completed[index],
        pendingFrameUploads: count,
        pendingFrameCount: count
      };
      changed = true;
    }
    const sealed = Array.isArray(latest.sealedSessions) ? [...latest.sealedSessions] : [];
    const sealedIndex = sealed.findIndex(
      (session) => Number(session && session.sessionId) === targetId
    );
    if (sealedIndex >= 0) {
      sealed[sealedIndex] = {
        ...sealed[sealedIndex],
        pendingFrameUploads: count,
        pendingFrameCount: count
      };
      changed = true;
    }
    if (!changed) return null;
    return {
      state: {
        ...latest,
        ...(index >= 0 ? { completedSessions: completed } : {}),
        ...(sealedIndex >= 0 ? { sealedSessions: sealed } : {})
      }
    };
  });
  return outcome.state;
}

// P1-6 (round 2): never seal/stop a lesson just because the top document has
// no <video> (cross-origin iframe / Shadow DOM players). Capture the visible
// page and surface a gentle hint instead.
const AUTO_EMBEDDED_PLAYER_HINT =
  '未在顶层页面检测到 <video>，检测到嵌入播放器：按整页可见区继续截帧';
const AUTO_NO_TOP_VIDEO_HINT =
  '未在顶层页面检测到 <video>：仍按整页可见区继续截帧（可能为 Shadow DOM / 跨源播放器）';

function autoNoVideoHint(pageInfo) {
  if (!pageInfo || typeof pageInfo !== 'object') return AUTO_NO_TOP_VIDEO_HINT;
  if (pageInfo.hasEmbeddedPlayer === true) return AUTO_EMBEDDED_PLAYER_HINT;
  if (pageInfo.injectable === false) return '';
  if (pageInfo.hasVideo === true || Number(pageInfo.videoCount) > 0) return '';
  return AUTO_NO_TOP_VIDEO_HINT;
}

async function runAutoTick(expectedSessionId) {
  let state = await readAutoState();
  if (!state || !state.active) {
    stopAutoTimers();
    return;
  }
  if (expectedSessionId != null && state.sessionId !== expectedSessionId) return;
  let tab = null;
  try {
    tab = await chrome.tabs.get(state.tabId);
  } catch {
    await enqueueLessonRotation(() => markAutoStopped('标签页已关闭', { skipTickDrain: true }));
    return;
  }
  if (!tab.active) return;
  void requestAutoArchive('tick');
  const settings = await loadSettings();
  if (!settings.token) {
    await updateAutoState({ lastError: '尚未配置本地令牌' });
    return;
  }
  let nextSeq = (Number(state.capturedFrames) || 0) + 1;
  let switched = null;

  const tabUrlRaw = typeof tab.url === 'string' ? tab.url : '';
  // P1-6: a confirmed non-lesson page (site home / search / space) must seal
  // the old lesson immediately and stop capturing — never rotate to the home
  // page or capture its frames as a lesson.
  if (tabUrlRaw && !isLikelyLessonPageUrl(tabUrlRaw)) {
    await enqueueLessonRotation(() =>
      markAutoStopped('已离开视频页，上一节已自动封口并归档', { skipTickDrain: true })
    );
    return;
  }

  // P0-6: URL switching is visible on chrome.tabs before any content-script
  // round trip. Seal Lesson A and start Lesson B recording FIRST; page/caption
  // enrichment may be slow or fail without creating a recording gap.
  if (tabUrlRaw) {
    const tabLessonUrl = normalizeLessonUrl(tabUrlRaw);
    if (!tabLessonUrl) {
      await enqueueLessonRotation(() =>
        markAutoStopped('已离开视频页，上一节已自动封口并归档', { skipTickDrain: true })
      );
      return;
    }
    const stateLessonUrl = state.lessonUrl || normalizeLessonUrl(state.url || '');
    if (stateLessonUrl && stateLessonUrl !== tabLessonUrl) {
      switched = await enqueueLessonRotation(() =>
        switchAutoLessonSession(minimalLessonPageInfo({ ...tab, url: tabUrlRaw }))
      );
      state = (await readAutoState()) || state;
      if (!state || !state.active) return;
      nextSeq = switched ? 1 : (Number(state.capturedFrames) || 0) + 1;
    }
  }

  const pageInfo = await getPageInfo(state.tabId, {
    warmCaptions: switched !== null || state.captionsAttached !== true,
    includeCaptions: nextSeq === 1 || state.captionsAttached !== true
  });
  // P1-6: without the `tabs` permission Chrome may omit `tab.url` after a
  // cross-origin / chrome:// navigation. Probe through the content script, and
  // if it is unreachable treat the tab as gone instead of reusing the old URL.
  if (!tabUrlRaw) {
    const probedUrl = typeof pageInfo.url === 'string' ? pageInfo.url : '';
    if (!pageInfo.injectable || !probedUrl || !isLikelyLessonPageUrl(probedUrl)) {
      await enqueueLessonRotation(() =>
        markAutoStopped('已离开视频页（无法访问当前标签页），上一节已自动封口并归档', {
          skipTickDrain: true
        })
      );
      return;
    }
    const probedLessonUrl = normalizeLessonUrl(probedUrl);
    const stateLessonUrl = state.lessonUrl || normalizeLessonUrl(state.url || '');
    if (probedLessonUrl && stateLessonUrl && probedLessonUrl !== stateLessonUrl) {
      switched = await enqueueLessonRotation(() => switchAutoLessonSession(pageInfo));
      state = (await readAutoState()) || state;
      if (!state || !state.active) return;
      nextSeq = switched ? 1 : (Number(state.capturedFrames) || 0) + 1;
    }
  }
  const frameUrlRaw = (pageInfo.url || tabUrlRaw || '').trim();
  if (!frameUrlRaw || !isLikelyLessonPageUrl(frameUrlRaw)) {
    await enqueueLessonRotation(() =>
      markAutoStopped('已离开视频页，上一节已自动封口并归档', { skipTickDrain: true })
    );
    return;
  }
  // P1-5: always send the extension's canonical URL so the released v0.7.5
  // desktop groups cards/audio into one pack even though its own URL filter
  // does not strip web_location / share_from / w_rid / wts.
  const frameUrl = normalizeLessonUrl(frameUrlRaw) || frameUrlRaw;
  const lessonMeta = lessonMetaFromPageInfo(pageInfo, { url: frameUrlRaw });
  const preciseTitle = lessonMeta.title || pageInfo.title || tab.title || '';
  const lessonUrl = normalizeLessonUrl(frameUrlRaw);
  const currentLessonUrl = state.lessonUrl || normalizeLessonUrl(state.url || '');
  if (currentLessonUrl && lessonUrl && currentLessonUrl !== lessonUrl) {
    // The page's canonical URL may reveal a switch that chrome.tabs did not
    // expose (or refine the new target after an early tab-URL switch).
    switched = await enqueueLessonRotation(() => switchAutoLessonSession(pageInfo));
    state = (await readAutoState()) || state;
    if (!state || !state.active) return;
    nextSeq = switched ? 1 : (Number(state.capturedFrames) || 0) + 1;
  } else if (switched) {
    state = await enrichSwitchedLessonContext(
      state,
      pageInfo,
      switched.rotation && switched.rotation.nextOperationId
    );
    if (!state || !state.active) return;
    nextSeq = 1;
  }
  if (!lessonUrl) return;
  // P1-6 (round 2): a lesson page with no top-level <video> (iframe / Shadow
  // DOM player) keeps capturing the visible page — never auto-seal because of
  // the missing top-level video. Only a gentle hint is recorded.
  const noVideoHint = autoNoVideoHint(pageInfo);
  if (noVideoHint && state.lastError !== noVideoHint) {
    await updateAutoState((latest) =>
      Number(latest.sessionId) === Number(state.sessionId) ? { lastError: noVideoHint } : null
    );
    state = (await readAutoState()) || state;
  }
  // #250: cache the current lesson's total video duration on THIS session
  // only. A late metadata load upgrades null -> positive once; a switch has
  // already opened a fresh session with its own (or unknown) duration.
  const observedDurationSeconds = normalizeVideoDurationSeconds(pageInfo.duration);
  if (
    observedDurationSeconds !== null &&
    observedDurationSeconds !== normalizeVideoDurationSeconds(state.videoDurationSeconds)
  ) {
    await updateAutoState((latest) =>
      Number(latest.sessionId) === Number(state.sessionId)
        ? {
            videoDurationSeconds: observedDurationSeconds,
            durationSeconds: observedDurationSeconds
          }
        : null
    );
    state = (await readAutoState()) || {
      ...state,
      videoDurationSeconds: observedDurationSeconds
    };
  }
  const sessionState = state;
  const videoDurationSeconds =
    observedDurationSeconds !== null
      ? observedDurationSeconds
      : sessionVideoDurationSeconds(sessionState);
  const preOk = await verifyAutoCaptureTarget(sessionState, frameUrl);
  if (!preOk) {
    await updateAutoState((latest) => ({
      discardedFrames: (Number(latest.discardedFrames) || 0) + 1,
      lastError: '截屏前发现标签页/页面/会话已变化，已丢弃这一帧（未上传）'
    }));
    return;
  }
  const startedAt = Date.now();
  let image = '';
  let capturedAt = null;
  try {
    // Re-check AFTER the rate-limit wait and right before captureVisibleTab.
    image = await captureVisibleTabRateLimited(
      tab.windowId,
      { format: 'jpeg', quality: 82 },
      async () => {
        const allowed = await verifyAutoCaptureTarget(sessionState, frameUrl);
        if (allowed) capturedAt = nowIso();
        return allowed;
      }
    );
  } catch (error) {
    await updateAutoState((latest) => ({
      failedFrames: (Number(latest.failedFrames) || 0) + 1,
      lastError: `截图失败：${errText(error)}`
    }));
    return;
  }
  if (!image) {
    await updateAutoState((latest) => ({
      discardedFrames: (Number(latest.discardedFrames) || 0) + 1,
      lastError: '等待限频期间标签页/页面/会话已变化，已丢弃这一帧（未上传）'
    }));
    return;
  }
  // Post-capture verification: any drift discards the frame with zero upload.
  const postOk = await verifyAutoCaptureTarget(sessionState, frameUrl);
  if (!postOk) {
    await updateAutoState((latest) => ({
      discardedFrames: (Number(latest.discardedFrames) || 0) + 1,
      lastError: '截图后发现标签页/页面/会话已变化，已丢弃这一帧（未上传）'
    }));
    return;
  }
  const seq = nextSeq;
  // P1-7: the first frame may miss a cold-start caption extraction. The first
  // later frame that does carry captions attaches them exactly once.
  const pageCaptionCount = Array.isArray(pageInfo.captions) ? pageInfo.captions.length : 0;
  const attachCaptions =
    sessionState.captionsAttached !== true && (nextSeq === 1 || pageCaptionCount > 0);
  // P0-1: register the in-flight placeholder BEFORE buildFramePreview /
  // createImageBitmap / dedup / upload. A switch or promote that lands during
  // any of those awaits must see this frame as pending for its session.
  // P0 (round 2 #3): the reservation AND the first pending-count sync are both
  // inside try/finally so a storage failure can never leave the in-memory
  // reservation locked forever without a journal/network attempt.
  const frameUpload = registerAutoFrameUpload(sessionState.sessionId, seq);
  if (!frameUpload) return;
  let operationId = '';
  let holdForRetry = false;
  let journalDisposition = 'none';
  let confirmedCardId = null;
  try {
    await syncPendingFrameUploadCount(sessionState.sessionId);
    // Live observable preview + smart frame dedup. Both degrade gracefully when
    // createImageBitmap / OffscreenCanvas are unavailable.
    const preview = await buildFramePreview(image);
    if (sessionState.smartFrameDedup !== false && nextSeq > 1) {
      const tickMs = Date.parse(sessionState.lastTickAt || sessionState.lastCaptureAt || '');
      const elapsedSeconds = Number.isFinite(tickMs)
        ? Math.max(1, (Date.now() - tickMs) / 1000)
        : clampInterval(sessionState.intervalSeconds);
      const playbackRate = Math.max(1, Number(pageInfo.playbackRate) || 1);
      const jumped =
        typeof sessionState.lastCaptureT === 'number' && typeof pageInfo.t === 'number'
          ? seekJumped(sessionState.lastCaptureT, pageInfo.t, elapsedSeconds * playbackRate)
          : false;
      const decision = shouldCaptureFrame({
        first: false,
        prevSignature: sessionState.lastFrameSignature || null,
        nextSignature: preview.signature,
        sensitivity: sessionState.dedupSensitivity,
        seekJump: jumped
      });
      if (!decision.capture) {
        await enqueueAutoStateMutation((latest) => {
          if (
            !latest ||
            !latest.active ||
            Number(latest.sessionId) !== Number(sessionState.sessionId)
          ) {
            return null;
          }
          return {
            state: {
              ...latest,
              skippedDuplicates: (Number(latest.skippedDuplicates) || 0) + 1,
              lastSkippedAt: nowIso(),
              lastTickAt: nowIso(),
              lastDiffScore: decision.score,
              lastCaptureT:
                typeof pageInfo.t === 'number' && Number.isFinite(pageInfo.t)
                  ? pageInfo.t
                  : (latest.lastCaptureT ?? null)
            }
          };
        });
        return;
      }
    }
    const viewport = pageInfo.viewport || { width: 0, height: 0 };
    const dpr = Number(pageInfo.dpr) || 1;
    // P2-1: prefer the REAL decoded screenshot dimensions over a viewport×dpr
    // guess when the bitmap could be decoded.
    const decodedWidth =
      preview && Number.isFinite(Number(preview.width)) && Number(preview.width) > 0
        ? Math.round(Number(preview.width))
        : Math.round(viewport.width * dpr);
    const decodedHeight =
      preview && Number.isFinite(Number(preview.height)) && Number(preview.height) > 0
        ? Math.round(Number(preview.height))
        : Math.round(viewport.height * dpr);
    operationId = newAutoFrameOperationId(sessionState.sessionId, seq);
    frameUpload.operationId = operationId;
    const body = {
      label: AUTO_LABEL,
      source: 'extension',
      transport: 'http-json',
      operationId,
      // D11: the real capture instant, independent of when upload finishes.
      capturedAt: capturedAt || nowIso(),
      // E01: auto screenshots live on the independent distill track.
      track: 'distill',
      // P0-1: the same external capture-session string as the audio sidecar
      // and the promote payload (never the bare local numeric id).
      sessionId: captureSessionKeyForEntry(sessionState),
      ...(videoDurationSeconds !== null
        ? { durationSeconds: videoDurationSeconds, videoDurationSeconds }
        : {}),
      url: frameUrl,
      title: preciseTitle,
      course: lessonMeta.course,
      lessonTitle: lessonMeta.lessonTitle,
      t: pageInfo.t ?? null,
      rect: {
        css: { x: 0, y: 0, width: viewport.width, height: viewport.height },
        viewport,
        dpr,
        output: {
          width: decodedWidth,
          height: decodedHeight
        },
        note: 'full viewport auto capture'
      },
      image,
      captions: attachCaptions ? pageInfo.captions || [] : null,
      captionsTruncated: attachCaptions ? pageInfo.captionsTruncated === true : false,
      captionCoverageSeconds:
        attachCaptions && typeof pageInfo.captionCoverageSeconds === 'number'
          ? pageInfo.captionCoverageSeconds
          : null,
      captionIntervals:
        attachCaptions && Array.isArray(pageInfo.captionIntervals)
          ? pageInfo.captionIntervals
          : null,
      pageInfo: compactPageInfo(pageInfo),
      autoDistill: {
        kind: 'web_distill',
        sessionId: captureSessionKeyForEntry(sessionState),
        seq,
        intervalSeconds: sessionState.intervalSeconds,
        smartFrameDedup: sessionState.smartFrameDedup !== false,
        withAudio: sessionState.withAudio === true,
        capturedAt: nowIso()
      },
      stats: { mode: AUTO_LABEL, captureMs: Date.now() - startedAt }
    };
    // P0-2: persist the exact request + stable operationId BEFORE the network
    // call. P1 (round 2 #6): a full journal refuses to evict older unsettled
    // entries; reconcile first, then pause capturing with an explicit warning.
    const journalEntry = {
      operationId,
      sessionId: sessionState.sessionId,
      seq,
      createdAt: nowIso(),
      replayable: true,
      body
    };
    let journalWrite = await writeFrameJournalEntry({
      ...journalEntry,
      targetOrigin: frameJournalTargetOrigin(settings.receiverUrl)
    });
    if (journalWrite.full) {
      await ensureFrameJournalReconciled();
      journalWrite = await writeFrameJournalEntry({
        ...journalEntry,
        targetOrigin: frameJournalTargetOrigin(settings.receiverUrl)
      });
    }
    if (!journalWrite.persisted) {
      const message = journalWrite.full
        ? '待对账截图日志已满（最多 4 条 / 4 MiB）：已暂停新截帧，等待旧帧对账完成后再继续'
        : '截图日志写入失败（存储不可用或配额已满）：已暂停新截帧，待存储恢复后继续';
      await updateAutoState((latest) =>
        Number(latest.sessionId) === Number(sessionState.sessionId) ? { lastError: message } : null
      );
      return;
    }
    const res = await apiRequest(settings, '/api/capture', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      timeoutMs: CAPTURE_TIMEOUT_MS
    });
    const classified = classifyCaptureResponse(res);
    let settlementOptions;
    if (classified.kind === 'confirmed') {
      confirmedCardId = classified.cardId;
      journalDisposition = 'verify';
      settlementOptions = {
        success: true,
        remaining: effectivePendingFrameCount(sessionState.sessionId, {
          excludeUploadId: frameUpload.uploadId,
          excludeOperationId: operationId
        }),
        operationId,
        cardId: classified.cardId,
        anchor: classified.anchor,
        capturedAt: capturedAt || nowIso(),
        seq,
        t: pageInfo.t,
        preview,
        attachedCaptions: attachCaptions && pageCaptionCount > 0,
        hint: noVideoHint || null
      };
    } else if (classified.kind === 'rejected') {
      journalDisposition = 'reject';
      settlementOptions = {
        success: false,
        remaining: effectivePendingFrameCount(sessionState.sessionId, {
          excludeUploadId: frameUpload.uploadId,
          excludeOperationId: operationId
        }),
        operationId,
        error: classified.error,
        hint: noVideoHint || null
      };
    } else {
      // P0 (round 2 #1): timeout / disconnect / 5xx / missing cardId is an
      // UNKNOWN outcome. Keep the original operationId journal and pending
      // reservation until a later replay/restart reconciliation resolves it.
      journalDisposition = 'keep';
      settlementOptions = {
        success: false,
        unknownResult: true,
        remaining: effectivePendingFrameCount(sessionState.sessionId, {
          excludeUploadId: frameUpload.uploadId
        }),
        operationId,
        error: classified.error,
        hint: noVideoHint || null
      };
    }
    const fallbackSnapshot = autoSessionSnapshot(sessionState, sessionState.stoppedAt || nowIso());
    try {
      // P0-6/P1-3/P0-1: settle inside the serial queue against the LATEST state.
      // `applyFrameResultToAutoState` can reinstate a sealed/promoted session,
      // so a server-confirmed cardId is never silently dropped.
      await enqueueAutoStateMutation((latest) => {
        if (!latest) return null;
        // A late frame is still valid after `stoppingAutoSessionId` expires:
        // the target is matched by sessionId, never by whichever lesson is
        // current. A server-confirmed cardId is always applied (even if the
        // session has to be reinstated from the fallback below).
        if (!autoTickResultAcceptable(latest, sessionState.sessionId, stoppingAutoSessionId)) {
          if (settlementOptions.success !== true) return null;
        }
        const updated = applyFrameResultToAutoState(
          latest,
          sessionState.sessionId,
          settlementOptions,
          fallbackSnapshot
        );
        return updated ? { state: updated } : null;
      });
    } catch (writeError) {
      // P1-7: storage write failed after retry. Keep the in-flight record and
      // journal entry alive; the next successful mutation replays this
      // settlement (and boot can replay the journal after a restart).
      holdForRetry = true;
      pendingFrameSettlements.set(frameUpload.uploadId, {
        uploadId: frameUpload.uploadId,
        record: frameUpload,
        sessionId: sessionState.sessionId,
        operationId,
        options: settlementOptions,
        fallback: fallbackSnapshot,
        journalDisposition
      });
      throw writeError;
    }
    await refreshBadge();
  } finally {
    if (!holdForRetry) {
      // Keep the record unsettled until its cardId or failure state has been
      // persisted, so promote can never observe a zero pending count prematurely.
      settleAutoFrameUpload(frameUpload);
      try {
        if (journalDisposition === 'verify' && operationId) {
          // P0 (round 2 #2): never delete the journal until the cardId is
          // verified in the persisted autoState. A storage.get failure
          // propagates and keeps the journal for a later reconciliation.
          await finalizeFrameJournalAfterConfirm(
            operationId,
            sessionState.sessionId,
            confirmedCardId
          );
        } else if (journalDisposition === 'reject' && operationId) {
          await removeFrameJournalEntry(operationId);
        }
        // 'keep' / 'none': the journal entry is intentionally preserved.
      } finally {
        // P1-3: deregistration and the persisted pending count must agree
        // strictly (journal-backed pending entries are included).
        await syncPendingFrameUploadCount(sessionState.sessionId);
        if (journalDisposition === 'verify' || journalDisposition === 'reject') {
          void requestAutoArchive('frame-settled', { includeStopped: true, force: true });
        }
      }
    }
  }
}

async function handleAutoStart(message) {
  const tabId = Number(message.tabId);
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { ok: false, error: '找不到当前标签页' };
  }
  if (!/^https?:/i.test(tab.url || '')) {
    return { ok: false, error: '当前页面不支持自动截图（仅 http/https 视频页）' };
  }
  if (!isLikelyLessonPageUrl(tab.url || '')) {
    return { ok: false, error: '当前页面没有可用视频：请打开视频后再开启一键蒸馏' };
  }
  const settings = await loadSettings();
  if (!settings.token) {
    return { ok: false, error: '尚未配置本地令牌：请先在 Popup 连接配置区保存 StudyDesk 本地令牌' };
  }
  const previous = await readAutoState();
  if (previous && previous.active) {
    return { ok: true, state: previous, alreadyActive: true };
  }
  const pickBoolean = (value, fallback) => (typeof value === 'boolean' ? value : fallback === true);
  const withAudio = pickBoolean(message.withAudio, settings.syncAudioWithDistill !== false);
  const smartDedup = pickBoolean(message.smartDedup, settings.smartFrameDedup !== false);
  const autoPromote = pickBoolean(message.autoPromote, settings.autoPromoteOnStop !== false);
  const dedupSensitivity = normalizeSensitivity(message.sensitivity || settings.dedupSensitivity);
  const intervalSeconds = clampInterval(
    message.intervalSeconds === undefined || message.intervalSeconds === null
      ? settings.autoIntervalSeconds
      : message.intervalSeconds
  );
  const pageInfo = await getPageInfo(tabId, { warmCaptions: true, includeCaptions: true });
  const lessonMeta = lessonMetaFromPageInfo(pageInfo, {
    url: pageInfo.url || tab.url || ''
  });
  // P0-6/P1-3: build the new run on the LATEST persisted state inside the
  // serial queue so a late frame/audio settlement that landed during
  // getPageInfo is carried into completedSessions instead of overwritten.
  const startedOutcome = await enqueueAutoStateMutation((latest) => {
    if (latest && latest.active) {
      return { state: latest, value: { alreadyActive: true } };
    }
    const base = latest || previous;
    const sessionId = base && base.sessionId ? Number(base.sessionId) + 1 : 1;
    // P0-1: generate the single external identity ONCE, persist it with the
    // session, and reuse it for audio/frames/promote for the whole lesson.
    const captureSessionId = newAutoCaptureSessionKey(sessionId);
    const carriedSessions = [];
    const previousCompleted = Array.isArray(base && base.completedSessions)
      ? base.completedSessions
      : [];
    for (const session of previousCompleted) {
      const pendingFrames = Math.max(
        Number(session && session.pendingFrameUploads) || 0,
        Number(session && session.pendingFrameCount) || 0,
        effectivePendingFrameCount(session && session.sessionId)
      );
      if (
        pendingFrames > 0 ||
        (session && session.audioPending === true) ||
        hasSealedMaterial({ ...(session || {}), pendingFrameUploads: pendingFrames })
      ) {
        carriedSessions.push({
          ...session,
          pendingFrameUploads: pendingFrames,
          pendingFrameCount: pendingFrames
        });
      }
    }
    if (base) {
      const pendingFrames = Math.max(
        Number(base.pendingFrameUploads) || 0,
        Number(base.pendingFrameCount) || 0,
        effectivePendingFrameCount(base.sessionId)
      );
      const alreadyCarried = carriedSessions.some(
        (session) => Number(session.sessionId) === Number(base.sessionId)
      );
      const baseSnapshot = autoSessionSnapshot(base, base.stoppedAt || nowIso());
      const basePromoted = isSessionAlreadyPromoted(base, baseSnapshot);
      if (
        !alreadyCarried &&
        !basePromoted &&
        (pendingFrames > 0 || hasSealedMaterial(baseSnapshot))
      ) {
        carriedSessions.push({
          ...baseSnapshot,
          pendingFrameUploads: pendingFrames,
          pendingFrameCount: pendingFrames
        });
      }
    }
    const state = {
      active: true,
      sessionId,
      captureSessionId,
      rotationGeneration: (Number(base && base.rotationGeneration) || 0) + 1,
      tabId,
      windowId: tab.windowId,
      url: pageInfo.url || tab.url || '',
      lessonUrl: normalizeLessonUrl(pageInfo.url || tab.url || ''),
      title: lessonMeta.title || pageInfo.title || tab.title || '',
      course: lessonMeta.course,
      lessonTitle: lessonMeta.lessonTitle,
      intervalSeconds,
      withAudio,
      // #250: cache this session's own total video duration (positive finite
      // only; unknown stays null so no fake 0 is ever sent).
      videoDurationSeconds: normalizeVideoDurationSeconds(pageInfo.duration),
      smartFrameDedup: smartDedup,
      dedupSensitivity,
      autoPromote,
      audio: null,
      audioLabel: null,
      audioError: null,
      audioCardId: null,
      audioCardIds: [],
      audioAnchor: null,
      audioDurationMs: null,
      audioPending: false,
      audioStoppedAt: null,
      startedAt: nowIso(),
      stoppedAt: null,
      lastCaptureAt: null,
      lastTickAt: nowIso(),
      lastCaptureT: null,
      lastFrameSignature: null,
      captionsAttached: false,
      captionsTruncated: false,
      capturedFrames: 0,
      skippedDuplicates: 0,
      failedFrames: 0,
      pendingFrameUploads: 0,
      pendingFrameCount: 0,
      unreconciledFrameCount: 0,
      discardedFrames: 0,
      recentThumbs: [],
      cardIds: [],
      completedSessions: carriedSessions,
      sealedSessions: normalizeSealedArchive(base && base.sealedSessions),
      lastError: null,
      lastCardId: null,
      lastAnchor: null,
      promotedAt: null,
      promotedTaskId: null,
      promotedTaskIds: [],
      promotedTask: null,
      promotedFrameCount: 0,
      promotedSessionId: null
    };
    return { state, value: { sessionId, captureSessionId } };
  });
  if (startedOutcome.value && startedOutcome.value.alreadyActive) {
    return { ok: true, state: startedOutcome.state, alreadyActive: true };
  }
  const state = startedOutcome.state;
  const sessionId = Number(state.sessionId);
  const captureSessionId = captureSessionKeyForEntry(state);
  startAutoTimers(intervalSeconds);
  if (withAudio) {
    let streamId = typeof message.streamId === 'string' ? message.streamId : '';
    let audioError = '';
    // P1-8: prewarm the offscreen document + page probe FIRST; only inside
    // handleRecordStart (right before handing off) is the one-shot streamId
    // obtained and immediately consumed.
    try {
      await ensureOffscreen();
    } catch (error) {
      audioError = `录音未启动：${errText(error)}（仅画面自动截帧）`;
    }
    if (!audioError) {
      const audioRes = await handleRecordStart({
        tabId,
        ...(streamId ? { streamId } : {}),
        prefetchedPageInfo: pageInfo,
        ensureOffscreenReady: true,
        label: `distill-audio-${Date.now()}`,
        sessionId: captureSessionId,
        localSessionId: sessionId,
        kind: 'web_distill',
        track: 'distill',
        audioOnly: true,
        hasImage: false,
        videoDurationSeconds: normalizeVideoDurationSeconds(pageInfo.duration),
        ...(typeof pageInfo.t === 'number' && Number.isFinite(pageInfo.t)
          ? { videoStartSeconds: pageInfo.t }
          : {})
      });
      if (audioRes && audioRes.ok) {
        await updateAutoState((latest) =>
          Number(latest.sessionId) === sessionId
            ? {
                audio: {
                  active: true,
                  label: audioRes.label,
                  ownerId: audioRes.ownerId,
                  operationId: audioRes.operationId,
                  sessionId: captureSessionId,
                  localSessionId: sessionId,
                  startedAt: audioRes.startedAt,
                  startedAtSeconds:
                    typeof audioRes.startedAtSeconds === 'number' &&
                    Number.isFinite(audioRes.startedAtSeconds)
                      ? audioRes.startedAtSeconds
                      : null,
                  playbackRate: playbackRateFor(pageInfo.playbackRate)
                },
                audioError: null
              }
            : null
        );
      } else {
        audioError = `录音未启动：${(audioRes && audioRes.error) || '未知错误'}（仅画面自动截帧）`;
        await updateAutoState((latest) =>
          Number(latest.sessionId) === sessionId ? { audio: null, audioError } : null
        );
      }
    } else {
      await updateAutoState((latest) =>
        Number(latest.sessionId) === sessionId
          ? { audio: null, audioError: audioError || '录音未启动：无法获取标签页音频流（仅画面自动截帧）' }
          : null
      );
    }
  }
  await refreshBadge();
  const carriedSessionsCount = Array.isArray(state.completedSessions)
    ? state.completedSessions.length
    : 0;
  if (autoPromote && carriedSessionsCount > 0) {
    void requestAutoArchive('auto-start', { force: true });
  }
  await autoTick(sessionId);
  return { ok: true, state: (await readAutoState()) || state };
}

/** P1-3: bounded wait for the autoTick that is already uploading a frame. */
async function drainInFlightAutoTick(timeoutMs = AUTO_STOP_DRAIN_TIMEOUT_MS) {
  const pending = inFlightAutoTickPromise;
  if (!pending) return false;
  try {
    await Promise.race([
      pending.then(
        () => undefined,
        () => undefined
      ),
      sleep(timeoutMs)
    ]);
  } catch {
    /* a failed frame must never block stopping */
  }
  return true;
}

/**
 * P0-6: when the tab's lesson URL changes during unified recording, seal
 * Lesson A's audio under A's frozen metadata and rebind the SAME live tab
 * stream to Lesson B inside the offscreen recorder. If the rotation itself
 * fails we stop the recorder instead — Lesson B audio must never be uploaded
 * with Lesson A's url/title/captions.
 *
 * P0-2: a screenshots-only session (withAudio === false) or a session with no
 * EXPLICIT audio owner must never rotate — and must never fall back to
 * whichever global recording happens to be active (a manual recording in
 * another tab). Ownership is proven against the authoritative offscreen STATE
 * (ownerId + tabId + operationId + sessionId) before any rotate, and once
 * more by offscreen itself.
 */
async function rotateLessonAudioForSwitch(
  state,
  nextSessionId,
  initialPageInfo,
  nextCaptureSessionId = ''
) {
  if (!state || state.withAudio !== true) return { ok: false, skipped: true, cardIds: [] };
  // P1-3: after a SW restart rebuild the clip-clock/caption context before
  // freezing Lesson A's tail metadata.
  if (!currentRecordingOwnerId) {
    await restoreRecordingContextOnce().catch(() => false);
  }
  const tabId = Number(state.tabId);
  const audioState = state.audio && typeof state.audio === 'object' ? state.audio : {};
  const ownerId = typeof audioState.ownerId === 'string' ? audioState.ownerId.trim() : '';
  const expectedOperationId =
    typeof audioState.operationId === 'string' ? audioState.operationId.trim() : '';
  if (!tabId || !ownerId) return { ok: false, skipped: true, cardIds: [] };
  // The SW's own module-level context must agree when present (after a SW
  // restart it is absent, and the offscreen STATE below is authoritative).
  if (currentRecordingOwnerId && currentRecordingOwnerId !== ownerId) {
    return { ok: false, skipped: true, cardIds: [] };
  }
  if (currentRecordingTabId && Number(currentRecordingTabId) !== tabId) {
    return { ok: false, skipped: true, cardIds: [] };
  }
  let recordState = null;
  try {
    recordState = await handleRecordState();
  } catch {
    recordState = null;
  }
  const activeRecording = recordState && recordState.active ? recordState.active : null;
  if (!activeRecording) return { ok: false, skipped: true, cardIds: [] };
  if (!recordingOwnedByAutoSession(activeRecording, state, { ownerId, tabId })) {
    return { ok: false, skipped: true, cardIds: [] };
  }
  if (currentRecordingOperationId && expectedOperationId && currentRecordingOperationId !== expectedOperationId) {
    return { ok: false, skipped: true, cardIds: [] };
  }
  const info = initialPageInfo && typeof initialPageInfo === 'object' ? initialPageInfo : {};
  const nextUrl = typeof info.url === 'string' ? info.url : '';
  if (!nextUrl) return { ok: false, skipped: true, cardIds: [] };
  // The recorder must still be actually recording (not finishing/interrupted).
  if (activeRecording.uploading === true || activeRecording.recorderState === 'inactive') {
    return { ok: false, skipped: true, cardIds: [] };
  }

  // P0-6: freeze Lesson A synchronously from cached state. No content-script
  // round trip and no upload wait may occur before the recorder rotates.
  const frozenCaptions = (
    Array.isArray(currentRecordingCaptions) ? currentRecordingCaptions : []
  ).map((cue) => (cue && typeof cue === 'object' ? { ...cue } : cue));
  const frozenCaptionIntervals = (
    Array.isArray(currentRecordingCaptionIntervals) ? currentRecordingCaptionIntervals : []
  ).map((interval) => (Array.isArray(interval) ? [interval[0], interval[1]] : interval));
  const frozenSessionId = captureSessionKeyForEntry(state);
  const frozenLabel =
    currentRecordingLabel ||
    (typeof audioState.label === 'string' && audioState.label) ||
    state.audioLabel ||
    `distill-audio-${Date.now()}`;
  const frozenOperationId =
    currentRecordingOperationId ||
    (typeof audioState.operationId === 'string' && audioState.operationId) ||
    newOperationId();
  // P0-6/#248: freeze Lesson A's own video duration (never Lesson B's) and
  // the cached slice video boundary if a clock is available.
  const sliceClock =
    currentSegmentClock && currentSegmentClock.ownerId === ownerId ? currentSegmentClock : null;
  const frozenDurationSeconds = sessionVideoDurationSeconds(state);
  const frozenVideoStart =
    finiteNonNegativeSeconds(sliceClock && sliceClock.videoStartSeconds) ??
    finiteNonNegativeSeconds(audioState.startedAtSeconds);
  const frozenVideoEndCandidate = finiteNonNegativeSeconds(state.lastCaptureT);
  const frozenVideoEnd =
    frozenVideoStart !== null &&
    frozenVideoEndCandidate !== null &&
    frozenVideoEndCandidate >= frozenVideoStart
      ? frozenVideoEndCandidate
      : null;
  const frozenPlaybackRate =
    playbackRateFor(sliceClock && sliceClock.playbackRate) ??
    playbackRateFor(audioState.playbackRate);
  const frozenLessonMeta = {
    label: frozenLabel,
    source: 'extension',
    transport: 'ws',
    kind: 'web_distill',
    track: 'distill',
    audioOnly: true,
    hasImage: false,
    operationId: frozenOperationId,
    capturedAt: audioState.startedAt || state.startedAt || nowIso(),
    sessionId: frozenSessionId,
    url:
      normalizeLessonUrl(state.url || state.lessonUrl || '') || state.url || state.lessonUrl || '',
    title: state.title || '',
    course: state.course || state.title || '',
    lessonTitle: state.lessonTitle || state.title || '',
    t: null,
    captions: frozenCaptions.length > 0 ? frozenCaptions : null,
    captionsTruncated: currentRecordingCaptionsTruncated === true,
    captionCoverageSeconds: captionCoverageSecondsFor(frozenCaptions),
    captionIntervals: frozenCaptionIntervals
  };
  if (frozenDurationSeconds !== null) {
    frozenLessonMeta.durationSeconds = frozenDurationSeconds;
    frozenLessonMeta.videoDurationSeconds = frozenDurationSeconds;
  }
  const finalMetaPatch = {
    captions: frozenCaptions,
    captionIntervals: frozenCaptionIntervals,
    captionsTruncated: currentRecordingCaptionsTruncated === true,
    captionCoverageSeconds: captionCoverageSecondsFor(frozenCaptions),
    ...(frozenVideoStart !== null
      ? {
          startedAtSeconds: frozenVideoStart,
          videoStartSeconds: frozenVideoStart,
          t: frozenVideoStart
        }
      : {}),
    ...(frozenVideoEnd !== null
      ? { endedAtSeconds: frozenVideoEnd, videoEndSeconds: frozenVideoEnd }
      : {}),
    ...(frozenPlaybackRate !== null ? { playbackRate: frozenPlaybackRate } : {})
  };

  const nextLessonMeta = lessonMetaFromPageInfo(info, { url: nextUrl });
  const nextOperationId = newOperationId();
  const capturedAt = nowIso();
  const recordingGenerationAtRotate = currentRecordingGeneration;
  const nextVideoStartSeconds =
    typeof info.t === 'number' && Number.isFinite(info.t) ? info.t : null;
  const nextPlaybackRate = playbackRateFor(info.playbackRate);
  const nextSessionKey =
    typeof nextCaptureSessionId === 'string' && nextCaptureSessionId.trim()
      ? nextCaptureSessionId.trim()
      : captureSessionKeyForEntry({ sessionId: nextSessionId, captureSessionId: '' });
  const nextMeta = {
    label: frozenLabel,
    source: 'extension',
    transport: 'ws',
    kind: 'web_distill',
    track: 'distill',
    audioOnly: true,
    hasImage: false,
    operationId: nextOperationId,
    capturedAt,
    sessionId: nextSessionKey,
    localSessionId: nextSessionId,
    tabId,
    ...lessonAudioIdentity(info),
    title: nextLessonMeta.title || info.title || '',
    course: nextLessonMeta.course,
    lessonTitle: nextLessonMeta.lessonTitle,
    ...(nextVideoStartSeconds !== null
      ? { videoStartSeconds: nextVideoStartSeconds, t: nextVideoStartSeconds }
      : {}),
    ...(nextPlaybackRate !== null ? { playbackRate: nextPlaybackRate } : {}),
    stats: { imageSource: 'lesson-switch' },
    recording: {
      startedAt: capturedAt,
      startedAtSeconds: nextVideoStartSeconds,
      monitor: true,
      operationId: nextOperationId
    }
  };
  let res = null;
  try {
    res = await sendToOffscreen(
      {
        type: 'SD_OFFSCREEN_ROTATE_LESSON',
        ownerId,
        tabId,
        url: nextUrl,
        title: info.title || '',
        lessonUrl: normalizeLessonUrl(nextUrl),
        expectedSessionId: frozenSessionId,
        expectedOperationId,
        requireAutoTrack: true,
        frozenLessonMeta,
        finalMetaPatch,
        operationId: nextOperationId,
        segmentOperationIdPrefix: nextOperationId,
        meta: nextMeta
      },
      ROTATE_LESSON_TIMEOUT_MS
    );
  } catch (error) {
    res = { ok: false, error: errText(error) };
  }
  if (res && res.ok) {
    // P1-1: if the recorder was stopped/restarted while ROTATE was awaiting,
    // never resurrect stale module-level recording state.
    if (currentRecordingGeneration !== recordingGenerationAtRotate) {
      return {
        ok: true,
        rotated: true,
        stale: true,
        audioPending: false,
        cardIds: mergeCardIds(
          Array.isArray(res.cardIds) ? res.cardIds : [],
          collectAudioCardIds(res)
        ),
        durationMs: Number.isFinite(Number(res.durationMs)) ? Number(res.durationMs) : null,
        anchor: res.anchor || null,
        nextOperationId,
        segments: Array.isArray(res.segments) ? res.segments : [],
        segmentError: null
      };
    }
    currentRecordingLabel = frozenLabel;
    currentRecordingOwnerId = ownerId;
    currentRecordingTabId = tabId;
    currentRecordingOperationId = nextOperationId;
    currentRecordingCaptions = Array.isArray(info.captions) ? info.captions : [];
    currentRecordingCaptionIntervals = Array.isArray(info.captionIntervals)
      ? info.captionIntervals
      : [];
    currentRecordingCaptionsTruncated = info.captionsTruncated === true;
    currentRecordingCaptionTrackId =
      typeof info.captionTrackId === 'string' ? info.captionTrackId : '';
    currentRecordingCaptionGeneration = Number.isFinite(Number(info.captionGeneration))
      ? Number(info.captionGeneration)
      : null;
    currentRecordingLessonUrl = normalizeLessonUrl(nextUrl);
    currentSegmentClock = {
      ownerId,
      tabId,
      operationId: nextOperationId,
      startedAtMs: Date.now(),
      segments: 0,
      videoStartSeconds: nextVideoStartSeconds,
      playbackRate: nextPlaybackRate,
      sessionId: nextSessionKey
    };
    currentRecordingLocalSessionId = nextSessionId;
    currentRecordingAutoTrack = true;
    currentRecordingClockUnknown = false;
    await saveRecordingContextCheckpoint({
      segmentStartedAtMs: currentSegmentClock.startedAtMs
    }).catch(() => false);
    // Hydration of B's captions/fine metadata happens after the recorder has
    // already switched and must never gate the rotation response.
    void startRateTimelineCapture(tabId, nextOperationId);
    void patchCaptionsDuringRecording(tabId, frozenLabel, nextOperationId);
    return {
      ok: true,
      rotated: true,
      audioPending:
        res.audioPending === true ||
        Number(res.backgroundUploads) > 0 ||
        Number(res.pendingUploads) > 0,
      cardIds: mergeCardIds(
        Array.isArray(res.cardIds) ? res.cardIds : [],
        collectAudioCardIds(res)
      ),
      durationMs: Number.isFinite(Number(res.durationMs)) ? Number(res.durationMs) : null,
      anchor: res.anchor || null,
      nextOperationId,
      segments: Array.isArray(res.segments) ? res.segments : [],
      segmentError: res.allSegmentsOk === false ? res.segmentError || '部分分片上传失败' : null
    };
  }

  // Ownership/staleness refusals never stop anything: the recorder belongs to
  // another session (or already moved on), so only the screenshot session is
  // switched. Only a genuine failure of OUR rotation stops our own recorder.
  const refused =
    res &&
    typeof res === 'object' &&
    (res.code === 'not_owner' ||
      res.code === 'not_automatic' ||
      res.code === 'context_mismatch' ||
      res.code === 'stale_lesson');
  if (refused) {
    return {
      ok: false,
      skipped: true,
      refused: true,
      cardIds: [],
      error: res.error || '录音归属校验未通过，已仅切换截图会话'
    };
  }

  // The rotation failed: never keep recording Lesson B under Lesson A's meta.
  const rotateError = (res && res.error) || '讲次切换时录音切换失败';
  let stopped = null;
  try {
    stopped = await handleRecordStop({ ownerId });
  } catch (error) {
    stopped = { ok: false, error: errText(error) };
  }
  // P1 (round 2 #8): the ROTATE reply can be lost/timed out AFTER offscreen
  // already rebound the recorder to Lesson B. `stop` then returns B's tail
  // (sessionId auto-2). Route strictly by stopped.sessionId: B's tail belongs
  // to B, never to A just because A is still the persisted top-level session.
  const stoppedSessionId = autoSessionIdFromKey(stopped && stopped.sessionId);
  const stoppedLocalSessionId = stopped && stopped.localSessionId ? Number(stopped.localSessionId) : null;
  const stoppedBelongsToA =
    (stoppedLocalSessionId ?? stoppedSessionId) === null ||
    (stoppedLocalSessionId ?? stoppedSessionId) === Number(state.sessionId);
  const stoppedBelongsToNext =
    (stoppedLocalSessionId ?? stoppedSessionId) !== null &&
    (stoppedLocalSessionId ?? stoppedSessionId) === Number(nextSessionId);
  const foreignAudio =
    (stoppedLocalSessionId ?? stoppedSessionId) !== null &&
    (stoppedLocalSessionId ?? stoppedSessionId) !== Number(state.sessionId)
      ? [
          {
            sessionId: stoppedLocalSessionId ?? stoppedSessionId,
            result: stopped || {},
            stillPending: !!(stopped && stopped.pending)
          }
        ]
      : [];
  return {
    ok: false,
    skipped: false,
    error: rotateError,
    stopped: true,
    // If the reply was lost after B started, A's background audio upload is
    // unconfirmed → keep A pending until its settle/retry arrives.
    audioPending: stoppedBelongsToNext
      ? true
      : !!(res && res.audioPending) || (stoppedBelongsToA && !!(stopped && stopped.pending)),
    cardIds: mergeCardIds(
      Array.isArray(res && res.cardIds) ? res.cardIds : [],
      stoppedBelongsToA ? collectAudioCardIds(stopped) : []
    ),
    durationMs:
      stoppedBelongsToA && stopped && Number.isFinite(Number(stopped.durationMs))
        ? Number(stopped.durationMs)
        : null,
    anchor: stoppedBelongsToA ? (stopped && stopped.anchor) || null : null,
    foreignAudio,
    stoppedLocalSessionId,
    stoppedSessionId,
    stoppedResult: stopped
  };
}

async function handleAutoStop() {
  if (autoStopInFlightPromise) return await autoStopInFlightPromise;
  const run = runHandleAutoStop()
    .catch(async (error) => {
      await restoreAutoTimersIfActive();
      throw error;
    })
    .finally(() => {
      if (autoStopInFlightPromise === run) autoStopInFlightPromise = null;
    });
  autoStopInFlightPromise = run;
  return await run;
}

async function runHandleAutoStop() {
  stopAutoTimers();
  let wasActive = false;
  // P0-6: mark inactive inside the serial queue first so no NEW rotation can
  // start, then wait for an already in-flight rotation to commit before we
  // seal the session (so we stop the lesson the offscreen recorder is on).
  await enqueueAutoStateMutation((latest) => {
    if (!latest) return null;
    wasActive = latest.active === true;
    return {
      state: { ...latest, active: false, stoppedAt: latest.stoppedAt || nowIso() }
    };
  });
  await lessonRotationChain;
  const state = await readAutoState();
  if (!state) return { ok: true, state: null };
  stoppingAutoSessionId = state.sessionId ?? null;
  await refreshBadge();
  try {
    // P1-3: an already-in-flight autoTick may have uploaded a frame. Let it
    // land its cardId on this stopping session BEFORE we seal/promote.
    await drainInFlightAutoTick();
  } finally {
    stoppingAutoSessionId = null;
  }
  // P1-3: recompute pending from the LIVE upload registry inside the queue;
  // a frame that settled concurrently has already been merged and removed.
  const drainedOutcome = await enqueueAutoStateMutation((latest) => {
    if (!latest) return null;
    const pendingFrames = effectivePendingFrameCount(latest.sessionId);
    return {
      state: {
        ...latest,
        active: false,
        stoppedAt: latest.stoppedAt || nowIso(),
        pendingFrameUploads: pendingFrames,
        pendingFrameCount: pendingFrames,
        rotationGeneration: (Number(latest.rotationGeneration) || 0) + 1
      },
      stopped: true
    };
  });
  let next = drainedOutcome.state;

  // Unified distill: stop the paired tab audio recording (only when this
  // distill session owns it) and wait for its final upload to settle.
  let audio = null;
  const ownsAudio = await autoDistillOwnsRecording(state);
  if (ownsAudio) {
    const stopPromise = (async () => {
      try {
        return await handleRecordStop();
      } catch (error) {
        return { ok: false, error: errText(error) };
      }
    })();
    audioStopInFlightPromise = stopPromise;
    try {
      audio = await stopPromise;
    } finally {
      if (audioStopInFlightPromise === stopPromise) audioStopInFlightPromise = null;
    }
    // P1-3/P0-6: merge ONLY audio fields/ids onto the LATEST state inside the
    // serial queue. Never touch pendingFrameUploads/pendingFrameCount here —
    // a frame that settled concurrently owns those fields and its cardId.
    const audioOutcome = await enqueueAutoStateMutation((latest) => {
      if (!latest) return null;
      return {
        state: applyAutoAudioStopResult(latest, state, audio, nowIso()),
        stopped: true
      };
    });
    next = audioOutcome.state || next;
  }

  let promote = null;
  const latestForCaptured = next || (await readAutoState()) || state;
  // `capturedFrames` counts only the current lesson session; sealed sessions
  // from an SPA switch still count toward "this run captured something".
  const capturedAny =
    (Number(latestForCaptured.capturedFrames) || 0) > 0 ||
    (Number(latestForCaptured.pendingFrameUploads) || 0) > 0 ||
    (Number(latestForCaptured.pendingFrameCount) || 0) > 0 ||
    (Array.isArray(latestForCaptured.completedSessions) &&
      latestForCaptured.completedSessions.some(
        (session) => Number(session && session.capturedFrames) > 0
      ));
  if (wasActive && state.autoPromote !== false && capturedAny) {
    autoStopSelfPromote = true;
    try {
      promote = await handleAutoPromote();
    } finally {
      autoStopSelfPromote = false;
    }
    const refreshed = await readAutoState();
    if (refreshed) next = refreshed;
  }
  return { ok: true, state: next, audio, promote };
}

async function handleAutoState() {
  const state = await readAutoState();
  let lastRegionPreview = null;
  try {
    const stored = await chrome.storage.local.get(LAST_REGION_PREVIEW_KEY);
    lastRegionPreview = stored[LAST_REGION_PREVIEW_KEY] || null;
  } catch {
    lastRegionPreview = null;
  }
  if (state && state.active) {
    const alive = await chrome.tabs
      .get(state.tabId)
      .then(() => true)
      .catch(() => false);
    if (!alive) {
      return {
        ok: true,
        state: await enqueueLessonRotation(() => markAutoStopped('标签页已关闭')),
        lastRegionPreview
      };
    }
    if (!autoTimer) startAutoTimers(state.intervalSeconds || AUTO_DEFAULT_INTERVAL);
    void requestAutoArchive('auto-state');
    return { ok: true, state: (await readAutoState()) || state, lastRegionPreview };
  }
  stopAutoTimers();
  void requestAutoArchive('auto-state', { includeStopped: true });
  return { ok: true, state, lastRegionPreview };
}

function pendingFrameCountForAutoState(state) {
  const stored = new Map();
  const remember = (sessionId, count) => {
    const key = Number(sessionId);
    if (!Number.isFinite(key)) return;
    stored.set(key, Math.max(stored.get(key) || 0, Math.max(0, Number(count) || 0)));
  };
  if (state) {
    remember(
      state.sessionId,
      Math.max(Number(state.pendingFrameUploads) || 0, Number(state.pendingFrameCount) || 0)
    );
    for (const session of Array.isArray(state.completedSessions) ? state.completedSessions : []) {
      remember(
        session && session.sessionId,
        Math.max(
          Number(session && session.pendingFrameUploads) || 0,
          Number(session && session.pendingFrameCount) || 0
        )
      );
    }
    for (const session of Array.isArray(state.sealedSessions) ? state.sealedSessions : []) {
      remember(
        session && session.sessionId,
        Math.max(
          Number(session && session.pendingFrameUploads) || 0,
          Number(session && session.pendingFrameCount) || 0
        )
      );
    }
  }
  if (lastStoppedAutoSession) {
    remember(
      lastStoppedAutoSession.sessionId,
      Math.max(
        Number(lastStoppedAutoSession.pendingFrameUploads) || 0,
        Number(lastStoppedAutoSession.pendingFrameCount) || 0
      )
    );
  }
  for (const sessionId of autoFrameUploadsBySession.keys()) {
    if (!stored.has(Number(sessionId))) stored.set(Number(sessionId), 0);
  }
  for (const entry of autoFrameJournal) {
    const sessionId = Number(entry.sessionId);
    if (Number.isFinite(sessionId) && !stored.has(sessionId)) stored.set(sessionId, 0);
  }
  let total = 0;
  for (const [sessionId, count] of stored.entries()) {
    total += Math.max(count, effectivePendingFrameCount(sessionId));
  }
  return total;
}

function sealedSessionPendingFrameCount(session) {
  return Math.max(
    0,
    Number(session && session.pendingFrameUploads) || 0,
    Number(session && session.pendingFrameCount) || 0,
    effectivePendingFrameCount(session && session.sessionId)
  );
}

function sessionBackgroundUploadCount(recording, sessionId, currentSessionId = null) {
  if (!recording || typeof recording !== 'object') return 0;
  const numericId = autoSessionIdFromKey(sessionId);
  const map = recording.backgroundUploadsBySessionId;
  if (map && typeof map === 'object') {
    let total = 0;
    const directKey = typeof sessionId === 'string' ? sessionId.trim() : '';
    for (const [rawKey, rawValue] of Object.entries(map)) {
      const value = Number(rawValue);
      if (!Number.isFinite(value) || value <= 0) continue;
      const keyMatches =
        (directKey && rawKey === directKey) ||
        (numericId !== null && autoSessionIdFromKey(rawKey) === numericId);
      if (keyMatches) total += Math.floor(value);
    }
    return total;
  }
  // Legacy global count (no per-session breakdown): never let one lesson's
  // in-flight upload block a different sealed lesson.
  if (
    currentSessionId !== null &&
    currentSessionId !== undefined &&
    autoSessionIdFromKey(currentSessionId) !== numericId
  ) {
    return 0;
  }
  return Number(recording.backgroundUploads) > 0 ? Number(recording.backgroundUploads) : 0;
}

function sealedSessionBlocker(session, context = {}) {
  if (!session || typeof session !== 'object') return null;
  const pendingFrameCount = sealedSessionPendingFrameCount(session);
  if (pendingFrameCount > 0) {
    return {
      code: 'frame_upload_pending',
      pendingFrameCount,
      error: `仍有 ${pendingFrameCount} 张截图上传确认中，请稍候完成后再生成待蒸馏任务`
    };
  }
  const pendingAudio = context.pendingAudio || pendingAudioSegments;
  const remainingAudio = pendingAudioRemainingForSession(pendingAudio, session.sessionId);
  if (remainingAudio > 0) {
    return {
      code: 'audio_upload_pending',
      pendingUploads: remainingAudio,
      pendingError: pendingAudio && pendingAudio.lastError,
      error: `还有 ${remainingAudio} 段录音尚未上传到 StudyDesk：请先在 Popup 点击「立即重传」，上传完成后再重新生成待蒸馏任务`
    };
  }
  const backgroundAudio = sessionBackgroundUploadCount(
    context.recording,
    session.sessionId,
    context.currentSessionId
  );
  if (backgroundAudio > 0) {
    return {
      code: 'audio_upload_pending',
      backgroundUploads: backgroundAudio,
      error: '当前会话的录音仍在上传，结清后会自动补交待蒸馏任务'
    };
  }
  const uploadingSessionId = autoSessionIdFromKey(context.uploadingSessionId);
  if (uploadingSessionId !== null && Number(session.sessionId) === uploadingSessionId) {
    return {
      code: 'audio_upload_pending',
      error: '录音正在停止/后台上传：请等待上传完成后再生成待蒸馏任务'
    };
  }
  if (session.audioPending === true) {
    const hasBreakdown = pendingAudioHasSessionBreakdown(pendingAudio);
    const unackedAudio = pendingAudioUnackedForSession(
      pendingAudio,
      captureSessionKeyForEntry(session) || session.sessionId
    );
    const perSessionClear =
      hasBreakdown && remainingAudio === 0 && backgroundAudio === 0 && unackedAudio === 0;
    // A stale audioPending flag must not block forever once the offscreen
    // per-session breakdown, background registry and settlement queue prove
    // this session is clear; legacy snapshots without a breakdown keep blocking.
    if (!perSessionClear) {
      return {
        code: 'audio_upload_pending',
        error: '上一讲录音仍在代传/待重传，结清后会自动补交待蒸馏任务'
      };
    }
  }
  return null;
}

function buildAutoPromotePayload(state, session) {
  const courseTitle = session.title || '当前课程页';
  const sessionAudioCardIds = mergeCardIds(
    audioCardIdsForEntry(session),
    session.audioCardId ? [session.audioCardId] : []
  );
  // #248: re-union + de-duplicate EVERY cardId source right before POST so a
  // late audio segment cardId or a legacy single-value `audioCardId` is never
  // dropped from the promoted task.
  const sessionCardIds = mergeCardIds(
    session.cardIds,
    session.audioCardIds,
    session.audioCardId ? [session.audioCardId] : []
  );
  const audioCardId = sessionAudioCardIds[0] || session.audioCardId || null;
  const audioDurationMs = normalizeAudioDurationMs(session.audioDurationMs);
  // #250: duration is per-session — never fall back to whatever lesson is
  // currently active, or Lesson B's total duration would pollute Lesson A.
  const videoDurationSeconds = sessionVideoDurationSeconds(session);
  // P0-1: one external capture-session string shared by audio sidecars, frame
  // `autoDistill.sessionId`, promote top-level and `autoCapture.sessionId`.
  const captureSessionId = captureSessionKeyForEntry(session) || captureSessionKeyForEntry(state);
  return {
    kind: 'web_distill',
    course: courseTitle,
    courseName: session.course || courseTitle,
    lessonTitle: session.lessonTitle || courseTitle,
    courseUrl: normalizeLessonUrl(session.url || '') || session.url || '',
    title: `${courseTitle} · Web 自动截图蒸馏`,
    source: 'extension',
    label: AUTO_LABEL,
    sessionId: captureSessionId || session.sessionId,
    cardIds: sessionCardIds,
    audioCardIds: sessionAudioCardIds,
    audioCardId,
    audioDurationMs,
    durationSeconds: videoDurationSeconds,
    videoDurationSeconds,
    autoCapture: {
      sessionId: captureSessionId || session.sessionId,
      intervalSeconds: state.intervalSeconds,
      capturedFrames: session.capturedFrames,
      skippedDuplicates: Number(session.skippedDuplicates ?? state.skippedDuplicates) || 0,
      withAudio: session.withAudio === true || state.withAudio === true,
      audioCardId,
      audioCardIds: sessionAudioCardIds,
      audioDurationMs,
      durationSeconds: videoDurationSeconds,
      videoDurationSeconds,
      startedAt: session.startedAt,
      stoppedAt: session.stoppedAt || null,
      lastCaptureAt: session.lastCaptureAt || state.lastCaptureAt || null,
      cardIds: sessionCardIds
    }
  };
}

async function updateSealedArchiveEntries(sessionIds, patch) {
  await enqueueAutoStateMutation((latest) => {
    if (!latest) return null;
    const nextArchive = updateSealedArchive(latest.sealedSessions, sessionIds, patch);
    return { state: { ...latest, sealedSessions: nextArchive } };
  });
}

function isSessionAlreadyPromoted(state, session) {
  if (!state || !session || typeof session !== 'object') return false;
  const sid = String(session.sessionId);
  const fingerprint = sessionMaterialFingerprint(session);
  const map = state.promotedFingerprints;
  // P1 (round 2 #10): when a fingerprint exists for this session it is the
  // ONLY idempotency truth. Never fall back to the legacy capturedFrames
  // shortcut — a late audio card (same frame count, new cardIds) must remain
  // re-submittable.
  if (map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, sid)) {
    return map[sid] === fingerprint;
  }
  if (typeof session.promotedFingerprint === 'string' && session.promotedFingerprint) {
    return session.promotedFingerprint === fingerprint;
  }
  // Legacy (pre-fingerprint) archive: a PROMOTED sealed entry that is not
  // waiting in completedSessions has already been submitted.
  const sealed = Array.isArray(state.sealedSessions) ? state.sealedSessions : [];
  const sealedEntry = sealed.find(
    (entry) => Number(entry && entry.sessionId) === Number(session.sessionId)
  );
  const inCompleted = (Array.isArray(state.completedSessions) ? state.completedSessions : []).some(
    (entry) => Number(entry && entry.sessionId) === Number(session.sessionId)
  );
  if (sealedEntry && sealedEntry.archiveStatus === SEALED_STATUS.PROMOTED && !inCompleted) {
    return true;
  }
  // Legacy snapshot (pre-fingerprint): top-level promoted session whose
  // capturedFrames/cardIds exactly match the stored promoted snapshot.
  return !!(
    state.promotedAt &&
    Number(state.promotedSessionId) === Number(session.sessionId) &&
    (Number(state.promotedFrameCount) || 0) >= (Number(session.capturedFrames) || 0) &&
    Array.isArray(state.cardIds) &&
    Array.isArray(session.cardIds) &&
    session.cardIds.length === state.cardIds.length &&
    session.cardIds.every((id) => state.cardIds.includes(id))
  );
}

function journalPendingCountForSession(sessionId) {
  const target = Number(sessionId);
  return autoFrameJournal.filter((entry) => Number(entry.sessionId) === target).length;
}

async function recordUnreconciledFrames(sessionId, count) {
  const target = Number(sessionId);
  const gap = Math.max(0, Math.floor(Number(count) || 0));
  if (!Number.isFinite(target) || gap <= 0) return;
  const remainingPending = Math.max(0, journalPendingCountForSession(target) - 1);
  await enqueueAutoStateMutation((latest) => {
    if (!latest) return null;
    const bump = (entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      if (Number(entry.sessionId) !== target) return entry;
      return {
        ...entry,
        unreconciledFrameCount: Math.max(0, Number(entry.unreconciledFrameCount) || 0) + gap,
        pendingFrameUploads: remainingPending,
        pendingFrameCount: remainingPending
      };
    };
    let next = bump(latest);
    let changed = next !== latest;
    if (Array.isArray(next.completedSessions)) {
      const completed = next.completedSessions.map(bump);
      if (completed.some((entry, index) => entry !== next.completedSessions[index])) {
        next = { ...next, completedSessions: completed };
        changed = true;
      }
    }
    if (Array.isArray(next.sealedSessions)) {
      const sealed = next.sealedSessions.map(bump);
      if (sealed.some((entry, index) => entry !== next.sealedSessions[index])) {
        next = { ...next, sealedSessions: sealed };
        changed = true;
      }
    }
    return changed ? { state: next } : null;
  });
}

async function reconcilePendingFrameCountsFromJournal(options = {}) {
  const strict = options.strict === true;
  await enqueueAutoStateMutation((latest) => {
    if (!latest) return null;
    let changed = false;
    const applyEntry = (entry) => {
      if (!entry || typeof entry !== 'object') return entry;
      const sid = Number(entry.sessionId);
      if (!Number.isFinite(sid)) return entry;
      // A live upload registry (preview placeholder / active fetch) is just as
      // authoritative as a journal entry while the SW stays alive.
      const targetPending = effectivePendingFrameCount(sid);
      const storedPending = Math.max(
        Number(entry.pendingFrameUploads) || 0,
        Number(entry.pendingFrameCount) || 0
      );
      const existingGap = Math.max(0, Number(entry.unreconciledFrameCount) || 0);
      // Anything persisted as pending with no replayable journal entry behind
      // it can never be confirmed — expose it as an explicit gap instead of
      // silently pretending the session is complete. Only do this on boot (or
      // explicitly) so an in-flight preview placeholder is never mistaken for
      // an unreconciled gap during normal operation.
      const gap = strict && targetPending === 0 && storedPending > 0 ? storedPending : 0;
      if (
        targetPending === (Number(entry.pendingFrameUploads) || 0) &&
        targetPending === (Number(entry.pendingFrameCount) || 0) &&
        gap === 0
      ) {
        return entry;
      }
      changed = true;
      return {
        ...entry,
        pendingFrameUploads: targetPending,
        pendingFrameCount: targetPending,
        ...(gap > 0 ? { unreconciledFrameCount: existingGap + gap } : {})
      };
    };
    let next = applyEntry(latest);
    if (Array.isArray(next.completedSessions)) {
      const completed = next.completedSessions.map(applyEntry);
      if (completed.some((entry, index) => entry !== next.completedSessions[index])) {
        next = { ...next, completedSessions: completed };
      }
    }
    if (Array.isArray(next.sealedSessions)) {
      const sealed = next.sealedSessions.map(applyEntry);
      if (sealed.some((entry, index) => entry !== next.sealedSessions[index])) {
        next = { ...next, sealedSessions: sealed };
      }
    }
    return changed ? { state: next } : null;
  });
}

async function replayFrameJournalEntry(entry, settings) {
  if (!entry || !entry.replayable || !entry.body) return { ok: false, nonReplayable: true };
  // P1 (round 3 #A): a cardId already verified in autoState only needs local
  // journal cleanup — never re-POST the full screenshot.
  const confirmed = confirmedFrameJournalCards.get(entry.operationId);
  if (confirmed) {
    const removed = await removeFrameJournalEntry(entry.operationId);
    if (removed) {
      confirmedFrameJournalCards.delete(entry.operationId);
      return {
        ok: true,
        cardId: confirmed.cardId,
        journalRemoved: true,
        skippedUpload: true,
        idempotentReplay: true
      };
    }
    return {
      ok: false,
      cleanupPending: true,
      cardId: confirmed.cardId,
      journalRemoved: false,
      error: 'cardId 已确认，待本地清理 journal'
    };
  }
  const body = { ...entry.body, operationId: entry.operationId };
  const res = await apiRequest(settings, '/api/capture', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs: CAPTURE_TIMEOUT_MS
  });
  // P1 (round 3 #D): an existing journal means the ORIGINAL upload outcome was
  // unknown. A replay getting 401/403 only proves authentication failed BEFORE
  // the desktop could look up operationId — it does NOT prove the original
  // frame was not written. Keep the full journal and wait for credential repair.
  const replayStatus = Number(res && res.status);
  if (res && res.ok === false && (replayStatus === 401 || replayStatus === 403)) {
    return { ok: false, authPending: true, error: describeApiError(res) };
  }
  const classified = classifyCaptureResponse(res);
  if (classified.kind !== 'confirmed') {
    if (classified.kind === 'rejected') {
      // The original attempt may already have landed even though the replay
      // was rejected (payload error). The caller persists an explicit gap
      // first and only then removes the journal entry.
      return { ok: false, rejected: true, error: classified.error };
    }
    // Timeout / disconnect / 5xx / missing cardId: still unknown → keep journal.
    return { ok: false, unknown: true, error: classified.error };
  }
  const cardId = classified.cardId;
  const anchor = classified.anchor;
  const replayEntries = autoFrameJournal.filter(
    (item) => Number(item.sessionId) === Number(entry.sessionId)
  );
  const remaining = Math.max(0, replayEntries.length - 1);
  const autoDistill =
    body.autoDistill && typeof body.autoDistill === 'object' ? body.autoDistill : {};
  const fallback = {
    sessionId: entry.sessionId,
    url: typeof body.url === 'string' ? body.url : '',
    lessonUrl: normalizeLessonUrl(body.url || ''),
    title: typeof body.title === 'string' ? body.title : '',
    course: typeof body.course === 'string' ? body.course : body.title || '',
    lessonTitle: typeof body.lessonTitle === 'string' ? body.lessonTitle : body.title || '',
    capturedFrames: 0,
    skippedDuplicates: 0,
    failedFrames: 0,
    pendingFrameUploads: remaining,
    pendingFrameCount: remaining,
    withAudio: autoDistill.withAudio === true,
    audioPending: false,
    audioCardIds: [],
    audioCardId: null,
    cardIds: [],
    recentThumbs: [],
    stoppedAt: entry.createdAt || nowIso()
  };
  await enqueueAutoStateMutation((latest) => {
    if (!latest) return null;
    const updated = applyFrameResultToAutoState(
      latest,
      entry.sessionId,
      {
        success: true,
        remaining,
        operationId: entry.operationId,
        cardId,
        anchor,
        capturedAt:
          typeof body.capturedAt === 'string' && body.capturedAt ? body.capturedAt : nowIso(),
        seq: entry.seq,
        t: body.t ?? null,
        preview: null
      },
      fallback
    );
    return updated ? { state: updated } : null;
  });
  // P0 (round 2 #2): verify the cardId is really persisted before deleting the
  // journal. P1 (round 3 #A): remember confirmed state so cleanup retries skip
  // the POST. A storage.get error propagates and keeps the journal intact.
  const finalized = await finalizeFrameJournalAfterConfirm(
    entry.operationId,
    entry.sessionId,
    cardId
  );
  if (!finalized.confirmed) {
    return {
      ok: false,
      pendingVerify: true,
      cardId,
      error: 'cardId 尚未确认落入 autoState，已保留待对账日志'
    };
  }
  if (!finalized.removed) {
    // Card confirmed in autoState but local journal deletion failed: this is
    // NOT progress; no archive re-entry may be triggered from it.
    return {
      ok: false,
      cleanupPending: true,
      cardId,
      journalRemoved: false,
      error: 'cardId 已确认写入 autoState，但 journal 删除失败，待本地重试清理'
    };
  }
  return {
    ok: true,
    cardId,
    journalRemoved: true,
    idempotentReplay: classified.idempotentReplay
  };
}

/**
 * P0-2: replay every replayable in-flight frame from the durable journal with
 * its original operationId. The released desktop receiver resolves the
 * persisted operation_id to the same cardId (or writes it if it never landed).
 * Metadata-only / corrupt entries are NEVER silently cleared: they become an
 * explicit `unreconciledFrameCount` on the owning session.
 */
export async function ensureFrameJournalReconciled(options = {}) {
  if (frameJournalReconcilePromise) {
    if (!options.force) return frameJournalReconcilePromise;
    // A forced/manual reconcile must not inherit an in-flight auto round that
    // may be returning `deferred: true` under backoff. Wait for it, then run a
    // fresh forced round.
    try {
      await frameJournalReconcilePromise;
    } catch {
      /* start the forced round anyway */
    }
  }
  if (options.force) resetFrameJournalBackoff();
  const run = (async () => {
    await loadFrameJournal();
    const settings = await loadSettings();
    const token = settings && typeof settings.token === 'string' ? settings.token : '';
    const currentOrigin = frameJournalTargetOrigin(settings.receiverUrl);
    // P1 (round 3 #A/#D): respect the bounded no-progress/auth backoff unless
    // the caller explicitly forces (manual click) or the user has re-paired
    // with a different token.
    if (!options.force && Date.now() < frameJournalBackoffUntil) {
      const tokenRepaired =
        frameJournalAuthBlockedToken !== null && !!token && token !== frameJournalAuthBlockedToken;
      if (!tokenRepaired) {
        return {
          replayed: 0,
          removed: 0,
          failed: 0,
          unreconciled: 0,
          authPending: frameJournalAuthBlockedToken !== null,
          cleanupPending: 0,
          deferred: true
        };
      }
      resetFrameJournalBackoff();
    }
    let removed = 0;
    let failed = 0;
    let unreconciled = 0;
    let authPending = 0;
    let cleanupPending = 0;
    let attempted = false;
    const recordGapOnce = async (entry) => {
      if (gapRecordedFrameJournalOps.has(entry.operationId)) return;
      await recordUnreconciledFrames(entry.sessionId, 1);
      gapRecordedFrameJournalOps.add(entry.operationId);
    };
    const entries = [...autoFrameJournal];
    for (const entry of entries) {
      // Still in flight in THIS Service Worker lifetime — never re-POST a live
      // request; its own response handler will settle + delete the journal.
      if (isFrameOperationLive(entry.operationId)) continue;
      // P2 (round 4): an already-confirmed card (even a degraded metadata-only
      // row whose payload upload later landed) is local-cleanup only. This must
      // run BEFORE the non-replayable gap branch, or a confirmed frame gets
      // miscounted as unreconciled the next round after a failed delete.
      if (confirmedFrameJournalCards.has(entry.operationId)) {
        attempted = true;
        if (await removeFrameJournalEntry(entry.operationId)) {
          removed += 1;
          confirmedFrameJournalCards.delete(entry.operationId);
          gapRecordedFrameJournalOps.delete(entry.operationId);
        } else {
          cleanupPending += 1;
        }
        continue;
      }
      if (!entry.replayable || !entry.body) {
        attempted = true;
        await recordGapOnce(entry);
        unreconciled += 1;
        if (await removeFrameJournalEntry(entry.operationId)) {
          removed += 1;
          gapRecordedFrameJournalOps.delete(entry.operationId);
        } else {
          cleanupPending += 1;
        }
        continue;
      }
      // P0 (Astra #3): never replay a frame captured for another receiver
      // origin/port. A port change must surface an explicit gap instead of
      // silently cross-posting the screenshot to the new instance.
      if (!entry.targetOrigin || !currentOrigin || entry.targetOrigin !== currentOrigin) {
        attempted = true;
        await recordGapOnce(entry);
        unreconciled += 1;
        if (await removeFrameJournalEntry(entry.operationId)) {
          removed += 1;
          gapRecordedFrameJournalOps.delete(entry.operationId);
        } else {
          cleanupPending += 1;
        }
        continue;
      }
      if (!token) {
        failed += 1;
        continue;
      }
      attempted = true;
      let result = null;
      try {
        result = await replayFrameJournalEntry(entry, settings);
      } catch {
        result = { ok: false };
      }
      if (result && result.ok === true && result.journalRemoved === true) {
        removed += 1;
        gapRecordedFrameJournalOps.delete(entry.operationId);
        continue;
      }
      if (result && (result.rejected === true || result.nonReplayable === true)) {
        await recordGapOnce(entry);
        unreconciled += 1;
        if (await removeFrameJournalEntry(entry.operationId)) {
          removed += 1;
          gapRecordedFrameJournalOps.delete(entry.operationId);
        } else {
          cleanupPending += 1;
        }
        continue;
      }
      if (result && result.authPending === true) {
        authPending += 1;
        continue;
      }
      if (result && result.cleanupPending === true) {
        cleanupPending += 1;
        continue;
      }
      failed += 1;
    }
    await reconcilePendingFrameCountsFromJournal({ strict: options.boot === true });
    if (removed > 0 && authPending === 0 && cleanupPending === 0 && failed === 0) {
      resetFrameJournalBackoff();
    } else if (authPending > 0) {
      noteFrameJournalNoProgress(true, token);
    } else if (cleanupPending > 0) {
      noteFrameJournalNoProgress(false, token);
    } else if (attempted && removed === 0 && failed > 0) {
      // P1 (round 4): disconnect / 5xx / missing cardId are zero-progress
      // replays. They MUST enter the same exponential backoff as auth/cleanup
      // failures so Popup polling cannot re-POST the full screenshot every
      // second. A round that only skipped live in-process requests is excluded.
      noteFrameJournalNoProgress(false, token);
    } else if (removed > 0 || autoFrameJournal.length === 0) {
      resetFrameJournalBackoff();
    }
    if (removed > 0)
      void requestAutoArchive('journal-reconciled', { includeStopped: true, force: true });
    return {
      replayed: removed,
      removed,
      failed,
      unreconciled,
      authPending,
      cleanupPending,
      deferred: false
    };
  })();
  frameJournalReconcilePromise = run.finally(() => {
    frameJournalReconcilePromise = null;
  });
  return frameJournalReconcilePromise;
}

/**
 * Auto-archive entry point. Sealed Lesson A sessions are promoted while
 * Lesson B is still recording (scope 'auto' => 'sealed' while active), and
 * late settlements/retries re-enter here so a blocked promotion never becomes
 * a permanent orphan. Manual retries pass scope 'sealed' explicitly.
 */
function requestAutoArchive(reason, options = {}) {
  // An auto-stop is already sealing + stopping audio + promoting; a
  // settlement-triggered archive during it would promote before the trailing
  // audio lands, so let the stop's own final promote handle everything.
  if (autoStopInFlightPromise) return;
  void (async () => {
    // Reconcile the frame journal first — even when promote retries are
    // throttled, so a repaired token can resume an auth-blocked replay.
    await ensureFrameJournalReconciled();
    if (!options.force && Date.now() < sealedAutoPromoteRetryAt) return;
    if (autoPromoteRunning) {
      autoPromoteDeferredAuto = true;
      return;
    }
    const state = await readAutoState();
    if (!state || state.autoPromote === false) return;
    const hasSealedPending = (
      Array.isArray(state.completedSessions) ? state.completedSessions : []
    ).some(
      (session) =>
        session &&
        ((Array.isArray(session.cardIds) && session.cardIds.length > 0) ||
          (Number(session.capturedFrames) || 0) > 0 ||
          session.audioPending === true)
    );
    const stoppedSnapshot =
      state.active === false && state.stoppedAt
        ? autoSessionSnapshot(state, state.stoppedAt)
        : null;
    const pendingFrameTotal = pendingFrameCountForAutoState(state);
    const stoppedCurrentPending =
      options.includeStopped === true &&
      state.active === false &&
      !!state.stoppedAt &&
      !!stoppedSnapshot &&
      (hasSealedMaterial(stoppedSnapshot) || pendingFrameTotal > 0) &&
      !isSessionAlreadyPromoted(state, stoppedSnapshot);
    if (!hasSealedPending && !stoppedCurrentPending) return;
    await handleAutoPromote({ scope: 'auto', trigger: 'auto', reason, ...options });
  })().catch(() => {
    sealedAutoPromoteRetryAt = Date.now() + SEALED_AUTO_PROMOTE_RETRY_MS;
  });
}

async function performAutoPromote(options = {}) {
  const requestedScope =
    options.scope === 'sealed' ? 'sealed' : options.scope === 'auto' ? 'auto' : 'all';
  const trigger = options.trigger === 'auto' ? 'auto' : 'manual';
  const targetRaw =
    options.targetSessionId !== undefined && options.targetSessionId !== null
      ? options.targetSessionId
      : options.sessionId;
  const targetSessionId =
    targetRaw !== undefined && targetRaw !== null && targetRaw !== '' ? Number(targetRaw) : null;
  let state = await readAutoState();
  if (!state) {
    return { ok: false, error: '还没有自动截图记录：请先开启一次自动定时截图' };
  }
  if (trigger === 'auto' && state.autoPromote === false) {
    return { ok: true, skipped: true, reason: 'auto_promote_disabled' };
  }
  const scope = requestedScope === 'auto' ? (state.active ? 'sealed' : 'all') : requestedScope;
  if (scope === 'all' && trigger === 'manual' && state.active) {
    return { ok: false, error: '自动截图仍在运行：请先停止，再生成待蒸馏任务' };
  }
  if (scope === 'all' && state.active) {
    return { ok: true, skipped: true, reason: 'active_session_not_promotable' };
  }
  // P1-3: never promote while the audio stop/upload is still in flight.
  if (scope === 'all' && audioStopInFlightPromise) {
    await Promise.race([
      audioStopInFlightPromise.then(
        () => undefined,
        () => undefined
      ),
      sleep(AUTO_PROMOTE_AUDIO_WAIT_MS)
    ]);
    state = (await readAutoState()) || state;
    if (state.active) {
      return { ok: false, error: '自动截图仍在运行：请先停止，再生成待蒸馏任务' };
    }
  }
  // P1 (round 2 #7): every promote entry — including a manual sealed /
  // targetSessionId click — explicitly reconciles the frame journal once
  // before judging blockers, so unknown-result frames can be replayed and the
  // session promoted in the same click (even with auto-archive disabled).
  try {
    await ensureFrameJournalReconciled({ force: trigger === 'manual' });
  } catch {
    // Journal read/replay errors keep their entries; persisted pending counts
    // below still block the promote honestly.
  }
  state = (await readAutoState()) || state;

  // P1-3/P1-4: candidates come from every place a sealed session can live:
  // completed history, the sealed archive, and a stopped top-level session.
  // Ordering makes the most recent source win for cardIds/frames.
  const bySession = new Map();
  const addCandidate = (entry) => {
    if (!entry || typeof entry !== 'object') return;
    const sid = Number(entry.sessionId);
    if (!Number.isFinite(sid)) return;
    const existing = bySession.get(sid);
    if (!existing) {
      bySession.set(sid, { ...entry });
      return;
    }
    bySession.set(sid, { ...existing, ...entry });
  };
  for (const entry of normalizeSealedArchive(state.sealedSessions)) addCandidate(entry);
  if (state.active !== true && state.stoppedAt) {
    const current = autoSessionSnapshot(state, state.stoppedAt);
    if (Array.isArray(current.cardIds) && current.cardIds.length > 0) addCandidate(current);
  }
  for (const session of Array.isArray(state.completedSessions) ? state.completedSessions : []) {
    addCandidate(session);
  }
  let candidates = [...bySession.values()].filter(
    (session) =>
      (Array.isArray(session.cardIds) && session.cardIds.length > 0) ||
      (Number(session.capturedFrames) || 0) > 0
  );
  if (targetSessionId !== null) {
    candidates = candidates.filter((session) => Number(session.sessionId) === targetSessionId);
    if (candidates.length === 0) {
      return {
        ok: false,
        sessionId: targetSessionId,
        error: `未找到会话 #${targetSessionId} 的可提交素材（可能已入待蒸馏或尚未截到画面）`
      };
    }
  }
  const skippedAlready = [];
  let eligible = [];
  for (const session of candidates) {
    if (isSessionAlreadyPromoted(state, session)) skippedAlready.push(session);
    else eligible.push(session);
  }
  if (trigger === 'auto' && Date.now() < sealedAutoPromoteRetryAt && eligible.length > 0) {
    // P1-4 throttle: a forced settlement event must not hammer StudyDesk for a
    // session whose archive attempt already failed with the same material.
    // Newly settled material flips the archive entry back to PENDING and is
    // retried immediately.
    const archive = normalizeSealedArchive(state.sealedSessions);
    eligible = eligible.filter((session) => {
      const entry = archive.find((item) => Number(item.sessionId) === Number(session.sessionId));
      return !(entry && entry.archiveStatus === SEALED_STATUS.FAILED);
    });
    if (eligible.length === 0) {
      return { ok: true, skipped: true, reason: 'retry_throttled' };
    }
  }
  if (eligible.length === 0) {
    if (targetSessionId !== null) {
      return skippedAlready.length > 0
        ? {
            ok: true,
            alreadyPromoted: true,
            sessionId: targetSessionId,
            task:
              state.promotedTask || (state.promotedTaskId ? { id: state.promotedTaskId } : null),
            tasks: Array.isArray(state.promotedTaskIds)
              ? state.promotedTaskIds.map((id) => ({ id }))
              : []
          }
        : {
            ok: false,
            sessionId: targetSessionId,
            error: `会话 #${targetSessionId} 没有可提交素材`
          };
    }
    if (scope === 'sealed') {
      return { ok: true, skipped: true, reason: 'no_sealed_sessions' };
    }
    return {
      ok: true,
      alreadyPromoted: true,
      task: state.promotedTask || (state.promotedTaskId ? { id: state.promotedTaskId } : null),
      tasks: Array.isArray(state.promotedTaskIds) ? state.promotedTaskIds.map((id) => ({ id })) : []
    };
  }

  // P1-2: evaluate blockers per session using the per-session audio breakdown
  // so one lesson's leftover segment never blocks another lesson.
  let recState = null;
  try {
    recState = await handleRecordState();
  } catch {
    recState = null;
  }
  const pendingAudio = normalizePendingAudioSnapshot(
    recState && recState.pendingAudioSegments ? recState.pendingAudioSegments : pendingAudioSegments
  );
  const autoAudioLabel = state.audioLabel || (state.audio && state.audio.label) || null;
  const uploadingSessionId =
    recState && recState.active && recState.active.uploading === true
      ? recState.active.sessionId ||
        (!autoAudioLabel || recState.active.label === autoAudioLabel ? state.sessionId : null)
      : null;
  const blockerContext = {
    pendingAudio,
    recording: recState,
    uploadingSessionId,
    currentSessionId: state.sessionId
  };
  const sessions = [];
  const blocked = [];
  for (const session of eligible) {
    const blocker = sealedSessionBlocker(session, blockerContext);
    if (blocker) blocked.push({ session, blocker });
    else sessions.push(session);
  }
  for (const item of blocked) {
    await updateSealedArchiveEntries([item.session.sessionId], {
      archiveStatus: SEALED_STATUS.PENDING,
      archiveError: item.blocker.error,
      archiveAttemptedAt: nowIso()
    });
  }
  if (sessions.length === 0) {
    const first = blocked[0] ? blocked[0].blocker : null;
    if (!first) {
      return { ok: false, error: '本次会话没有截到任何帧，无法生成任务' };
    }
    if (trigger === 'auto') {
      return { ok: true, skipped: true, pending: true, ...first };
    }
    return {
      ok: false,
      code: first.code,
      ...first,
      ...(targetSessionId !== null ? { sessionId: targetSessionId } : {}),
      pendingSessionIds: blocked.map((item) => Number(item.session.sessionId))
    };
  }
  const settings = await loadSettings();
  if (!settings.token) {
    const error = '尚未配置本地令牌：请先在 Popup 连接配置区保存 StudyDesk 本地令牌';
    await updateSealedArchiveEntries(
      sessions.map((session) => session.sessionId),
      { archiveStatus: SEALED_STATUS.FAILED, archiveError: error, archiveAttemptedAt: nowIso() }
    );
    return {
      ok: false,
      error,
      ...(targetSessionId !== null ? { sessionId: targetSessionId } : {})
    };
  }
  // E11: promote each auto-capture session (post lesson-split) separately with
  // its own canonical URL, title and exact cardIds — never sweep cards by the
  // start lesson's title across the whole day.
  const tasks = [];
  const extraTasksAll = [];
  const errors = [];
  const results = [];
  for (const session of sessions) {
    const payload = buildAutoPromotePayload(state, session);
    const res = await apiRequest(settings, '/api/tasks/promote', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      timeoutMs: 20000
    });
    if (res.ok) {
      const json = res.json && typeof res.json === 'object' ? res.json : {};
      const task = json.task || null;
      const taskId = task && typeof task.id === 'string' ? task.id.trim() : '';
      const extraTasks = Array.isArray(json.extraTasks) ? json.extraTasks.filter(Boolean) : [];
      const rejectedCardIds = mergeCardIds(
        Array.isArray(json.rejectedCardIds) ? json.rejectedCardIds : []
      );
      const missingCardIds = mergeCardIds(
        Array.isArray(json.missingCardIds) ? json.missingCardIds : []
      );
      // P0-1: an HTTP 200 with `ok` false, no valid task.id, or a partial
      // business success (some submitted cards rejected/missing) NEVER marks
      // the whole batch done. Only fully accepted batches count as promoted.
      const businessOk = json.ok === true;
      const partial = rejectedCardIds.length > 0 || missingCardIds.length > 0;
      if (!businessOk || !taskId || partial) {
        const detail = partial
          ? `部分卡片未入池（${mergeCardIds(
              rejectedCardIds.map((id) => `拒绝 ${id}`),
              missingCardIds.map((id) => `缺失 ${id}`)
            ).join('；')}），已保留未认领卡与原任务键供重试`
          : !businessOk
            ? '生成待蒸馏任务失败：接收端返回业务失败'
            : '生成待蒸馏任务失败：接收端未返回有效 task.id';
        errors.push(detail);
        results.push({
          session,
          ok: false,
          partial,
          task: task || null,
          rejectedCardIds,
          missingCardIds,
          error: detail
        });
        continue;
      }
      if (task) tasks.push(task);
      for (const extra of extraTasks) {
        tasks.push(extra);
        extraTasksAll.push(extra);
      }
      results.push({ session, ok: true, task, extraTasks });
    } else {
      const error = describeApiError(res);
      errors.push(error);
      results.push({ session, ok: false, error });
    }
  }
  const succeeded = results.filter((result) => result.ok);
  if (succeeded.length === 0) {
    const error = errors.join('；') || '生成待蒸馏任务失败';
    await updateSealedArchiveEntries(
      results.map((result) => result.session.sessionId),
      { archiveStatus: SEALED_STATUS.FAILED, archiveError: error, archiveAttemptedAt: nowIso() }
    );
    return {
      ok: false,
      error,
      ...(targetSessionId !== null ? { sessionId: targetSessionId } : {}),
      ...(errors.length > 1 ? { errors } : {})
    };
  }
  const task = tasks[0] || null;
  const promotedAt = nowIso();
  const resultById = new Map(results.map((result) => [Number(result.session.sessionId), result]));
  // P1-3/P0-6: mark promoted inside the serial state queue, clearing only
  // the history sessions that were part of this promote snapshot so any
  // concurrent settlement (including a late cardId) stays intact.
  await enqueueAutoStateMutation((latest) => {
    if (!latest) return null;
    const remainingCompleted = [];
    const keptLateIds = [];
    const nextFingerprints = {
      ...(latest.promotedFingerprints && typeof latest.promotedFingerprints === 'object'
        ? latest.promotedFingerprints
        : {})
    };
    for (const result of succeeded) {
      nextFingerprints[String(result.session.sessionId)] = sessionMaterialFingerprint(
        result.session
      );
      const captureKey = captureSessionKeyForEntry(result.session);
      if (captureKey) {
        nextFingerprints[captureKey] = sessionMaterialFingerprint(result.session);
      }
    }
    for (const session of Array.isArray(latest.completedSessions) ? latest.completedSessions : []) {
      const sid = Number(session && session.sessionId);
      const result = resultById.get(sid);
      if (!result || !result.ok) {
        remainingCompleted.push(session);
        continue;
      }
      const snapshotFingerprint = nextFingerprints[String(sid)] || '';
      if (sessionMaterialFingerprint(session) !== snapshotFingerprint) {
        remainingCompleted.push({
          ...session,
          promotedAt,
          promotedTaskId: (result.task && result.task.id) || null,
          promotedFingerprint: snapshotFingerprint
        });
        keptLateIds.push(sid);
      }
    }
    const currentResult = resultById.get(Number(latest.sessionId));
    const currentSucceeded = currentResult && currentResult.ok ? currentResult : null;
    let nextState = {
      ...latest,
      completedSessions: remainingCompleted,
      promotedFingerprints: nextFingerprints
    };
    if (currentSucceeded) {
      nextState = {
        ...nextState,
        active: false,
        promotedAt,
        promotedTaskId: (currentSucceeded.task && currentSucceeded.task.id) || null,
        promotedTaskIds: tasks.map((item) => item && item.id).filter(Boolean),
        promotedTask: currentSucceeded.task || null,
        promotedFrameCount: Number(currentSucceeded.session.capturedFrames) || 0,
        promotedSessionId: latest.sessionId
      };
    }
    const archive = normalizeSealedArchive(nextState.sealedSessions).map((entry) => {
      const result = resultById.get(Number(entry.sessionId));
      if (!result) return entry;
      if (result.ok) {
        return {
          ...entry,
          archiveStatus: SEALED_STATUS.PROMOTED,
          archiveError: null,
          archiveTaskId: (result.task && result.task.id) || null,
          archiveTaskTitle: (result.task && result.task.title) || null,
          // P1 (round 2 #11): persist every extra task created/reopened by
          // this promote so historical A keeps its full task-id list.
          ...(Array.isArray(result.extraTasks) && result.extraTasks.length > 0
            ? {
                archiveExtraTaskIds: result.extraTasks
                  .map((item) => item && item.id)
                  .filter(Boolean)
              }
            : {}),
          archivedAt: promotedAt,
          archiveAttemptedAt: promotedAt
        };
      }
      return {
        ...entry,
        archiveStatus: SEALED_STATUS.FAILED,
        archiveError: result.error || '生成待蒸馏任务失败',
        archiveAttemptedAt: promotedAt
      };
    });
    nextState = { ...nextState, sealedSessions: archive };
    if (keptLateIds.length > 0) {
      nextState = {
        ...nextState,
        sealedSessions: updateSealedArchive(nextState.sealedSessions, keptLateIds, {
          archiveStatus: SEALED_STATUS.PENDING,
          archiveError: '检测到刚结算的新画面，已保留会话用于补交',
          archiveAttemptedAt: promotedAt
        })
      };
    }
    return { state: nextState };
  });
  return {
    ok: true,
    ...(targetSessionId !== null ? { sessionId: targetSessionId } : {}),
    task,
    tasks,
    ...(extraTasksAll.length ? { extraTasks: extraTasksAll } : {}),
    ...(errors.length ? { errors } : {}),
    promotedSessionIds: succeeded.map((item) => Number(item.session.sessionId))
  };
}

async function handleAutoPromote(options = {}) {
  const normalized = {
    scope: options && options.scope ? options.scope : 'all',
    trigger: options && options.trigger === 'auto' ? 'auto' : 'manual',
    sessionId:
      options &&
      (options.targetSessionId !== undefined ? options.targetSessionId : options.sessionId),
    skipStopWait: !!(options && options.skipStopWait === true),
    reason: options && options.reason
  };
  if (!normalized.skipStopWait && !autoStopSelfPromote && autoStopInFlightPromise) {
    await Promise.race([
      autoStopInFlightPromise.then(
        () => undefined,
        () => undefined
      ),
      sleep(AUTO_PROMOTE_AUDIO_WAIT_MS)
    ]);
  }
  if (autoPromoteRunning) {
    if (normalized.trigger === 'auto') {
      autoPromoteDeferredAuto = true;
      return { ok: true, queued: true };
    }
    // A background auto-archive may be finishing a blocked check when the
    // user clicks "补交/生成待蒸馏任务". Wait briefly instead of surfacing a
    // spurious "正在生成" error.
    const deadline = Date.now() + 5000;
    while (autoPromoteRunning && Date.now() < deadline) {
      const activeRun = autoPromoteRunPromise;
      if (activeRun) {
        await Promise.race([
          activeRun.then(
            () => undefined,
            () => undefined
          ),
          sleep(5000)
        ]);
      } else {
        await sleep(10);
      }
    }
    if (autoPromoteRunning) return { ok: false, error: '正在生成待蒸馏任务，请稍候' };
    return await handleAutoPromote(normalized);
  }
  autoPromoteRunning = true;
  const run = (async () => {
    try {
      const result = await performAutoPromote(normalized);
      if (normalized.trigger === 'auto') {
        sealedAutoPromoteRetryAt =
          result && (result.skipped || result.ok === false)
            ? Date.now() + SEALED_AUTO_PROMOTE_RETRY_MS
            : 0;
      }
      return result;
    } finally {
      autoPromoteRunning = false;
      autoPromoteRunPromise = null;
      if (autoPromoteDeferredAuto) {
        autoPromoteDeferredAuto = false;
        void handleAutoPromote({ scope: 'auto', trigger: 'auto', reason: 'queued' }).catch(
          () => undefined
        );
      }
    }
  })();
  autoPromoteRunPromise = run;
  return await run;
}

async function patchCaptionsDuringRecording(tabId, label, operationId = null) {
  try {
    await sleep(1200);
    if (currentRecordingLabel !== label) return;
    if (operationId && currentRecordingOperationId !== operationId) return;
    const res = await sendTabMessage(
      tabId,
      { type: 'SD_CONTENT_EXTRACT_CAPTIONS', opts: { waitMs: 5000, deep: true, openMenu: true } },
      20000
    );
    if (currentRecordingLabel !== label) return;
    if (operationId && currentRecordingOperationId !== operationId) return;
    if (!res || res.ok !== true || res.stale === true) return;
    const snapshot = {
      url: typeof res.url === 'string' ? res.url : '',
      trackId: typeof res.trackId === 'string' ? res.trackId : '',
      generation:
        typeof res.generation === 'number' && Number.isFinite(res.generation)
          ? res.generation
          : null
    };
    // P1-7: a caption extraction that started on Lesson A but finished after
    // an unnoticed switch must never be attached to the active recording.
    if (
      !captionSnapshotMatches(
        {
          url: currentRecordingLessonUrl,
          trackId: currentRecordingCaptionTrackId,
          generation: currentRecordingCaptionGeneration
        },
        snapshot
      )
    ) {
      return;
    }
    const captions = Array.isArray(res.captions) ? res.captions : [];
    const captionIntervals = Array.isArray(res.captionIntervals) ? res.captionIntervals : [];
    if (
      res.status === 'blocked_login' &&
      currentRecordingCaptions.length > 0
    ) {
      return;
    }
    currentRecordingCaptions = captions;
    currentRecordingCaptionIntervals = captionIntervals;
    currentRecordingCaptionsTruncated = res.captionsTruncated === true;
    currentRecordingCaptionTrackId = snapshot.trackId || currentRecordingCaptionTrackId;
    currentRecordingCaptionGeneration =
      snapshot.generation !== null ? snapshot.generation : currentRecordingCaptionGeneration;
    await saveRecordingContextCheckpoint().catch(() => false);
    await sendToOffscreen(
      {
        type: 'SD_OFFSCREEN_PATCH_META',
        ownerId: currentRecordingOwnerId,
        operationId: currentRecordingOperationId,
        patch: {
          captions,
          captionIntervals,
          captionStatus: (res && res.status) || 'none',
          captionsTruncated: currentRecordingCaptionsTruncated,
          captionCoverageSeconds:
            res && typeof res.captionCoverageSeconds === 'number'
              ? res.captionCoverageSeconds
              : null
        }
      },
      5000
    );
  } catch {
    /* captions are optional */
  }
}

// E03: notice content.js before/together with recording so it can build the
// rate/pause/seek timeline. Restricted pages legitimately fail here and then
// the upload honestly omits rateSegments.
async function startRateTimelineCapture(tabId, sessionId) {
  try {
    const res = await sendTabMessage(
      tabId,
      { type: 'SD_CONTENT_RATE_TIMELINE_START', sessionId },
      4000
    );
    return !!(res && res.ok);
  } catch {
    return false;
  }
}

function clockRound(value) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.round(num * 100) / 100 : null;
}

function finiteNonNegativeSeconds(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? clockRound(numeric) : null;
}

/**
 * E03/M09: rebase one slice's raw rateSegments so `wallStartMs` is measured
 * from this slice's recording start (0) and clipped to
 * `[sliceStartMs, sliceEndMs]`. A leading gap is filled so the first segment
 * always starts at wall 0 (never at the previous slice's wall clock).
 */
export function rebaseSegmentRateSegments(segments, sliceStartMs, sliceEndMs) {
  const raw = (Array.isArray(segments) ? segments : [])
    .map((segment) => {
      const rate = Number(segment && segment.playbackRate);
      return {
        videoStart: Number(segment && segment.videoStart),
        videoEnd: Number(segment && segment.videoEnd),
        wallStartMs: Number(segment && segment.wallStartMs),
        wallEndMs: Number(segment && segment.wallEndMs),
        playbackRate: Number.isFinite(rate) && rate > 0 ? rate : 1,
        paused: !!(segment && segment.paused === true)
      };
    })
    .filter((segment) =>
      [segment.videoStart, segment.videoEnd, segment.wallStartMs, segment.wallEndMs].every(
        Number.isFinite
      )
    )
    .map((segment) => ({
      ...segment,
      videoEnd: Math.max(segment.videoStart, segment.videoEnd),
      wallEndMs: Math.max(segment.wallStartMs, segment.wallEndMs)
    }));
  if (raw.length === 0) return [];
  raw.sort((a, b) => a.wallStartMs - b.wallStartMs || a.videoStart - b.videoStart);
  const startedAt = Number.isFinite(Number(sliceStartMs))
    ? Number(sliceStartMs)
    : raw[0].wallStartMs;
  const lastEndMs = raw[raw.length - 1].wallEndMs;
  const endedAt = Math.max(
    startedAt,
    Number.isFinite(Number(sliceEndMs)) ? Number(sliceEndMs) : lastEndMs
  );
  const videoAt = (segment, deltaSeconds) =>
    segment.paused
      ? segment.videoStart
      : Math.min(
          segment.videoEnd,
          segment.videoStart + Math.max(0, deltaSeconds) * segment.playbackRate
        );
  const out = [];
  for (const segment of raw) {
    if (segment.wallEndMs <= startedAt || segment.wallStartMs >= endedAt) continue;
    const clipStart = Math.max(segment.wallStartMs, startedAt);
    const clipEnd = Math.min(segment.wallEndMs, endedAt);
    if (clipEnd <= clipStart) continue;
    const videoStart = videoAt(segment, (clipStart - segment.wallStartMs) / 1000);
    const videoEnd = Math.max(videoStart, videoAt(segment, (clipEnd - segment.wallStartMs) / 1000));
    out.push({
      videoStart: clockRound(videoStart),
      videoEnd: clockRound(videoEnd),
      wallStartMs: Math.round(clipStart - startedAt),
      wallEndMs: Math.round(clipEnd - startedAt),
      playbackRate: segment.playbackRate,
      ...(segment.paused ? { paused: true } : {})
    });
  }
  if (out.length === 0) {
    // Clock mismatch fallback: keep this slice's timeline instead of dropping
    // it, re-zeroed to its own first sample.
    const base = raw[0].wallStartMs;
    return raw.map((segment) => ({
      videoStart: clockRound(segment.videoStart),
      videoEnd: clockRound(segment.videoEnd),
      wallStartMs: Math.round(segment.wallStartMs - base),
      wallEndMs: Math.round(segment.wallEndMs - base),
      playbackRate: segment.playbackRate,
      ...(segment.paused ? { paused: true } : {})
    }));
  }
  if (out[0].wallStartMs > 0) {
    const first = out[0];
    const gapSeconds = first.wallStartMs / 1000;
    const gapVideoStart = first.paused
      ? first.videoStart
      : Math.max(0, first.videoStart - gapSeconds * first.playbackRate);
    out.unshift({
      videoStart: clockRound(gapVideoStart),
      videoEnd: clockRound(first.videoStart),
      wallStartMs: 0,
      wallEndMs: first.wallStartMs,
      playbackRate: first.playbackRate,
      ...(first.paused ? { paused: true } : {})
    });
  }
  return out;
}

/** E03: clip absolute video-time caption intervals to one audio slice. */
export function clipCaptionIntervalsForSlice(intervals, videoStart, videoEnd) {
  const lo = Number(videoStart);
  const hi = Number(videoEnd);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return [];
  const out = [];
  for (const interval of Array.isArray(intervals) ? intervals : []) {
    if (!Array.isArray(interval) || interval.length < 2) continue;
    const left = Number(interval[0]);
    const right = Number(interval[1]);
    if (!Number.isFinite(left) || !Number.isFinite(right)) continue;
    const start = Math.max(lo, Math.min(left, right));
    const end = Math.min(hi, Math.max(left, right));
    if (end > start) out.push([clockRound(start), clockRound(end)]);
  }
  out.sort((a, b) => a[0] - b[0]);
  return out;
}

/**
 * P1-3: slice actual caption cues (`{ from, to?, text }`) to a segment's
 * absolute `[startSec, endSec]` window. Missing `to` is inferred exactly like
 * content.js (`min(nextStart, from + 6)`). Returns [] when the window is
 * invalid or nothing overlaps — callers must NOT fall back to the full list.
 */
export function clipCaptionsToWindow(captions, startSec, endSec) {
  const lo = Number(startSec);
  const hi = Number(endSec);
  if (!Number.isFinite(lo) || !Number.isFinite(hi) || hi <= lo) return [];
  const entries = [];
  (Array.isArray(captions) ? captions : []).forEach((cue, index) => {
    if (!cue || typeof cue !== 'object') return;
    const from = Number(cue.from);
    if (!Number.isFinite(from)) return;
    const to = Number(cue.to);
    entries.push({
      index,
      cue,
      from,
      to: Number.isFinite(to) && to > from ? to : null
    });
  });
  entries.sort((a, b) => a.from - b.from || a.index - b.index);
  const out = [];
  for (let index = 0; index < entries.length; index += 1) {
    const entry = entries[index];
    let end = entry.to;
    if (end === null) {
      let nextStart = null;
      for (let next = index + 1; next < entries.length; next += 1) {
        if (entries[next].from > entry.from) {
          nextStart = entries[next].from;
          break;
        }
      }
      const capped = entry.from + 6;
      end = nextStart !== null ? Math.min(nextStart, capped) : capped;
      if (!(end > entry.from)) end = capped;
    }
    if (end <= lo || entry.from >= hi) continue;
    const clippedFrom = Math.max(lo, entry.from);
    const clippedTo = Math.min(hi, end);
    if (!(clippedTo > clippedFrom)) continue;
    out.push({
      ...entry.cue,
      from: clockRound(clippedFrom),
      to: clockRound(clippedTo)
    });
  }
  return out;
}

function captionCoverageSecondsFor(captions) {
  let min = null;
  let max = null;
  for (const cue of Array.isArray(captions) ? captions : []) {
    const from = Number(cue && cue.from);
    if (!Number.isFinite(from)) continue;
    const rawTo = Number(cue && cue.to);
    const to = Number.isFinite(rawTo) && rawTo >= from ? rawTo : from;
    if (min === null || from < min) min = from;
    if (max === null || to > max) max = to;
  }
  if (min === null || max === null) return null;
  return clockRound(Math.max(0, max - min));
}

/**
 * P1-3: explicit empty caption patch for slices whose clock is unavailable —
 * overrides the recording-wide cue list instead of falling back to it.
 */
export function emptySliceCaptionPatch() {
  return { captions: [], captionIntervals: [], captionCoverageSeconds: null };
}

/**
 * P1-3: attach caption cues clipped to the slice patch's own
 * `[videoStartSeconds, videoEndSeconds]` window (and recompute coverage for
 * that window). A missing/clock-less patch yields the explicit empty patch so
 * the recording-wide cue list is never sent with a slice.
 */
export function withSliceCaptions(patch, captions) {
  if (!patch || typeof patch !== 'object') return emptySliceCaptionPatch();
  const lo = Number(patch.videoStartSeconds ?? patch.startedAtSeconds);
  const hi = Number(patch.videoEndSeconds ?? patch.endedAtSeconds);
  const clipped = clipCaptionsToWindow(captions, lo, hi);
  return {
    ...patch,
    captions: clipped,
    captionCoverageSeconds: captionCoverageSecondsFor(clipped)
  };
}

/** E03: `[videoStart, videoEnd]` + wall span covered by one slice's segments. */
export function summarizeSliceClock(rateSegments) {
  if (!Array.isArray(rateSegments) || rateSegments.length === 0) return null;
  let videoStart = Infinity;
  let videoEnd = -Infinity;
  let wallStartMs = Infinity;
  let wallEndMs = -Infinity;
  for (const segment of rateSegments) {
    if (!segment || typeof segment !== 'object') continue;
    const vs = Number(segment.videoStart);
    const ve = Number(segment.videoEnd);
    const ws = Number(segment.wallStartMs);
    const we = Number(segment.wallEndMs);
    if (![vs, ve, ws, we].every(Number.isFinite)) continue;
    videoStart = Math.min(videoStart, vs);
    videoEnd = Math.max(videoEnd, ve);
    wallStartMs = Math.min(wallStartMs, ws);
    wallEndMs = Math.max(wallEndMs, we);
  }
  if (!Number.isFinite(videoStart) || !Number.isFinite(videoEnd)) return null;
  return {
    videoStartSeconds: clockRound(Math.max(0, videoStart)),
    videoEndSeconds: clockRound(Math.max(0, videoEnd)),
    wallStartMs: Math.round(wallStartMs),
    wallEndMs: Math.round(wallEndMs)
  };
}

/**
 * E03/M09: full per-segment metadata patch — independent `[videoStart,
 * videoEnd]`, slice-local `rateSegments` and captionIntervals clipped to the
 * slice. Returns null when the slice has no usable clock.
 */
export function buildSliceMetaPatch(input) {
  const rateSegments = Array.isArray(input && input.rateSegments) ? input.rateSegments : [];
  const bounds = summarizeSliceClock(rateSegments);
  if (!bounds) return null;
  const captionIntervals = clipCaptionIntervalsForSlice(
    input && input.captionIntervals,
    bounds.videoStartSeconds,
    bounds.videoEndSeconds
  );
  const slicePlaybackRate = playbackRateFor(rateSegments[0] && rateSegments[0].playbackRate);
  return {
    startedAtSeconds: bounds.videoStartSeconds,
    endedAtSeconds: bounds.videoEndSeconds,
    videoStartSeconds: bounds.videoStartSeconds,
    videoEndSeconds: bounds.videoEndSeconds,
    ...(slicePlaybackRate !== null ? { playbackRate: slicePlaybackRate } : {}),
    t: bounds.videoStartSeconds,
    captionIntervals,
    rateSegments
  };
}

async function fetchRateSegments(tabId) {
  try {
    const res = await sendTabMessage(tabId, { type: 'SD_CONTENT_RATE_TIMELINE_STOP' }, 5000);
    return res && res.ok && Array.isArray(res.rateSegments) ? res.rateSegments : [];
  } catch {
    return [];
  }
}

async function fetchCaptionSnapshot(tabId) {
  try {
    const res = await sendTabMessage(
      tabId,
      { type: 'SD_CONTENT_EXTRACT_CAPTIONS', opts: { waitMs: 1200, deep: true, openMenu: false } },
      6000
    );
    if (!res || !res.ok) return { ok: false, url: '', captions: [], captionIntervals: [] };
    return {
      ok: true,
      url: typeof res.url === 'string' ? res.url : '',
      trackId: typeof res.trackId === 'string' ? res.trackId : '',
      generation:
        typeof res.generation === 'number' && Number.isFinite(res.generation)
          ? res.generation
          : null,
      captions: Array.isArray(res.captions) ? res.captions : [],
      captionIntervals: Array.isArray(res.captionIntervals) ? res.captionIntervals : [],
      captionsTruncated: res.captionsTruncated === true,
      status: typeof res.status === 'string' ? res.status : '',
      captionCoverageSeconds:
        typeof res.captionCoverageSeconds === 'number' ? res.captionCoverageSeconds : null
    };
  } catch {
    return { ok: false, url: '', captions: [], captionIntervals: [], status: 'unavailable' };
  }
}

/**
 * E03/M09: stop the content-script rate timeline to get this slice's
 * incremental rateSegments and (unless this is the final slice) immediately
 * START a fresh timeline for the next slice. Serialized so overlapping roll
 * requests can never interleave STOP/START.
 */
function withSegmentClockLock(fn) {
  const next = segmentClockChain.then(fn, fn);
  segmentClockChain = next.then(
    () => undefined,
    () => undefined
  );
  return next;
}

/** E03/M09: STOP the content timeline (this slice's rateSegments) and,
 * unless disabled, START a fresh one for the next slice — serialized. */
function resetSegmentClock(tabId, options = {}) {
  return withSegmentClockLock(async () => {
    const rawSegments = await fetchRateSegments(tabId);
    const result =
      typeof options.transform === 'function' ? await options.transform(rawSegments) : rawSegments;
    if (options.restart !== false) {
      await startRateTimelineCapture(tabId, options.sessionId || null);
      if (currentSegmentClock && currentSegmentClock.ownerId === currentRecordingOwnerId) {
        currentSegmentClock.startedAtMs = Date.now();
        currentSegmentClock.segments = (currentSegmentClock.segments || 0) + 1;
      }
    }
    return result;
  });
}

async function handleOffscreenSegment(message) {
  // P1-3: after a SW restart restore the authoritative context before
  // validating owner/clock. Unrecoverable contexts are explicitly marked
  // unknown instead of fabricating a fresh 0-based clock.
  if (!currentRecordingOwnerId) {
    await restoreRecordingContextOnce().catch(() => false);
  }
  const ownerId = typeof message.ownerId === 'string' ? message.ownerId : '';
  let tabId = Number(message.tabId || currentRecordingTabId || 0);
  if (
    !tabId ||
    !currentRecordingOwnerId ||
    (ownerId && ownerId !== currentRecordingOwnerId) ||
    (currentRecordingTabId && tabId !== Number(currentRecordingTabId))
  ) {
    return {
      ok: true,
      timeUnknown: true,
      patch: { ...emptySliceCaptionPatch(), timeUnknown: true },
      error: '当前没有匹配的录音会话，分片时钟标记为未知'
    };
  }
  const final = message.final === true;
  const segmentIndex = Number.isFinite(Number(message.segmentIndex))
    ? Math.max(0, Math.floor(Number(message.segmentIndex)))
    : 0;
  const endMs =
    typeof message.segmentEndedAt === 'number' && Number.isFinite(message.segmentEndedAt)
      ? message.segmentEndedAt
      : Date.now();
  const patch = await resetSegmentClock(tabId, {
    restart: !final,
    sessionId: `${currentRecordingOperationId || 'rec'}:seg-${segmentIndex + 1}`,
    transform: async (rawSegments) => {
      if (rawSegments.length === 0) {
        return {
          ok: true,
          patch: {
            ...emptySliceCaptionPatch(),
            ...(currentRecordingClockUnknown ? { timeUnknown: true } : {})
          }
        };
      }
      const startMs =
        typeof message.segmentStartedAt === 'number' && Number.isFinite(message.segmentStartedAt)
          ? message.segmentStartedAt
          : currentSegmentClock && currentSegmentClock.ownerId === currentRecordingOwnerId
            ? currentSegmentClock.startedAtMs
            : endMs;
      const rebased = rebaseSegmentRateSegments(rawSegments, startMs, endMs);
      const captionSnapshot = await fetchCaptionSnapshot(tabId);
      const expectedCaption = {
        url: currentRecordingLessonUrl,
        trackId: currentRecordingCaptionTrackId,
        generation: currentRecordingCaptionGeneration
      };
      // Ignore a snapshot extracted after an unnoticed SPA switch: it belongs
      // to the next lesson and must never be clipped into this slice.
      const snapshotMatchesLesson = captionSnapshotMatches(expectedCaption, captionSnapshot);
      // P1-7: distinguish "confirmed empty" from "unavailable / login-gated".
      // An unavailable snapshot must never erase captions already cached for
      // this lesson.
      const snapshotConfirmed =
        captionSnapshot.ok &&
        snapshotMatchesLesson &&
        captionSnapshot.status !== 'blocked_login' &&
        captionSnapshot.status !== 'stale_lesson';
      if (snapshotConfirmed) {
        currentRecordingCaptions = captionSnapshot.captions;
        currentRecordingCaptionIntervals = captionSnapshot.captionIntervals;
        currentRecordingCaptionsTruncated = captionSnapshot.captionsTruncated === true;
        currentRecordingCaptionTrackId =
          captionSnapshot.trackId || currentRecordingCaptionTrackId;
        currentRecordingCaptionGeneration =
          captionSnapshot.generation !== null
            ? captionSnapshot.generation
            : currentRecordingCaptionGeneration;
      }
      const captionIntervalsForSlice = snapshotMatchesLesson
        ? snapshotConfirmed
          ? captionSnapshot.captionIntervals
          : currentRecordingCaptionIntervals
        : currentRecordingCaptionIntervals;
      const captionsForSlice = snapshotMatchesLesson
        ? snapshotConfirmed
          ? captionSnapshot.captions
          : currentRecordingCaptions
        : currentRecordingCaptions;
      return {
        ok: true,
        patch: {
          ...withSliceCaptions(
            buildSliceMetaPatch({
              rateSegments: rebased,
              captionIntervals: captionIntervalsForSlice
            }),
            captionsForSlice
          ),
          ...(currentRecordingClockUnknown ? { timeUnknown: true } : {}),
          captionsTruncated: currentRecordingCaptionsTruncated === true
        }
      };
    }
  });
  if (!final && currentSegmentClock) {
    currentSegmentClock.segmentStartedAtMs = Date.now();
    await saveRecordingContextCheckpoint().catch(() => false);
  }
  return patch;
}

async function handleRecordStart(message) {
  const tabId = Number(message.tabId);
  if (!tabId) {
    return { ok: false, error: '缺少录音所需的标签页' };
  }
  const settings = await loadSettings();
  if (!settings.token) {
    return { ok: false, error: '尚未配置本地令牌：请先在 Popup 连接配置区保存 StudyDesk 本地令牌' };
  }
  // P1-8: prewarm the page probe + companion image FIRST. The one-shot
  // tabCapture streamId is only requested right before the handoff below.
  const pageInfo =
    message.prefetchedPageInfo && typeof message.prefetchedPageInfo === 'object'
      ? message.prefetchedPageInfo
      : await getPageInfo(tabId, { warmCaptions: true });
  const webDistill = isWebDistillAudioRequest(message);
  // Audio-only distill never captures a second screenshot; old receivers still
  // require an image data URL, so use the same tiny placeholder they expect.
  const picked = webDistill
    ? {
        image: PLACEHOLDER_IMAGE,
        source: 'placeholder',
        rect: null,
        t: pageInfo.t ?? null
      }
    : await pickRecordingImage(tabId, pageInfo);
  const label =
    typeof message.label === 'string' && message.label ? message.label : `audio-${Date.now()}`;
  const ownerId = newOwnerId();
  const operationId = newOperationId();
  const capturedAt = nowIso();
  const startedAtSeconds =
    typeof pageInfo.t === 'number' && Number.isFinite(pageInfo.t) ? pageInfo.t : null;
  const identity = lessonAudioIdentity(pageInfo);
  const videoDurationSeconds = normalizeVideoDurationSeconds(
    message.videoDurationSeconds ??
      message.durationSeconds ??
      pageInfo.duration ??
      pageInfo.videoDurationSeconds ??
      identity.videoDurationSeconds
  );
  const sessionId =
    typeof message.sessionId === 'string' && message.sessionId.trim()
      ? message.sessionId.trim()
      : typeof message.sessionId === 'number' && Number.isFinite(message.sessionId)
        ? webDistill
          ? `auto-${message.sessionId}`
          : String(message.sessionId)
        : null;
  const localSessionId = autoSessionIdFromKey(message.localSessionId ?? message.sessionId);
  const requestVideoStart = finiteNonNegativeSeconds(
    message.videoStartSeconds ?? message.startedAtSeconds
  );
  const meta = {
    label,
    source: 'extension',
    transport: 'ws',
    ...(webDistill
      ? {
          kind: 'web_distill',
          track: 'distill',
          audioOnly: true,
          hasImage: false
        }
      : { track: 'manual' }),
    operationId,
    ...(localSessionId !== null ? { localSessionId } : {}),
    // D11: recording start instant (actual audio capture time).
    capturedAt,
    sessionId,
    ...identity,
    ...(videoDurationSeconds !== null
      ? { durationSeconds: videoDurationSeconds, videoDurationSeconds }
      : {}),
    t: requestVideoStart ?? picked.t ?? identity.t ?? null,
    // E03: report the true recording start position; the end is probed again
    // on stop and uploaded as endedAtSeconds (never subtract start from itself).
    ...(requestVideoStart !== null
      ? {
          startedAtSeconds: requestVideoStart,
          videoStartSeconds: requestVideoStart
        }
      : startedAtSeconds !== null
        ? { startedAtSeconds, videoStartSeconds: startedAtSeconds }
        : {}),
    playbackRate: playbackRateFor(message.playbackRate ?? pageInfo.playbackRate),
    rect: picked.rect || null,
    image: picked.image,
    stats: { imageSource: picked.source },
    recording: {
      startedAt: capturedAt,
      startedAtSeconds: requestVideoStart ?? startedAtSeconds,
      monitor: true,
      operationId
    }
  };
  let offscreenInfo = { created: false };
  try {
    offscreenInfo = message.ensureOffscreenReady === true
      ? { created: false, reused: true }
      : await ensureOffscreen();
  } catch (error) {
    return { ok: false, error: errText(error) };
  }
  let streamId = typeof message.streamId === 'string' ? message.streamId : '';
  if (!streamId) {
    try {
      if (!chrome.tabCapture || typeof chrome.tabCapture.getMediaStreamId !== 'function') {
        throw new Error('当前浏览器不支持获取标签页音频流');
      }
      streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tabId });
    } catch (error) {
      if (offscreenInfo.created) await closeOffscreenIfIdle();
      return { ok: false, error: `录音未启动：${errText(error)}（仅截图）` };
    }
  }
  let res = null;
  try {
    res = await sendToOffscreen(
      {
        type: 'SD_OFFSCREEN_START',
        streamId,
        tabId,
        label,
        ownerId,
        operationId,
        segmentOperationIdPrefix: operationId,
        autoTrack: webDistill,
        ...(localSessionId !== null ? { localSessionId } : {}),
        meta,
        config: { receiverUrl: settings.receiverUrl, token: settings.token }
      },
      OFFSCREEN_START_TIMEOUT_MS
    );
  } catch (error) {
    res = { ok: false, error: errText(error) };
  }
  if (!res || !res.ok) {
    // P1-8: a slow START may still land after the SW-side timeout. Cancel the
    // exact owner once so a late ACK can never start a surprise recording.
    try {
      await sendToOffscreen({ type: 'SD_OFFSCREEN_ABORT', ownerId }, 2500);
    } catch {
      /* best-effort */
    }
    // E04: never close a shared offscreen document owned by another tab's
    // active recording; only close when this call created an idle one.
    if (offscreenInfo.created) await closeOffscreenIfIdle();
    await refreshBadge();
    const reason =
      res && res.error
        ? typeof res.error === 'string'
          ? res.error
          : res.error.message || JSON.stringify(res.error)
        : '录音启动失败';
    return { ok: false, error: reason };
  }
  currentRecordingLabel = label;
  currentRecordingOwnerId = ownerId;
  currentRecordingTabId = tabId;
  currentRecordingOperationId = operationId;
  currentRecordingLocalSessionId =
    localSessionId !== null && Number.isFinite(localSessionId) ? localSessionId : null;
  currentRecordingAutoTrack = webDistill;
  currentRecordingClockUnknown = false;
  currentRecordingGeneration += 1;
  currentRecordingCaptions = Array.isArray(pageInfo.captions) ? pageInfo.captions : [];
  currentRecordingCaptionIntervals = Array.isArray(pageInfo.captionIntervals)
    ? pageInfo.captionIntervals
    : [];
  currentRecordingCaptionsTruncated = pageInfo.captionsTruncated === true;
  currentRecordingCaptionTrackId =
    typeof pageInfo.captionTrackId === 'string' ? pageInfo.captionTrackId : '';
  currentRecordingCaptionGeneration = Number.isFinite(Number(pageInfo.captionGeneration))
    ? Number(pageInfo.captionGeneration)
    : null;
  currentRecordingLessonUrl = normalizeLessonUrl(pageInfo.url || '');
  const startedAtMs = Date.parse(res.startedAt || '');
  currentSegmentClock = {
    ownerId,
    tabId,
    operationId,
    startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : Date.now(),
    segments: 0,
    videoStartSeconds: requestVideoStart ?? startedAtSeconds,
    playbackRate: playbackRateFor(message.playbackRate ?? pageInfo.playbackRate),
    sessionId: sessionId || ''
  };
  await saveRecordingContextCheckpoint({
    label,
    ownerId,
    tabId,
    operationId,
    sessionId: sessionId || '',
    localSessionId,
    startedAtMs: currentSegmentClock.startedAtMs,
    segmentStartedAtMs: Date.now(),
    videoStartSeconds: currentSegmentClock.videoStartSeconds,
    playbackRate: currentSegmentClock.playbackRate,
    lessonUrl: currentRecordingLessonUrl,
    autoTrack: webDistill
  });
  await refreshBadge();
  await startRateTimelineCapture(tabId, operationId);
  void patchCaptionsDuringRecording(tabId, label, operationId);
  return {
    ok: true,
    label,
    ownerId,
    operationId,
    startedAt: res.startedAt || nowIso(),
    startedAtSeconds: requestVideoStart ?? startedAtSeconds,
    mimeType: res.mimeType || 'audio/webm;codecs=opus',
    monitor: res.monitor || null,
    track: res.track || null
  };
}

async function handleRecordStop(options = {}) {
  // P1-3/P0-2: after a SW restart restore the authoritative owner/clip clock
  // before probing the page or telling offscreen to stop.
  if (!currentRecordingOwnerId) {
    await restoreRecordingContextOnce().catch(() => false);
  }
  const contexts = await getOffscreenContexts();
  if (!contexts.length) {
    currentRecordingLabel = null;
    currentRecordingLocalSessionId = null;
    currentRecordingAutoTrack = false;
    currentRecordingClockUnknown = false;
    currentRecordingGeneration += 1;
    await clearRecordingContextCheckpoint().catch(() => false);
    await refreshBadge();
    return { ok: false, error: '当前没有进行中的录音' };
  }
  const preferredOwner =
    typeof options.ownerId === 'string' ? options.ownerId.trim() : '';
  let ownerId = currentRecordingOwnerId || preferredOwner;
  const activeState = await handleRecordState().catch(() => null);
  const active = activeState && activeState.active ? activeState.active : null;
  if (active && active.ownerId) {
    if (ownerId && active.ownerId !== ownerId) {
      return {
        ok: false,
        error: '当前录音属于另一个标签会话：已拒绝停止（不会影响其他标签的录音）'
      };
    }
    if (!ownerId) ownerId = String(active.ownerId);
    if (!currentRecordingTabId && Number(active.tabId) > 0) {
      currentRecordingTabId = Number(active.tabId);
    }
  }
  if (!ownerId) {
    await refreshBadge();
    return {
      ok: false,
      error: '无法确认当前录音的归属：为避免动到其他标签页的录音，已拒绝停止'
    };
  }
  let stopInfo = null;
  // E03: probe the player once more at stop and upload endedAtSeconds.
  if (currentRecordingTabId) {
    try {
      stopInfo = await getPageInfo(currentRecordingTabId);
      if (typeof stopInfo.t === 'number' && Number.isFinite(stopInfo.t)) {
        await sendToOffscreen(
          {
            type: 'SD_OFFSCREEN_PATCH_META',
            ownerId,
            operationId: currentRecordingOperationId || '',
            patch: { endedAtSeconds: stopInfo.t }
          },
          5000
        );
      }
    } catch {
      /* optional: endedAtSeconds stays absent if page is gone */
    }
  }
  // E03/M09: build the LAST slice's own clock + caption intervals (serialized
  // with any in-flight roll request; the content timeline is stopped, never
  // restarted). The final segment carries only this slice — never the whole
  // recording's rateSegments.
  let finalMetaPatch = null;
  if (currentRecordingTabId) {
    try {
      const tabId = currentRecordingTabId;
      finalMetaPatch = await resetSegmentClock(tabId, {
        restart: false,
        transform: async (rawSegments) => {
          if (rawSegments.length === 0) {
            return {
              ...emptySliceCaptionPatch(),
              timeUnknown: currentRecordingClockUnknown === true,
              captionsTruncated: currentRecordingCaptionsTruncated === true
            };
          }
          const clock =
            currentSegmentClock &&
            currentSegmentClock.ownerId === currentRecordingOwnerId &&
            !currentRecordingClockUnknown
              ? currentSegmentClock
              : null;
          const startMs = clock ? clock.startedAtMs : null;
          const endMs = Date.now();
          const rebased = rebaseSegmentRateSegments(rawSegments, startMs, endMs);
          // Use the cached cues of the lesson being recorded: a stop after an
          // SPA switch must not probe Lesson B's captions for Lesson A's audio.
          const stopPatch = withSliceCaptions(
            buildSliceMetaPatch({
              rateSegments: rebased,
              captionIntervals: currentRecordingCaptionIntervals
            }),
            currentRecordingCaptions
          );
          return {
            ...stopPatch,
            timeUnknown: currentRecordingClockUnknown === true,
            captionsTruncated: currentRecordingCaptionsTruncated === true,
            ...(currentRecordingCaptionTrackId
              ? { trackId: currentRecordingCaptionTrackId }
              : {}),
            ...(currentRecordingCaptionGeneration
              ? { generation: currentRecordingCaptionGeneration }
              : {})
          };
        }
      });
    } catch {
      finalMetaPatch = null;
    }
  }
  let res;
  let timedOut = false;
  try {
    res = await sendToOffscreen(
      {
        type: 'SD_OFFSCREEN_STOP',
        ownerId,
        ...(finalMetaPatch ? { finalMetaPatch } : {})
      },
      STOP_TIMEOUT_MS
    );
  } catch (error) {
    timedOut = true;
    res = { ok: false, pending: true, error: errText(error) };
  }
  if (timedOut || (res && res.pending)) {
    // E05: UI wait timed out — offscreen keeps uploading in the background and
    // must NOT be killed.
    const pendingSummary = {
      ok: false,
      pending: true,
      label: currentRecordingLabel,
      operationId: currentRecordingOperationId,
      error:
        '后台仍在上传：上传链路（WS → HTTP 回退）可能较慢，完成后可在录音状态里查看结果；不要重复停止。',
      at: nowIso()
    };
    try {
      await chrome.storage.local.set({ [LAST_RECORDING_KEY]: pendingSummary });
    } catch {
      /* ignore */
    }
    const pending = await refreshPendingAudioSegments();
    await refreshBadge();
    return {
      ...pendingSummary,
      pendingUploads: pending.count,
      pendingError: pending.lastError,
      pendingAudioSegments: pending
    };
  }
  currentRecordingLabel = null;
  currentRecordingOwnerId = null;
  currentRecordingTabId = null;
  currentRecordingOperationId = null;
  currentRecordingLocalSessionId = null;
  currentRecordingAutoTrack = false;
  currentRecordingClockUnknown = false;
  currentRecordingGeneration += 1;
  currentRecordingCaptions = [];
  currentRecordingCaptionIntervals = [];
  currentRecordingCaptionsTruncated = false;
  currentRecordingCaptionTrackId = '';
  currentRecordingCaptionGeneration += 1;
  currentRecordingLessonUrl = '';
  currentSegmentClock = null;
  await clearRecordingContextCheckpoint().catch(() => false);
  await closeOffscreenIfIdle();
  const upload = (res && res.upload) || null;
  const segmentResults = Array.isArray(res && res.segments) ? res.segments : [];
  const summary = {
    ok: !!(res && res.ok),
    label: (res && res.label) || null,
    operationId: (res && res.operationId) || null,
    sessionId: (res && res.sessionId) || null,
    localSessionId:
      res && res.localSessionId !== undefined && res.localSessionId !== null
        ? Number(res.localSessionId)
        : null,
    interrupted: !!(res && res.interrupted),
    interruptedAt: (res && res.interruptedAt) || null,
    monitorPlayback: (res && res.monitor && res.monitor.playback) || null,
    durationMs: res && Number.isFinite(res.durationMs) ? res.durationMs : null,
    blobBytes: res && Number.isFinite(res.blobBytes) ? res.blobBytes : null,
    mimeType: (res && res.mimeType) || null,
    transport: (upload && upload.transport) || null,
    cardId: (upload && upload.cardId) || null,
    anchor: (upload && upload.anchor) || null,
    idempotentReplay: !!(upload && upload.idempotent_replay),
    segmentCount: segmentResults.length,
    segments: segmentResults.map((segment) => ({
      segmentIndex: typeof segment.segmentIndex === 'number' ? segment.segmentIndex : null,
      segmentTotal: typeof segment.segmentTotal === 'number' ? segment.segmentTotal : null,
      operationId: segment.operationId || null,
      cardId: segment.cardId || null,
      anchor: segment.anchor || null,
      ok: segment.ok === true,
      bytes: typeof segment.bytes === 'number' ? segment.bytes : null,
      error: segment.error || null
    })),
    error: (res && res.error) || null,
    at: nowIso()
  };
  const pending = await syncPendingAudioFromOffscreenState({
    pendingUploads: res && res.pendingUploads,
    remainingBySessionId: res && res.remainingBySessionId,
    backgroundUploadsBySessionId: res && res.backgroundUploadsBySessionId,
    durableAudioCount: res && res.durableAudioCount,
    memoryOnlyPendingCount: res && res.memoryOnlyPendingCount,
    storageError: res && res.storageError,
    pendingSettlementCount: res && res.pendingSettlementCount,
    unackedSettlementsBySessionId: res && res.unackedSettlementsBySessionId,
    unackedOperationIds: res && res.unackedOperationIds,
    pendingError: res && res.pendingUploads > 0 ? res.pendingError || res.error : null,
    lastCompleted: res
  });
  try {
    await chrome.storage.local.set({ [LAST_RECORDING_KEY]: summary });
  } catch {
    /* ignore quota errors */
  }
  await refreshBadge();
  return {
    ...summary,
    pendingUploads: pending.count,
    pendingError: pending.lastError,
    pendingAudioSegments: pending
  };
}

async function handleRecordState() {
  let last = null;
  try {
    const stored = await chrome.storage.local.get(LAST_RECORDING_KEY);
    last = stored[LAST_RECORDING_KEY] || null;
  } catch {
    last = null;
  }
  let contexts = await getOffscreenContexts();
  if (!contexts.length) {
    try {
      await recoverPendingAudioFromDurable();
    } catch {
      /* best-effort */
    }
    contexts = await getOffscreenContexts();
  }
  if (!contexts.length) {
    const durable = await currentDurableAudioCount();
    if (durable > 0) {
      const pending = await savePendingAudioSegments({
        ...normalizePendingAudioSnapshot(pendingAudioSegments),
        count: Math.max(normalizePendingAudioSnapshot(pendingAudioSegments).count, durable),
        durableAudioCount: durable,
        memoryOnlyPendingCount: 0,
        lastError:
          normalizePendingAudioSnapshot(pendingAudioSegments).lastError ||
          '待上传录音已保存在扩展本地存储，后台录音文档未响应（状态未知）',
        updatedAt: nowIso()
      });
      return {
        ok: true,
        active: null,
        backgroundUploads: 0,
        last,
        pendingUploads: pending.count,
        pendingError: pending.lastError,
        pendingAudioSegments: pending
      };
    }
    const before = normalizePendingAudioSnapshot(pendingAudioSegments);
    const hadPending = before.count > 0 || !!before.lastError;
    if (hadPending) {
      await markPendingAudioLostInAutoState(
        '后台录音文档已关闭，待重传的录音分片缓存已丢失：无法继续补传，请在 StudyDesk 本地库核对已落盘部分'
      );
    } else {
      let auto = null;
      try {
        auto = await readAutoState();
      } catch {
        auto = null;
      }
      if (stateHasAudioPending(auto)) {
        await markPendingAudioLostInAutoState(
          '后台录音文档已关闭，待补传的录音分片缓存已丢失：无法继续补传，请在 StudyDesk 本地库核对已落盘部分'
        );
      }
    }
    const pending = hadPending
      ? await savePendingAudioSegments({ count: 0, lastError: null, updatedAt: nowIso() })
      : pendingAudioSegments;
    return {
      ok: true,
      active: null,
      backgroundUploads: 0,
      last,
      pendingUploads: pending.count,
      pendingError: pending.lastError,
      pendingAudioSegments: pending
    };
  }
  try {
    const state = await sendToOffscreen({ type: 'SD_OFFSCREEN_STATE' }, 4000);
    const pending = await syncPendingAudioFromOffscreenState(state);
    return {
      ok: true,
      active: (state && state.active) || null,
      starting: (state && state.starting) || null,
      backgroundUploads: Number(state && state.backgroundUploads) || 0,
      ...(state &&
      state.backgroundUploadsBySessionId &&
      typeof state.backgroundUploadsBySessionId === 'object'
        ? { backgroundUploadsBySessionId: state.backgroundUploadsBySessionId }
        : {}),
      pendingUploads: pending.count,
      pendingError: pending.lastError,
      pendingAudioSegments: pending,
      last: (state && state.lastCompleted) || last
    };
  } catch {
    return {
      ok: true,
      active: null,
      backgroundUploads: 0,
      last,
      pendingUploads: pendingAudioSegments.count,
      pendingError: pendingAudioSegments.lastError,
      pendingAudioSegments
    };
  }
}

async function handleStartRegion(message) {
  const tabId = Number(message.tabId);
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { ok: false, error: '找不到当前标签页' };
  }
  if (!/^https?:/i.test(tab.url || '')) {
    return { ok: false, error: '当前页面不支持框选截图（仅 http/https 网页）' };
  }
  try {
    await ensureContentScript(tab.id);
  } catch (error) {
    return { ok: false, error: errText(error) };
  }
  const label =
    typeof message.label === 'string' && message.label ? message.label : `region-${Date.now()}`;
  chrome.tabs
    .sendMessage(tab.id, { type: 'SD_CONTENT_SELECT_REGION', label })
    .catch(() => undefined);
  return { ok: true, tabId: tab.id, label };
}

async function handleShowTools(message) {
  const tabId = Number(message.tabId);
  let tab = null;
  try {
    tab = await chrome.tabs.get(tabId);
  } catch {
    return { ok: false, error: '找不到当前标签页' };
  }
  if (!/^https?:/i.test(tab.url || '')) {
    return { ok: false, error: '当前页面不支持页面工具（仅 http/https 网页）' };
  }
  try {
    await ensureContentScript(tab.id);
  } catch (error) {
    return { ok: false, error: errText(error) };
  }
  try {
    const res = await sendTabMessage(tab.id, { type: 'SD_CONTENT_SHOW_TOOLS' }, 5000);
    return res && res.ok
      ? { ok: true, tabId: tab.id }
      : { ok: false, error: (res && res.error) || '页面工具未能打开' };
  } catch (error) {
    return { ok: false, error: errText(error) };
  }
}

async function handleRegionCaptureRequest(sender) {
  const tab = sender && sender.tab;
  if (!tab || typeof tab.id !== 'number') return { ok: false, error: '没有来源标签页' };
  let current = tab;
  try {
    current = await chrome.tabs.get(tab.id);
    if (!current.active) {
      await chrome.tabs.update(tab.id, { active: true });
      await sleep(220);
      current = await chrome.tabs.get(tab.id);
    }
  } catch {
    // P1-6: never fall back to the stale tab object. If the requesting tab
    // cannot be re-read we do not know which page is visible — refuse.
    return { ok: false, error: '无法确认来源标签页已切回前台，请重新框选' };
  }
  const expected = {
    tabId: tab.id,
    windowId: current && current.windowId,
    lessonUrl: (current && current.url) || ''
  };
  if (!captureTargetMatches(expected, current)) {
    try {
      current = await chrome.tabs.get(tab.id);
    } catch {
      return { ok: false, error: '来源标签页已切换，请重新框选' };
    }
    expected.windowId = current && current.windowId;
    expected.lessonUrl = (current && current.url) || '';
    if (!captureTargetMatches(expected, current)) {
      return { ok: false, error: '来源标签页已切换，请重新框选' };
    }
  }
  const startedAt = performance.now();
  let capturedAt = null;
  let captureAttempted = false;
  try {
    const dataUrl = await captureVisibleTabRateLimited(
      current.windowId,
      { format: 'png' },
      async () => {
        // P1-6: verify the fixed window/tab/lesson both before every attempt
        // (including the rate-limit retry) and refresh `capturedAt` each time.
        let latest = null;
        try {
          latest = await chrome.tabs.get(tab.id);
        } catch {
          return false;
        }
        if (!captureTargetMatches(expected, latest)) return false;
        captureAttempted = true;
        capturedAt = nowIso();
        return true;
      }
    );
    if (!dataUrl) {
      return {
        ok: false,
        error: '截图前标签页或页面已切换，已丢弃这一张（未交给页面），请重新框选',
        ms: Math.round(performance.now() - startedAt)
      };
    }
    if (captureAttempted) {
      const post = await chrome.tabs.get(tab.id).catch(() => null);
      if (!post || !captureTargetMatches(expected, post)) {
        return {
          ok: false,
          error: '截图期间标签页或页面已切换，已丢弃这一张（未交给页面），请重新框选',
          ms: Math.round(performance.now() - startedAt)
        };
      }
    }
    return {
      ok: true,
      dataUrl,
      ms: Math.round(performance.now() - startedAt),
      windowId: current.windowId,
      capturedAt: capturedAt || nowIso()
    };
  } catch (error) {
    return { ok: false, error: errText(error), ms: Math.round(performance.now() - startedAt) };
  }
}

async function handleRegionCaptureDone(message, sender) {
  const payload = message.payload && typeof message.payload === 'object' ? message.payload : {};
  const settings = await loadSettings();
  if (!settings.token) {
    return {
      ok: false,
      error: '尚未配置本地令牌：请在扩展 Popup「连接配置」中粘贴 StudyDesk 本地令牌并保存'
    };
  }
  const label =
    typeof payload.label === 'string' && payload.label ? payload.label : `region-${Date.now()}`;
  const tabId =
    sender && sender.tab && typeof sender.tab.id === 'number'
      ? sender.tab.id
      : await getActiveTabId();
  // D11: keep the client's capture instant when valid; fall back to arrival
  // time only for legacy pages that never sent one.
  const capturedAt =
    typeof payload.capturedAt === 'string' && !Number.isNaN(Date.parse(payload.capturedAt))
      ? payload.capturedAt
      : nowIso();
  const pageInfo = payload.pageInfo && typeof payload.pageInfo === 'object' ? payload.pageInfo : {};
  // P1-6: the sender tab must still be on the same canonical lesson as the
  // cropped snapshot; a hash/p query switch invalidates the payload.
  const senderTabUrl =
    sender && sender.tab && typeof sender.tab.url === 'string' ? sender.tab.url : '';
  if (
    senderTabUrl &&
    payload.url &&
    normalizeLessonUrl(senderTabUrl) &&
    normalizeLessonUrl(payload.url) &&
    normalizeLessonUrl(senderTabUrl) !== normalizeLessonUrl(payload.url)
  ) {
    return {
      ok: false,
      error: '框选后来源标签页已换课，已丢弃本次框选（未写入错页画面）'
    };
  }
  // P1-6: if the content script reports that the visible page changed between
  // pointer-up and capture, the crop is from another page — refuse it.
  if (payload.captureTargetChanged === true) {
    return {
      ok: false,
      error: '框选期间视口或页面已变化，已要求重新框选（未写入错页画面）'
    };
  }
  if (
    payload.selectionViewport &&
    payload.currentViewport &&
    !viewportFrozenMatches(payload.selectionViewport, payload.currentViewport)
  ) {
    return {
      ok: false,
      error: '框选后视口尺寸/缩放发生变化，已要求重新框选（避免裁切错位）'
    };
  }
  const lessonMeta = extractLessonMeta({
    url: payload.url || pageInfo.url || '',
    title: payload.rawTitle || pageInfo.rawTitle || pageInfo.title || payload.title || '',
    hints: payload.lessonHints || pageInfo.lessonHints || {}
  });
  const body = {
    ...payload,
    label,
    capturedAt,
    // P2-2: explicitly identify a user manual crop so the receiver only treats
    // a real user-framed extension card as a manual positive sample.
    action: 'manual-crop',
    kind: 'manual_crop',
    captureSession: null,
    note: typeof payload.note === 'string' ? payload.note.trim().slice(0, 200) : '',
    title: lessonMeta.title,
    course: lessonMeta.course,
    lessonTitle: lessonMeta.lessonTitle,
    url: normalizeLessonUrl(payload.url || '') || payload.url || '',
    source: 'extension',
    transport: 'http-json',
    track: 'manual',
    operationId:
      typeof payload.operationId === 'string' && payload.operationId
        ? payload.operationId
        : newOperationId()
  };
  const res = await apiRequest(settings, '/api/capture', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
    timeoutMs: CAPTURE_TIMEOUT_MS
  });
  if (!res.ok) {
    return {
      ok: false,
      error: describeApiError(res),
      pngBytes: payload.pngBytes || null,
      rect: payload.rect || null
    };
  }
  const entry = {
    label,
    ts: Date.now(),
    capturedAt,
    tabId: typeof tabId === 'number' ? tabId : null,
    url: payload.url || '',
    title: lessonMeta.title,
    course: lessonMeta.course,
    lessonTitle: lessonMeta.lessonTitle,
    t: payload.t ?? null,
    rect: payload.rect || null,
    note: typeof payload.note === 'string' ? payload.note : '',
    image:
      typeof payload.image === 'string' &&
      payload.image.startsWith('data:image/') &&
      payload.image.length <= 3000000
        ? payload.image
        : null,
    pageInfo: payload.pageInfo || null
  };
  try {
    await chrome.storage.local.set({ [LAST_REGION_KEY]: entry });
  } catch {
    /* ignore quota errors: recording falls back to visible-tab snapshot */
  }
  const summary = {
    ok: true,
    label,
    cardId: (res.json && res.json.cardId) || null,
    anchor: (res.json && res.json.anchor) || null,
    pngBytes: payload.pngBytes || null,
    imageBytes: (res.json && res.json.imageBytes) || null,
    rect: payload.rect || null,
    note: entry.note,
    at: nowIso()
  };
  try {
    await chrome.storage.local.set({ [LAST_CAPTURE_KEY]: summary });
  } catch {
    /* ignore */
  }
  try {
    const preview = await buildFramePreview(payload.image);
    if (preview.thumbUrl) {
      await chrome.storage.local.set({
        [LAST_REGION_PREVIEW_KEY]: {
          cardId: summary.cardId,
          t: typeof payload.t === 'number' && Number.isFinite(payload.t) ? payload.t : null,
          anchor: summary.anchor,
          thumbUrl: preview.thumbUrl,
          capturedAt,
          note: summary.note,
          title: entry.title
        }
      });
    }
  } catch {
    /* preview thumbnails are best-effort */
  }
  return summary;
}

async function handleSyncAnnotation(message) {
  const settings = await loadSettings();
  if (!settings.token) {
    return { ok: false, error: '尚未配置本地令牌：高亮已保留在页面，但未同步到学习台' };
  }
  const annotation =
    message.annotation && typeof message.annotation === 'object' ? message.annotation : {};
  // D11: always attach a standard ISO createdAt so the server can assign the
  // 05:00 study-day consistently even when the page omitted it.
  const createdAt =
    typeof annotation.createdAt === 'string' && !Number.isNaN(Date.parse(annotation.createdAt))
      ? new Date(annotation.createdAt).toISOString()
      : nowIso();
  const lessonMeta = extractLessonMeta({
    url: annotation.url || '',
    title: annotation.rawTitle || annotation.title || annotation.course || '',
    hints: annotation.lessonHints || {}
  });
  const res = await apiRequest(settings, '/api/browser/annotation', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      ...annotation,
      course: lessonMeta.title,
      courseName: lessonMeta.course,
      lessonTitle: lessonMeta.lessonTitle,
      createdAt,
      source: 'chrome-extension'
    }),
    timeoutMs: 15000
  });
  if (!res.ok) return { ok: false, error: describeApiError(res) };
  return { ok: true, annotation: (res.json && res.json.annotation) || null };
}

async function handleMainWorldPerf(sender) {
  const tabId = sender && sender.tab ? sender.tab.id : null;
  if (!tabId) return { ok: false, error: '缺少标签页' };
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: () => {
        const video = document.querySelector('video');
        return {
          ok: true,
          resources: performance.getEntriesByType('resource').map((entry) => entry.name),
          videoTextTracks: video ? video.textTracks.length : null,
          hasWindowPlayer: !!(window.player || window.__playinfo__)
        };
      }
    });
    return (
      (results && results[0] && results[0].result) || { ok: false, error: '主世界脚本无返回值' }
    );
  } catch (error) {
    return { ok: false, error: errText(error) };
  }
}

async function handleMainWorldFetch(message, sender) {
  const tabId = sender && sender.tab ? sender.tab.id : null;
  const url = typeof message.url === 'string' ? message.url : '';
  if (!tabId || !url) return { ok: false, error: '缺少标签页或字幕地址' };
  try {
    const results = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      args: [url],
      func: async (targetUrl) => {
        try {
          const res = await fetch(targetUrl, { credentials: 'include', cache: 'no-store' });
          const buffer = await res.arrayBuffer();
          const bytes = new Uint8Array(buffer);
          const Decoder = globalThis.TextDecoder;
          let text = '';
          try {
            if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
              text = new Decoder('utf-16le').decode(bytes);
            } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
              text = new Decoder('utf-16be').decode(bytes);
            } else {
              text = new Decoder('utf-8').decode(bytes);
              if ((text.match(/\uFFFD/g) || []).length > Math.max(2, text.length * 0.02)) {
                try {
                  text = new Decoder('gb18030').decode(bytes);
                } catch {
                  /* keep utf-8 text */
                }
              }
            }
          } catch {
            /* keep empty text */
          }
          return {
            ok: res.ok,
            status: res.status,
            contentType: res.headers.get('content-type') || '',
            bytes: bytes.length,
            text: text.slice(0, 300000)
          };
        } catch (error) {
          return {
            ok: false,
            errorName: (error && error.name) || '',
            errorMessage: (error && error.message) || String(error)
          };
        }
      }
    });
    return (
      (results && results[0] && results[0].result) || { ok: false, error: '主世界脚本无返回值' }
    );
  } catch (error) {
    return { ok: false, error: errText(error) };
  }
}

async function handlePendingAudioUpdate(message) {
  const uploaded = Array.isArray(message && message.uploaded) ? message.uploaded : [];
  const pending = await syncPendingAudioFromOffscreenState({
    pendingUploads: message && message.pendingUploads,
    pendingError: message && message.pendingError,
    remainingBySessionId: message && message.remainingBySessionId,
    backgroundUploadsBySessionId: message && message.backgroundUploadsBySessionId,
    durableAudioCount: message && message.durableAudioCount,
    memoryOnlyPendingCount: message && message.memoryOnlyPendingCount,
    storageError: message && message.storageError,
    pendingSettlementCount: message && message.pendingSettlementCount,
    unackedSettlementsBySessionId: message && message.unackedSettlementsBySessionId,
    unackedOperationIds: message && message.unackedOperationIds,
    lastCompleted: message && message.lastCompleted
  });
  const completed = message && message.lastCompleted;
  if (completed) {
    const result = await settleDetachedAudioUpload(completed);
    if (!result) queueUnmatchedAudioSettlement(completed.sessionId, completed);
  }
  const settlement = await absorbSettledAudioWithAck(pending, uploaded);
  await flushUnmatchedAudioSettlements();
  await refreshBadge();
  void requestAutoArchive('audio-update', { includeStopped: true });
  return {
    ok: true,
    pendingUploads: pending.count,
    pendingError: pending.lastError,
    pendingAudioSegments: pending,
    ackedOperationIds: settlement.ackedOperationIds
  };
}

function audioResultStillPending(result) {
  if (!result || typeof result !== 'object') return false;
  if (Number(result.pendingForSession) > 0) return true;
  if (result.allSegmentsOk === false || result.ok === false) return true;
  return (
    Array.isArray(result.segments) &&
    result.segments.some((segment) => segment && segment.ok === false)
  );
}

function queueUnmatchedAudioSettlement(sessionId, result) {
  const key = autoSessionIdFromKey(sessionId);
  if (key === null || !result || typeof result !== 'object') return;
  const queue = unmatchedAudioSettlements.get(key);
  if (queue) queue.push(result);
  else unmatchedAudioSettlements.set(key, [result]);
}

async function settleDetachedAudioUpload(result) {
  if (!result || typeof result !== 'object') return null;
  // P0-6/P1-3: read the latest state INSIDE the serial queue and merge this
  // settlement by sessionId; never overwrite a concurrent frame settlement.
  const outcome = await enqueueAutoStateMutation((latest) => {
    if (!latest) return null;
    const stillPending = audioResultStillPending(result);
    const next = settleAudioUploadIntoAutoState(latest, result.sessionId, result, stillPending);
    return next ? { state: next } : null;
  });
  return outcome.changed ? outcome.state : null;
}

async function flushUnmatchedAudioSettlements() {
  if (unmatchedAudioSettlements.size === 0) return;
  await enqueueAutoStateMutation((latest) => {
    if (!latest) return null;
    let state = latest;
    let changed = false;
    for (const [sessionId, queue] of [...unmatchedAudioSettlements.entries()]) {
      while (queue.length > 0) {
        const result = queue[0];
        const next = settleAudioUploadIntoAutoState(
          state,
          sessionId,
          result,
          audioResultStillPending(result)
        );
        if (!next) break;
        state = next;
        changed = true;
        queue.shift();
      }
      if (queue.length === 0) unmatchedAudioSettlements.delete(sessionId);
    }
    return changed ? { state } : null;
  });
}

async function handleSettledAudioUpload(message) {
  const result = message && message.result ? message.result : message;
  const uploaded = Array.isArray(message && message.uploaded) ? message.uploaded : [];
  const pending = await syncPendingAudioFromOffscreenState({
    pendingUploads: message && message.pendingUploads,
    pendingError: message && message.pendingError,
    remainingBySessionId: message && message.remainingBySessionId,
    backgroundUploadsBySessionId: message && message.backgroundUploadsBySessionId,
    durableAudioCount: message && message.durableAudioCount,
    memoryOnlyPendingCount: message && message.memoryOnlyPendingCount,
    storageError: message && message.storageError,
    pendingSettlementCount: message && message.pendingSettlementCount,
    unackedSettlementsBySessionId: message && message.unackedSettlementsBySessionId,
    unackedOperationIds: message && message.unackedOperationIds,
    lastCompleted: result
  });
  const settled = await settleDetachedAudioUpload(result);
  if (!settled) queueUnmatchedAudioSettlement(result && result.sessionId, result);
  const absorbed =
    uploaded.length > 0 ? await absorbSettledAudioWithAck(pending, uploaded) : { ackedOperationIds: [] };
  await flushUnmatchedAudioSettlements();
  await refreshBadge();
  void requestAutoArchive('audio-settled', { includeStopped: true, force: true });
  return {
    ok: true,
    pendingUploads: pending.count,
    pendingError: pending.lastError,
    pendingAudioSegments: pending,
    ackedOperationIds: absorbed.ackedOperationIds
  };
}

function stateHasAudioPending(state) {
  if (!state || typeof state !== 'object') return false;
  if (state.audioPending === true) return true;
  if (
    Array.isArray(state.completedSessions) &&
    state.completedSessions.some((session) => session && session.audioPending === true)
  ) {
    return true;
  }
  return (
    Array.isArray(state.sealedSessions) &&
    state.sealedSessions.some((session) => session && session.audioPending === true)
  );
}

function audioPendingSessionIdsInState(state) {
  const ids = new Set();
  const add = (entry) => {
    if (!entry || typeof entry !== 'object' || entry.audioPending !== true) return;
    const id = autoSessionIdFromKey(entry.sessionId);
    if (id !== null) ids.add(id);
  };
  add(state);
  for (const session of Array.isArray(state && state.completedSessions)
    ? state.completedSessions
    : []) {
    add(session);
  }
  for (const session of Array.isArray(state && state.sealedSessions) ? state.sealedSessions : []) {
    add(session);
  }
  return ids;
}

function isFullCaptureSessionKey(key) {
  return typeof key === 'string' && /^auto-\d+[-:][A-Za-z0-9._-]+$/i.test(key.trim());
}

function entryMatchesSessionKeyExact(entry, rawKey) {
  if (!entry || typeof entry !== 'object' || !isFullCaptureSessionKey(rawKey)) return false;
  return typeof entry.captureSessionId === 'string' && entry.captureSessionId.trim() === rawKey;
}

function entryMatchesSessionKeyFallback(entry, rawKey, targetId) {
  if (!entry || typeof entry !== 'object' || targetId === null) return false;
  if (Number(entry.sessionId) !== targetId) return false;
  if (isFullCaptureSessionKey(rawKey)) {
    const entryFull =
      typeof entry.captureSessionId === 'string' ? entry.captureSessionId.trim() : '';
    if (isFullCaptureSessionKey(entryFull) && entryFull !== rawKey) return false;
  }
  return true;
}

function clearAudioPendingForSession(state, sessionId, audioError = null) {
  const rawKey = typeof sessionId === 'string' ? sessionId.trim() : '';
  const targetId = autoSessionIdFromKey(sessionId);
  if (!state || (targetId === null && !isFullCaptureSessionKey(rawKey))) {
    return { state, changed: false };
  }
  const completed = Array.isArray(state.completedSessions) ? state.completedSessions : [];
  const sealed = Array.isArray(state.sealedSessions) ? state.sealedSessions : [];
  const hasExact =
    entryMatchesSessionKeyExact(state, rawKey) ||
    completed.some((entry) => entryMatchesSessionKeyExact(entry, rawKey)) ||
    sealed.some((entry) => entryMatchesSessionKeyExact(entry, rawKey));
  let changed = false;
  let next = state;
  const patchEntry = (entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const matched = hasExact
      ? entryMatchesSessionKeyExact(entry, rawKey)
      : entryMatchesSessionKeyFallback(entry, rawKey, targetId);
    if (!matched) return entry;
    const needsClear = entry.audioPending === true;
    const needsError = !!audioError && entry.audioError !== audioError;
    if (!needsClear && !needsError) return entry;
    changed = true;
    return {
      ...entry,
      ...(needsClear ? { audioPending: false } : {}),
      ...(audioError ? { audioError } : {})
    };
  };
  next = patchEntry(next);
  if (Array.isArray(next.completedSessions)) {
    const nextCompleted = next.completedSessions.map(patchEntry);
    if (nextCompleted.some((entry, index) => entry !== next.completedSessions[index])) {
      next = { ...next, completedSessions: nextCompleted };
    }
  }
  if (Array.isArray(next.sealedSessions)) {
    const nextSealed = next.sealedSessions.map(patchEntry);
    if (nextSealed.some((entry, index) => entry !== next.sealedSessions[index])) {
      next = { ...next, sealedSessions: nextSealed };
    }
  }
  return { state: next, changed };
}

async function markPendingAudioLostInAutoState(message) {
  const audioError =
    message ||
    '后台录音文档已关闭，待重传的录音分片缓存已丢失：无法继续补传，请在 StudyDesk 本地库核对已落盘部分';
  const outcome = await enqueueAutoStateMutation((latest) => {
    if (!latest) return null;
    const ids = audioPendingSessionIdsInState(latest);
    if (ids.size === 0) return null;
    let state = latest;
    for (const id of ids) {
      const cleared = clearAudioPendingForSession(state, id, audioError);
      state = cleared.state;
    }
    return state !== latest ? { state } : null;
  });
  return outcome.state;
}

async function absorbSettledAudioWithAck(pending, uploads) {
  const snapshot = normalizePendingAudioSnapshot(pending);
  const ackedOperationIds = [];
  const ackedSet = new Set();
  const unmatchedItems = [];
  const outcome = await enqueueAutoStateMutation((latest) => {
    if (!latest) return null;
    let state = latest;
    let changed = false;
    const touchedSessions = new Set();
    const touchedSessionKeys = new Map();
    const unmatchedSessions = new Set();
    const ackedCountBySid = new Map();
    const unackedOpIdList = Array.isArray(snapshot.unackedOperationIds)
      ? snapshot.unackedOperationIds
      : null;
    const unackedOpIdSet = unackedOpIdList ? new Set(unackedOpIdList) : null;
    for (const item of Array.isArray(uploads) ? uploads : []) {
      if (!item || typeof item !== 'object') continue;
      const rawSessionKey =
        item.sessionId !== null && item.sessionId !== undefined && String(item.sessionId).trim()
          ? String(item.sessionId).trim()
          : item.localSessionId !== null && item.localSessionId !== undefined
            ? String(item.localSessionId).trim()
            : '';
      const numericSid = autoSessionIdFromKey(rawSessionKey || item.localSessionId);
      if (numericSid !== null) {
        touchedSessions.add(numericSid);
        if (isFullCaptureSessionKey(rawSessionKey)) {
          touchedSessionKeys.set(numericSid, rawSessionKey);
        }
      }
      if (item.ok === false) continue;
      const cardId = typeof item.cardId === 'string' ? item.cardId.trim() : '';
      const operationId = typeof item.operationId === 'string' ? item.operationId.trim() : '';
      if (!cardId) continue;
      const merged = mergeAudioCardIdsIntoAutoState(
        state,
        rawSessionKey || item.localSessionId || null,
        [cardId],
        operationId ? [operationId] : []
      );
      if (merged) {
        state = merged;
        changed = true;
        if (operationId && !ackedSet.has(operationId)) {
          ackedSet.add(operationId);
          ackedOperationIds.push(operationId);
          if (
            numericSid !== null &&
            (!unackedOpIdSet || unackedOpIdSet.has(operationId))
          ) {
            ackedCountBySid.set(numericSid, (ackedCountBySid.get(numericSid) || 0) + 1);
          }
        }
      } else {
        unmatchedItems.push({ sessionId: rawSessionKey || item.localSessionId, item });
        if (numericSid !== null) unmatchedSessions.add(numericSid);
      }
    }
    // P1-2: clear audioPending lesson-by-lesson ONLY after per-session remaining,
    // background uploads and uploaded receipt merges are all confirmed settled.
    const breakdown = pendingAudioHasSessionBreakdown(snapshot);
    const evaluateAll = breakdown || snapshot.count === 0;
    const sessionIds = new Set(touchedSessions);
    if (evaluateAll) {
      for (const sid of audioPendingSessionIdsInState(state)) sessionIds.add(sid);
    }
    for (const sid of sessionIds) {
      if (unmatchedSessions.has(sid)) continue;
      const sessionKey = touchedSessionKeys.get(sid) || captureSessionKeyForNumeric(state, sid) || `auto-${sid}`;
      const remaining = pendingAudioRemainingForSession(snapshot, sessionKey);
      if (remaining > 0) continue;
      const background = pendingAudioBackgroundForSession(snapshot, sessionKey);
      if (background > 0) continue;
      const unacked = pendingAudioUnackedForSession(snapshot, sessionKey);
      const ackedHere = ackedCountBySid.get(sid) || 0;
      if (unacked > ackedHere) continue;
      if (!evaluateAll) continue;
      const cleared = clearAudioPendingForSession(state, sessionKey, null);
      state = cleared.state;
      changed = changed || cleared.changed;
    }
    return changed ? { state } : null;
  });
  for (const entry of unmatchedItems) {
    queueUnmatchedAudioSettlement(entry.sessionId, {
      sessionId: entry.item.sessionId,
      localSessionId: entry.item.localSessionId,
      cardId: entry.item.cardId,
      anchor: entry.item.anchor || null,
      segments: [entry.item],
      allSegmentsOk: true,
      ok: true
    });
  }
  return {
    state: outcome.state,
    ackedOperationIds,
    unmatchedCount: unmatchedItems.length
  };
}

async function absorbSettledAudioIntoAutoState(pending, uploads) {
  const result = await absorbSettledAudioWithAck(pending, uploads);
  return result.state;
}

async function handleGetStatus() {
  let recording = null;
  try {
    recording = await handleRecordState();
  } catch {
    recording = null;
  }
  const pending =
    recording && recording.pendingAudioSegments
      ? normalizePendingAudioSnapshot(recording.pendingAudioSegments)
      : await refreshPendingAudioSegments();
  return {
    ok: true,
    pendingAudioSegments: pending,
    pendingUploads: pending.count,
    pendingError: pending.lastError,
    recording
  };
}

function isOffscreenUploadConfigSender(sender) {
  const rawUrl = sender && typeof sender === 'object' ? sender.url || sender.documentUrl || '' : '';
  if (typeof rawUrl !== 'string' || !rawUrl) return false;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'chrome-extension:') return false;
    const extensionId =
      typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id
        ? String(chrome.runtime.id)
        : '';
    if (extensionId && parsed.hostname !== extensionId) return false;
    return parsed.pathname === '/offscreen.html';
  } catch {
    return false;
  }
}

async function handleGetUploadConfig(sender) {
  if (!isOffscreenUploadConfigSender(sender)) {
    return { ok: false, code: 'forbidden', error: '上传配置仅允许 offscreen 文档查询' };
  }
  const settings = await loadSettings();
  const receiverUrl = typeof settings.receiverUrl === 'string' ? settings.receiverUrl.trim() : '';
  const token = typeof settings.token === 'string' ? settings.token.trim() : '';
  if (!receiverUrl || !token) {
    return { ok: false, code: 'unpaired', error: '尚未完成接收端与本地令牌配对' };
  }
  return { ok: true, config: { receiverUrl, token } };
}

async function handleRetryPendingAudio() {
  const beforeRetry = normalizePendingAudioSnapshot(pendingAudioSegments);
  if (pendingAudioSegments.count === 0) await refreshPendingAudioSegments();
  let contexts = await getOffscreenContexts();
  if (!contexts.length) {
    try {
      await recoverPendingAudioFromDurable();
    } catch {
      /* best-effort */
    }
    contexts = await getOffscreenContexts();
  }
  if (!contexts.length) {
    const durable = await currentDurableAudioCount();
    if (durable > 0) {
      const pending = normalizePendingAudioSnapshot(pendingAudioSegments);
      return {
        ok: false,
        error: '后台录音文档暂未就绪；录音分片已保存在扩展本地存储，请稍后再点「立即重传」',
        retried: 0,
        succeeded: 0,
        pendingUploads: Math.max(pending.count, durable),
        pendingError: pending.lastError,
        pendingAudioSegments: pending
      };
    }
    const hadPending =
      beforeRetry.count > 0 ||
      !!beforeRetry.lastError ||
      Object.keys(beforeRetry.remainingBySessionId || {}).length > 0;
    if (hadPending) {
      await markPendingAudioLostInAutoState(
        '后台录音文档已关闭，待重传的录音分片缓存已丢失：无法继续补传，请在 StudyDesk 本地库核对已落盘部分'
      );
    } else {
      const state = await readAutoState();
      if (stateHasAudioPending(state)) {
        await markPendingAudioLostInAutoState(
          '后台录音文档已关闭，待补传的录音分片缓存已丢失：无法继续补传，请在 StudyDesk 本地库核对已落盘部分'
        );
      }
    }
    const pending = await savePendingAudioSegments({
      count: 0,
      lastError: null,
      updatedAt: nowIso()
    });
    await absorbSettledAudioIntoAutoState(pending, []);
    void requestAutoArchive('audio-retried', { includeStopped: true, force: true });
    return {
      ok: true,
      retried: 0,
      succeeded: 0,
      pendingUploads: 0,
      pendingError: null,
      pendingAudioSegments: pending
    };
  }
  let res = null;
  try {
    res = await sendToOffscreen({ type: 'SD_OFFSCREEN_RETRY_PENDING' }, 120000);
  } catch (error) {
    const pending = await savePendingAudioSegments(
      pendingAudioStateFromRetry({ ok: false, error: errText(error) }, pendingAudioSegments)
    );
    return {
      ok: false,
      error: errText(error),
      retried: 0,
      succeeded: 0,
      pendingUploads: pending.count,
      pendingError: pending.lastError,
      pendingAudioSegments: pending
    };
  }
  const pending = await savePendingAudioSegments(
    pendingAudioStateFromRetry(res, pendingAudioSegments)
  );
  const uploaded = res && Array.isArray(res.uploaded) ? res.uploaded : [];
  const settlement = await absorbSettledAudioWithAck(pending, uploaded);
  await flushUnmatchedAudioSettlements();
  await refreshBadge();
  void requestAutoArchive('audio-retried', { includeStopped: true, force: true });
  const failed = !res || res.ok === false;
  return {
    ok: !failed,
    error: failed ? (res && res.error) || '重传待上传分片失败' : null,
    retried: res && Number(res.retried) ? Number(res.retried) : 0,
    succeeded: res && Number(res.succeeded) ? Number(res.succeeded) : 0,
    pendingUploads: pending.count,
    remainingBySessionId: pending.remainingBySessionId || null,
    durableAudioCount: pending.durableAudioCount ?? null,
    memoryOnlyPendingCount: pending.memoryOnlyPendingCount ?? 0,
    storageError: pending.storageError || null,
    ackedOperationIds: settlement.ackedOperationIds,
    pendingError: pending.lastError,
    pendingAudioSegments: pending
  };
}

function isRestrictedCommandUrl(url) {
  return typeof url === 'string' && url.length > 0 && !/^https?:/i.test(url);
}

async function restoreActionBadge() {
  try {
    if (typeof chrome.action.setTitle === 'function') {
      await chrome.action.setTitle({ title: '学习台 · StudyDesk 捕获助手' });
    }
    await refreshBadge();
  } catch {
    /* badge is best-effort */
  }
}

async function flashCommandBadge(text, color, title) {
  try {
    await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setBadgeText({ text });
    if (title && typeof chrome.action.setTitle === 'function') {
      await chrome.action.setTitle({ title });
    }
  } catch {
    /* badge is best-effort */
  }
  if (commandBadgeTimer) clearTimeout(commandBadgeTimer);
  commandBadgeTimer = setTimeout(() => {
    commandBadgeTimer = null;
    void restoreActionBadge();
  }, 4000);
}

async function resolveCommandTab(tab) {
  if (tab && typeof tab.id === 'number') return tab;
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    return tabs && tabs[0] ? tabs[0] : null;
  } catch {
    return null;
  }
}

async function runCommandCaptureRegion(tab) {
  const res = await handleStartRegion({ tabId: tab.id, label: `region-${Date.now()}` });
  if (!res || !res.ok) {
    await flashCommandBadge('!', '#a83b0e', (res && res.error) || '无法开启框选截图');
    return res || { ok: false, error: '无法开启框选截图' };
  }
  await flashCommandBadge('✓', '#1f6f5c', '框选当前视频画面到 StudyDesk（Alt+Shift+S）');
  return res;
}

async function runCommandToggleAudioRecord(tab) {
  const state = await handleRecordState();
  if (state && (state.active || state.starting)) {
    const res = await handleRecordStop();
    if (res && res.ok) {
      await flashCommandBadge('✓', '#1f6f5c', '录音已停止并上传到 StudyDesk（Alt+Shift+R）');
    } else if (res && res.pending) {
      await flashCommandBadge('…', '#a8811a', res.error || '后台仍在上传，请稍后重试');
    } else {
      await flashCommandBadge('!', '#a83b0e', (res && res.error) || '停止录音失败');
    }
    return res;
  }
  if (isRestrictedCommandUrl(tab.url)) {
    const error = '当前页面不支持录音（仅 http/https 网页）';
    await flashCommandBadge('!', '#a83b0e', error);
    return { ok: false, error };
  }
  const res = await handleRecordStart({
    tabId: tab.id,
    label: `audio-${Date.now()}`
  });
  if (res && res.ok) {
    await flashCommandBadge('REC', '#a83b0e', '正在录制当前标签页声音（Alt+Shift+R 停止）');
  } else {
    await flashCommandBadge('!', '#a83b0e', (res && res.error) || '录音启动失败');
  }
  return res;
}

async function runCommandToggleAutoDistill(tab) {
  const state = await readAutoState();
  if (state && state.active) {
    const res = await handleAutoStop();
    if (res && res.ok) {
      const frames = res.state ? Number(res.state.capturedFrames) || 0 : 0;
      const archived = !!(res.promote && res.promote.ok);
      await flashCommandBadge(
        '✓',
        '#1f6f5c',
        archived
          ? `一键蒸馏已停止并归档到待蒸馏 · 本次 ${frames} 帧`
          : `一键蒸馏已停止 · 本次截 ${frames} 帧（Alt+Shift+D）`
      );
    } else {
      await flashCommandBadge('!', '#a83b0e', (res && res.error) || '停止一键蒸馏失败');
    }
    return res;
  }
  const settings = await loadSettings();
  const intervalSeconds = clampInterval(
    settings.autoIntervalSeconds || (state && state.intervalSeconds) || AUTO_DEFAULT_INTERVAL
  );
  const withAudio = settings.syncAudioWithDistill !== false;
  // P1-8: do not prefetch the one-shot tabCapture streamId. handleRecordStart
  // fetches it right before handing off to offscreen.
  const res = await handleAutoStart({ tabId: tab.id, intervalSeconds, withAudio });
  if (res && res.ok) {
    const audioNote = res.state && res.state.audioError ? ' · 仅画面（录音未启动）' : '';
    await flashCommandBadge(
      'AUTO',
      '#1f6f5c',
      `一键蒸馏已开启：每 ${intervalSeconds} 秒检测画面${audioNote}（Alt+Shift+D 停止）`
    );
  } else {
    await flashCommandBadge('!', '#a83b0e', (res && res.error) || '无法开启一键蒸馏');
  }
  return res;
}

async function handleCommand(command, tab) {
  const activeTab = await resolveCommandTab(tab);
  if (!activeTab || typeof activeTab.id !== 'number') {
    await flashCommandBadge('!', '#a83b0e', '没有可用的活动标签页');
    return { ok: false, error: '没有可用的活动标签页' };
  }
  if (command === COMMAND_CAPTURE_REGION) return await runCommandCaptureRegion(activeTab);
  if (command === COMMAND_TOGGLE_AUDIO_RECORD) return await runCommandToggleAudioRecord(activeTab);
  if (command === COMMAND_TOGGLE_AUTO_DISTILL) return await runCommandToggleAutoDistill(activeTab);
  await flashCommandBadge('?', '#6b5f4c', `未知快捷键命令：${command}`);
  return { ok: false, error: `未知快捷键命令：${command}` };
}

async function handleMessage(message, sender) {
  switch (message.type) {
    case 'SD_BG_PING':
      return { ok: true, scope: 'background' };
    case 'SD_BG_GET_UPLOAD_CONFIG':
      return await handleGetUploadConfig(sender);
    case 'SD_GET_STATUS':
      return await handleGetStatus();
    case 'SD_OFFSCREEN_RETRY_PENDING':
      return await handleRetryPendingAudio();
    case 'SD_BG_PENDING_AUDIO_UPDATE':
      return await handlePendingAudioUpdate(message);
    case 'SD_BG_AUDIO_UPLOAD_SETTLED':
      return await handleSettledAudioUpload(message);
    case 'SD_BG_PAGE_INFO': {
      const tabId =
        message.tabId || (sender && sender.tab && sender.tab.id) || (await getActiveTabId());
      if (!tabId) return { ok: false, error: '没有活动标签页' };
      const info = await getPageInfo(tabId, { warmCaptions: message.warmCaptions === true });
      return { ok: true, tabId, info };
    }
    case 'SD_BG_START_REGION':
      return await handleStartRegion(message);
    case 'SD_BG_SHOW_TOOLS':
      return await handleShowTools(message);
    case 'SD_BG_REGION_CAPTURE_REQUEST':
      return await handleRegionCaptureRequest(sender);
    case 'SD_BG_REGION_CAPTURE_DONE':
      return await handleRegionCaptureDone(message, sender);
    case 'SD_BG_SYNC_ANNOTATION':
      return await handleSyncAnnotation(message);
    case 'SD_BG_MAIN_WORLD_PERF':
      return await handleMainWorldPerf(sender);
    case 'SD_BG_MAIN_WORLD_FETCH':
      return await handleMainWorldFetch(message, sender);
    case 'SD_BG_RECORD_START':
      return await handleRecordStart(message);
    case 'SD_BG_RECORD_STOP':
      return await handleRecordStop();
    case 'SD_BG_RECORD_STATE':
      return await handleRecordState();
    case 'SD_OFFSCREEN_SEGMENT':
      return await handleOffscreenSegment(message);
    case 'SD_BG_AUTO_START':
      return await handleAutoStart(message);
    case 'SD_BG_AUTO_STOP':
      return await handleAutoStop();
    case 'SD_BG_AUTO_STATE':
      return await handleAutoState();
    case 'SD_BG_AUTO_PROMOTE':
      return await handleAutoPromote({
        scope: message.scope === 'sealed' ? 'sealed' : 'all',
        trigger: 'manual',
        targetSessionId:
          message.targetSessionId !== undefined ? message.targetSessionId : message.sessionId,
        sessionId: message.sessionId
      });
    default:
      return { ok: false, error: `未知消息类型：${message.type}` };
  }
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (!message || typeof message.type !== 'string' || message.target === 'offscreen') return false;
  const accepted =
    message.type.startsWith('SD_BG_') ||
    message.type === 'SD_GET_STATUS' ||
    message.type === 'SD_OFFSCREEN_RETRY_PENDING' ||
    message.type === 'SD_OFFSCREEN_SEGMENT';
  if (!accepted) return false;
  handleMessage(message, sender)
    .then((res) => sendResponse(res))
    .catch((error) => sendResponse({ ok: false, error: errText(error) }));
  return true;
});

if (chrome.commands && chrome.commands.onCommand) {
  chrome.commands.onCommand.addListener((command, tab) => {
    void handleCommand(command, tab).catch((error) => {
      console.warn('[studydesk] 快捷键命令执行失败', command, errText(error));
    });
  });
}

/**
 * P0-6: react to navigation changes for the monitored tab immediately. This
 * path runs on its own rotation queue and is deliberately independent of
 * `autoTickInFlight`, so a hanging screenshot upload can never delay A→B
 * truncation.
 */
async function handleAutoTabUpdated(tabId, changeInfo, tab) {
  const state = await readAutoState();
  if (!state || !state.active || Number(state.tabId) !== Number(tabId)) return;
  const url =
    (tab && typeof tab.url === 'string' && tab.url) ||
    (changeInfo && typeof changeInfo.url === 'string' && changeInfo.url) ||
    '';
  if (!url) {
    // P1-6: without the `tabs` permission, cross-origin / chrome:// navigations
    // can emit status=complete with no URL. Probe the content script; if it is
    // unreachable we have lost tab visibility and must seal + stop capturing.
    if (changeInfo && changeInfo.status === 'complete') {
      const pageInfo = await getPageInfo(tabId);
      const probedUrl = pageInfo && typeof pageInfo.url === 'string' ? pageInfo.url : '';
      if (!pageInfo || !pageInfo.injectable || !probedUrl || !isLikelyLessonPageUrl(probedUrl)) {
        await enqueueLessonRotation(() =>
          markAutoStopped('已离开视频页（无法访问当前标签页），上一节已自动封口并归档')
        );
        return;
      }
      const probedLesson = normalizeLessonUrl(probedUrl);
      const currentLesson = state.lessonUrl || normalizeLessonUrl(state.url || '');
      if (probedLesson && currentLesson && probedLesson !== currentLesson) {
        await enqueueLessonRotation(() => switchAutoLessonSession(pageInfo));
      }
    }
    return;
  }
  if (!isLikelyLessonPageUrl(url)) {
    // P1-6: site home / search / space / chrome:// → stop capturing at once.
    await enqueueLessonRotation(() => markAutoStopped('已离开视频页，上一节已自动封口并归档'));
    return;
  }
  const lessonUrl = normalizeLessonUrl(url);
  if (!lessonUrl) return;
  const currentLessonUrl = state.lessonUrl || normalizeLessonUrl(state.url || '');
  if (!currentLessonUrl || currentLessonUrl === lessonUrl) return;
  await enqueueLessonRotation(() =>
    switchAutoLessonSession(minimalLessonPageInfo({ ...(tab || {}), url }))
  );
}

if (chrome.tabs && chrome.tabs.onUpdated) {
  chrome.tabs.onUpdated.addListener((tabId, changeInfo, tab) => {
    if (!changeInfo || (!changeInfo.url && changeInfo.status !== 'complete')) return;
    void handleAutoTabUpdated(tabId, changeInfo, tab).catch((error) => {
      void reportAutoCriticalError(error);
    });
  });
}

chrome.tabs.onRemoved.addListener((tabId) => {
  // P1-1: closing the tab must serialize with an in-flight lesson rotation so
  // B's trailing audio lands on B and a delayed ROTATE response can't clobber
  // the stopped state.
  void enqueueLessonRotation(async () => {
    const state = await readAutoState();
    if (state && state.active && Number(state.tabId) === Number(tabId)) {
      await markAutoStopped('标签页已关闭');
    }
  }).catch((error) => {
    void reportAutoCriticalError(error);
  });
});

async function reconcilePendingFrameUploadsOnBoot() {
  // P0-2: reconcile every in-flight frame through the durable operationId
  // journal before any persisted pending count is cleared.
  await ensureFrameJournalReconciled({ boot: true });
}

const BOOT_RECOVERY_MAX_RETRIES = 6;
const BOOT_RECOVERY_BASE_MS = 1500;
const BOOT_RECOVERY_MAX_MS = 30000;
let bootRecoveryTimer = null;
let bootRecoveryRetries = 0;

function scheduleBootRecovery() {
  if (bootRecoveryTimer || bootRecoveryRetries >= BOOT_RECOVERY_MAX_RETRIES) return;
  const exponent = Math.min(6, bootRecoveryRetries);
  const delay = Math.min(BOOT_RECOVERY_MAX_MS, BOOT_RECOVERY_BASE_MS * 2 ** exponent);
  bootRecoveryRetries += 1;
  bootRecoveryTimer = setTimeout(() => {
    bootRecoveryTimer = null;
    void bootRecover().catch(() => undefined);
  }, delay);
  if (bootRecoveryTimer && typeof bootRecoveryTimer.unref === 'function') {
    bootRecoveryTimer.unref();
  }
}

async function bootRecover() {
  let state = null;
  let stateOk = false;
  let reconcileOk = false;
  try {
    await loadSettings();
  } catch {
    /* best-effort */
  }
  try {
    await loadPendingAudioSegments();
  } catch {
    /* best-effort */
  }
  // P1 (round 3 #B): timer/keepalive recovery is independent from journal I/O.
  // A failing journal read must never leave an active session without a ticker.
  try {
    state = await readAutoState();
    stateOk = true;
    if (state) rememberAutoSessionsFromState(state);
    if (state && state.active === true && !autoTimer) {
      startAutoTimers(state.intervalSeconds || AUTO_DEFAULT_INTERVAL);
    }
  } catch {
    stateOk = false;
  }
  try {
    await reconcilePendingFrameUploadsOnBoot();
    reconcileOk = true;
  } catch {
    reconcileOk = false;
  }
  try {
    await refreshBadge();
  } catch {
    /* badge is best-effort */
  }
  if (stateOk && reconcileOk) {
    bootRecoveryRetries = 0;
    if (bootRecoveryTimer) {
      clearTimeout(bootRecoveryTimer);
      bootRecoveryTimer = null;
    }
    void requestAutoArchive('boot', { includeStopped: true });
  } else {
    scheduleBootRecovery();
  }
  return { stateOk, reconcileOk, state };
}

async function boot() {
  await bootRecover();
}

chrome.runtime.onInstalled.addListener(() => {
  void boot();
});

chrome.runtime.onStartup.addListener(() => {
  void boot();
});

void boot();
