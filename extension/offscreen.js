export const PLACEHOLDER_IMAGE =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAbCAYAAAA6aQxyAAAAjklEQVR4AdXBsQ3DMBAEwdWBfShiV2rhofgrYAEsj8XIjg0HFkAKvpltP48LY4W30TqOagbCnDAnzAlzwpwwV7ipZrDSaJ07hLnCYqN1PtUMZilMMlrnFzWDmYQ58aCawWzCnHhIzWCFwiQ1g29G66xUWKxmsJIwV7hptM4/EeaEOWFOmBPmhLltP48LYy97Hhgr7pOSvQAAAABJRU5ErkJggg==';

let active = null;
let starting = null;
let lastCompleted = null;
/** Unconfirmed segment uploads stay queued (with their blobs) for retry (M09). */
const pendingSegmentUploads = [];
/** P0-6: detached Lesson A upload chains that continue while Lesson B records. */
const backgroundUploadJobs = new Set();
const backgroundUploadSessionByJob = new Map();

/** Stable short fingerprint so queued items never need to persist a raw token. */
export function tokenFingerprint(token) {
  const text = typeof token === 'string' ? token : '';
  if (!text) return '';
  let hash = 2166136261;
  for (let index = 0; index < text.length; index += 1) {
    hash ^= text.charCodeAt(index);
    hash = Math.imul(hash, 16777619) >>> 0;
  }
  return `${text.length.toString(36)}:${hash.toString(36)}`;
}

/** Canonical loopback origin for a receiver URL ('' when not a valid local http URL). */
export function receiverOriginForUrl(raw) {
  try {
    const parsed = new URL(String(raw ?? ''));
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

function usableUploadConfig(config) {
  if (!config || typeof config !== 'object') return null;
  const receiverUrl = typeof config.receiverUrl === 'string' ? config.receiverUrl.trim() : '';
  const token = typeof config.token === 'string' ? config.token.trim() : '';
  if (!receiverUrl || !token || !receiverOriginForUrl(receiverUrl)) return null;
  return { receiverUrl, token };
}

/**
 * P0-03: the offscreen document may not have chrome.storage. Every upload,
 * retry and WS→HTTP fallback asks the service worker for the current pairing
 * through a restricted runtime message. A missing/failed/unpaired response is
 * authoritative: callers must send nothing and keep the blob queued.
 */
export async function resolveLatestUploadConfig() {
  if (
    typeof chrome === 'undefined' ||
    !chrome.runtime ||
    typeof chrome.runtime.sendMessage !== 'function'
  ) {
    return null;
  }
  try {
    const response = await withTimeout(
      chrome.runtime.sendMessage({ type: 'SD_BG_GET_UPLOAD_CONFIG' }),
      5000,
      null
    );
    if (!response || response.ok !== true) return null;
    return usableUploadConfig(response.config);
  } catch {
    return null;
  }
}

function trackBackgroundUpload(promise, sessionId = null) {
  const key = sessionId === null || sessionId === undefined ? '' : String(sessionId);
  const tracked = Promise.resolve(promise)
    .catch(() => undefined)
    .finally(() => {
      backgroundUploadJobs.delete(tracked);
      backgroundUploadSessionByJob.delete(tracked);
    });
  backgroundUploadJobs.add(tracked);
  backgroundUploadSessionByJob.set(tracked, key);
  return tracked;
}

function pendingSessionIdOfItem(item) {
  const meta = item && item.source && item.source.meta;
  const raw = meta && meta.sessionId;
  return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
}

/**
 * P1-2: aggregate unconfirmed segments per lesson session so the Service
 * Worker can clear `audioPending` lesson-by-lesson instead of waiting for the
 * global retry queue to empty.
 */
function pendingRemainingBySessionId() {
  const out = {};
  for (const item of pendingSegmentUploads) {
    if (!item || !item.entry || item.entry.ok) continue;
    const sessionId = pendingSessionIdOfItem(item);
    if (!sessionId) continue;
    out[sessionId] = (out[sessionId] || 0) + 1;
  }
  return out;
}

function backgroundUploadsBySessionId(excludeKey = null) {
  const out = {};
  for (const sessionId of backgroundUploadSessionByJob.values()) {
    if (!sessionId) continue;
    out[sessionId] = (out[sessionId] || 0) + 1;
  }
  if (excludeKey && out[excludeKey]) {
    out[excludeKey] -= 1;
    if (out[excludeKey] <= 0) delete out[excludeKey];
  }
  return out;
}

function pendingSegmentError() {
  for (let index = pendingSegmentUploads.length - 1; index >= 0; index -= 1) {
    const item = pendingSegmentUploads[index];
    const entry = item && item.entry;
    if (!entry) continue;
    const message =
      entry.error || (entry.upload && (entry.upload.error || entry.upload.message)) || null;
    if (typeof message === 'string' && message.trim()) return message.trim().slice(0, 500);
  }
  return null;
}

/**
 * M09 follow-up: report the unconfirmed segment count plus the most recent
 * error to the Service Worker so Popup can show the retry bar even when the
 * recording stop response has already returned.
 */
function reportPendingAudioState() {
  if (typeof chrome === 'undefined' || !chrome.runtime) return;
  if (typeof chrome.runtime.sendMessage !== 'function') return;
  try {
    const pending = chrome.runtime.sendMessage({
      type: 'SD_BG_PENDING_AUDIO_UPDATE',
      pendingUploads: pendingSegmentUploads.length,
      remainingBySessionId: pendingRemainingBySessionId(),
      pendingError: pendingSegmentError(),
      backgroundUploads: backgroundUploadJobs.size,
      backgroundUploadsBySessionId: backgroundUploadsBySessionId(),
      lastCompleted
    });
    if (pending && typeof pending.catch === 'function') pending.catch(() => undefined);
  } catch {
    /* status reporting is best-effort */
  }
}

/** M09: roll a recording segment long before the receiver's 64 MiB ceiling. */
export const MAX_SEGMENT_BYTES = 16 * 1024 * 1024;
const MAX_SEGMENT_UPLOAD_RETRIES = 2;

/** Per-segment idempotency key: retries of the same segment never create a second card. */
export function segmentOperationId(sessionOperationId, segmentIndex) {
  const base =
    typeof sessionOperationId === 'string' && sessionOperationId.trim()
      ? sessionOperationId.trim()
      : 'op';
  const index = Math.max(0, Math.floor(Number(segmentIndex) || 0));
  return `${base}:seg-${index}`;
}

/**
 * Pure byte accumulator mirroring the recorder rollover rule: a segment seals
 * as soon as its accumulated chunks reach `maxSegmentBytes`.
 */
export class RecordingSegmentPlanner {
  constructor(maxSegmentBytes = MAX_SEGMENT_BYTES) {
    const limit = Math.floor(Number(maxSegmentBytes));
    this.maxSegmentBytes = Number.isFinite(limit) && limit > 0 ? limit : MAX_SEGMENT_BYTES;
    this.currentBytes = 0;
    this.sealedBytes = [];
  }

  addChunk(chunkBytes) {
    const bytes = Math.max(0, Math.floor(Number(chunkBytes) || 0));
    if (bytes <= 0) return false;
    this.currentBytes += bytes;
    if (this.currentBytes >= this.maxSegmentBytes) {
      this.sealedBytes.push(this.currentBytes);
      this.currentBytes = 0;
      return true;
    }
    return false;
  }

  finish() {
    if (this.currentBytes > 0) {
      this.sealedBytes.push(this.currentBytes);
      this.currentBytes = 0;
    }
    return [...this.sealedBytes];
  }
}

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

function clearStarting(ownerId) {
  if (starting && (!ownerId || starting.ownerId === ownerId)) starting = null;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errText(error) {
  if (!error) return '未知错误';
  if (typeof error === 'string') return error;
  return error.message || String(error);
}

function errObj(error) {
  if (!error) return null;
  return { name: error.name || null, message: error.message || String(error) };
}

function chooseMimeType() {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus'];
  for (const mime of candidates) {
    try {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(mime)) return mime;
    } catch {
      /* keep probing */
    }
  }
  return '';
}

function blobToDataUrl(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ''));
    reader.onerror = () => reject(reader.error || new Error('FileReader 失败'));
    reader.readAsDataURL(blob);
  });
}

function snapshotTrack(track) {
  if (!track) return null;
  let settings = null;
  try {
    settings = track.getSettings ? { ...track.getSettings() } : null;
  } catch {
    settings = null;
  }
  return {
    kind: track.kind,
    readyState: track.readyState,
    muted: track.muted,
    enabled: track.enabled,
    settings
  };
}

async function releaseStream(stream, monitorSource, monitorContext) {
  try {
    if (monitorSource) monitorSource.disconnect();
  } catch {
    /* ignore */
  }
  try {
    if (monitorContext && monitorContext.state !== 'closed') await monitorContext.close();
  } catch {
    /* ignore */
  }
  try {
    if (stream) stream.getTracks().forEach((track) => track.stop());
  } catch {
    /* ignore */
  }
}

async function sendAudioBytes(socket, blob) {
  const buffer = await blob.arrayBuffer();
  const bytes = new Uint8Array(buffer);
  const chunkSize = 262144;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const end = Math.min(bytes.length, offset + chunkSize);
    socket.send(bytes.subarray(offset, end));
    if (socket.bufferedAmount > 8 * 1024 * 1024) await sleep(15);
  }
}

function uploadViaWs(config, meta, blob, mimeType) {
  return new Promise((resolve) => {
    const wsUrl = `${String(config.receiverUrl).replace(/^http/i, 'ws')}/api/ws?token=${encodeURIComponent(config.token)}`;
    const payloadMeta = { ...meta, image: meta.image || PLACEHOLDER_IMAGE };
    let settled = false;
    let ready = false;
    let socket = null;
    let timer = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      try {
        if (socket) socket.close();
      } catch {
        /* ignore */
      }
      resolve(result);
    };
    timer = setTimeout(() => {
      finish({ ok: false, transport: 'websocket', error: 'WebSocket 上传超时（60s）' });
    }, 60000);
    try {
      socket = new WebSocket(wsUrl);
    } catch (error) {
      finish({ ok: false, transport: 'websocket', error: `WebSocket 创建失败：${errText(error)}` });
      return;
    }
    socket.onerror = () => {
      finish({
        ok: false,
        transport: 'websocket',
        error: ready
          ? 'WebSocket 传输中断'
          : 'WebSocket 连接失败（StudyDesk 未启动、本地令牌不匹配或 Origin 被拒绝）'
      });
    };
    socket.onclose = (event) => {
      finish({
        ok: false,
        transport: 'websocket',
        error: `WebSocket 已关闭（code ${event.code}）`
      });
    };
    socket.onmessage = (event) => {
      let message = null;
      try {
        message = JSON.parse(String(event.data));
      } catch {
        return;
      }
      if (!message || typeof message.type !== 'string') return;
      if (message.type === 'ready') {
        ready = true;
        try {
          socket.send(
            JSON.stringify({
              type: 'start',
              label: payloadMeta.label || 'audio',
              mimeType,
              meta: payloadMeta,
              image: payloadMeta.image
            })
          );
        } catch (error) {
          finish({ ok: false, transport: 'websocket', error: errText(error) });
        }
        return;
      }
      if (message.type === 'started') {
        void sendAudioBytes(socket, blob)
          .then(() => {
            socket.send(JSON.stringify({ type: 'end', clientAt: Date.now() }));
          })
          .catch((error) => {
            finish({ ok: false, transport: 'websocket', error: errText(error) });
          });
        return;
      }
      if (message.type === 'saved') {
        finish({
          ok: true,
          transport: 'websocket',
          cardId: message.cardId || null,
          anchor: message.anchor || null,
          idempotent_replay: message.idempotent_replay === true,
          duplicate: message.duplicate === true,
          audioBytes: message.audioBytes ?? blob.size,
          imageBytes: message.imageBytes ?? null
        });
        return;
      }
      if (message.type === 'error') {
        finish({
          ok: false,
          transport: 'websocket',
          authFailed: message.code === 'unauthorized' || message.status === 401,
          error: message.error || '接收端返回错误'
        });
      }
    };
  });
}

async function shrinkImageForMeta(image) {
  const budget = 10000;
  if (typeof image !== 'string' || !image.startsWith('data:image/')) return PLACEHOLDER_IMAGE;
  const encodedLength = (value) => encodeURIComponent(value).length;
  if (encodedLength(image) <= budget) return image;
  try {
    const blob = await (await fetch(image)).blob();
    const bitmap = await window.createImageBitmap(blob);
    if (!bitmap || !bitmap.width || !bitmap.height) return PLACEHOLDER_IMAGE;
    const attempts = [
      { width: 320, quality: 0.55 },
      { width: 240, quality: 0.45 },
      { width: 160, quality: 0.4 }
    ];
    if (typeof window.OffscreenCanvas === 'function') {
      for (const attempt of attempts) {
        const scale = Math.min(1, attempt.width / bitmap.width);
        const width = Math.max(1, Math.round(bitmap.width * scale));
        const height = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = new window.OffscreenCanvas(width, height);
        const context = canvas.getContext('2d');
        if (!context) continue;
        context.drawImage(bitmap, 0, 0, width, height);
        const out = await canvas.convertToBlob({ type: 'image/jpeg', quality: attempt.quality });
        const dataUrl = await blobToDataUrl(out);
        if (encodedLength(dataUrl) <= budget) {
          try {
            bitmap.close();
          } catch {
            /* ignore */
          }
          return dataUrl;
        }
      }
    }
    try {
      bitmap.close();
    } catch {
      /* ignore */
    }
  } catch {
    /* fall through to placeholder */
  }
  return PLACEHOLDER_IMAGE;
}

function buildBinaryHeader(meta, image) {
  const limit = 13500;
  const encode = (value) => encodeURIComponent(JSON.stringify(value));
  const base = { ...meta, image };
  const candidates = [base];
  const withoutCaptions = {
    ...base,
    captions: null,
    stats: { ...(base.stats || {}), captionsDropped: true }
  };
  candidates.push(withoutCaptions);
  // E03/E07 metadata can be large; drop timelines before dropping pageInfo.
  const withoutTimelines = {
    ...withoutCaptions,
    rateSegments: null,
    captionIntervals: null,
    stats: {
      ...(withoutCaptions.stats || {}),
      timelineDropped: true
    }
  };
  candidates.push(withoutTimelines);
  candidates.push({ ...withoutTimelines, pageInfo: null });
  for (const candidate of candidates) {
    const header = encode(candidate);
    if (header.length <= limit) return header;
  }
  return null;
}

async function uploadViaBinary(config, meta, blob, mimeType) {
  const image = await shrinkImageForMeta(meta.image);
  const header = buildBinaryHeader(meta, image);
  if (!header) {
    return { ok: false, transport: 'binary', error: '元数据超出请求头上限' };
  }
  const controller = new globalThis.AbortController();
  const timer = setTimeout(() => controller.abort(), 60000);
  try {
    const res = await fetch(`${config.receiverUrl}/api/capture/binary`, {
      method: 'POST',
      headers: {
        'Content-Type': mimeType || 'audio/webm;codecs=opus',
        'x-studydesk-token': config.token,
        'x-studydesk-meta': header
      },
      body: blob,
      signal: controller.signal,
      cache: 'no-store'
    });
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    if (!res.ok) {
      return {
        ok: false,
        transport: 'binary',
        authFailed: res.status === 401 || res.status === 403,
        error: (json && json.error) || `HTTP ${res.status}`
      };
    }
    return {
      ok: true,
      transport: 'binary',
      cardId: (json && json.cardId) || null,
      anchor: (json && json.anchor) || null,
      idempotent_replay: !!(json && json.idempotent_replay),
      duplicate: !!(json && json.duplicate),
      audioBytes: (json && json.audioBytes) ?? blob.size,
      imageBytes: (json && json.imageBytes) ?? null
    };
  } catch (error) {
    return {
      ok: false,
      transport: 'binary',
      error: error && error.name === 'AbortError' ? '二进制上传超时（60s）' : errText(error)
    };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * E03/M09: per-segment upload meta. `metaPatch` carries this slice's own
 * clock ([videoStart, videoEnd] via startedAt/endedAt, rateSegments, clipped
 * captionIntervals) so rolled segments never inherit the first slice's clock.
 */
function roundToHundredth(value) {
  return Math.round(value * 100) / 100;
}

/** #248: non-negative integer milliseconds for a segment's real wall clock. */
function normalizeSegmentDurationMs(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return Math.max(0, Math.round(numeric));
}

/** #248: finite positive seconds, kept to 2 decimals. */
function normalizeSegmentAudioDurationSeconds(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return roundToHundredth(numeric);
}

function normalizeSegmentPlaybackRate(value) {
  const rate = Number(value);
  return Number.isFinite(rate) && rate > 0 ? Math.round(rate * 1000) / 1000 : null;
}

function finiteNonNegativeSeconds(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric >= 0 ? roundToHundredth(numeric) : null;
}

function finitePositiveSeconds(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) && numeric > 0 ? roundToHundredth(numeric) : null;
}

const VIDEO_START_KEYS = ['videoStartSeconds', 'startedAtSeconds', 't'];
const VIDEO_END_KEYS = ['videoEndSeconds', 'endedAtSeconds'];

/**
 * This slice's own clock boundary. A field present on the slice `patch` wins
 * (including an explicit null, which clears an inherited value); otherwise
 * fall back to the recording-level meta. `videoStartSeconds` /
 * `videoEndSeconds` win over the legacy `startedAtSeconds` / `endedAtSeconds`
 * aliases within the same layer.
 */
function boundaryValue(base, patch, keys) {
  for (const layer of [patch, base]) {
    if (!layer || typeof layer !== 'object') continue;
    for (const key of keys) {
      if (Object.prototype.hasOwnProperty.call(layer, key) && layer[key] !== undefined) {
        return layer[key];
      }
    }
    const hasAnyExplicit = keys.some(
      (key) => Object.prototype.hasOwnProperty.call(layer, key) && layer[key] === null
    );
    if (hasAnyExplicit) return null;
  }
  return null;
}

function segmentVideoBounds(base, patch) {
  const start = finiteNonNegativeSeconds(boundaryValue(base, patch, VIDEO_START_KEYS));
  const end = finiteNonNegativeSeconds(boundaryValue(base, patch, VIDEO_END_KEYS));
  const patchRate = normalizeSegmentPlaybackRate(
    patch && typeof patch === 'object' ? patch.playbackRate : undefined
  );
  const baseRate = normalizeSegmentPlaybackRate(
    base && typeof base === 'object' ? base.playbackRate : undefined
  );
  const playbackRate = patchRate ?? baseRate;
  const videoSpan =
    end !== null && start !== null && end >= start ? roundToHundredth(end - start) : null;
  return { start, end, playbackRate, videoSpan };
}

/** Wall-clock ms → positive 2-decimal seconds, computed without float drift. */
function audioSecondsFromMs(durationMs) {
  if (durationMs === null) return null;
  const rounded = Math.round(durationMs / 10) / 100;
  return rounded > 0 ? rounded : null;
}

/**
 * #248/#250: every uploaded slice must carry its own real wall-clock length
 * (`durationMs` integer ms + `audioDurationSeconds` positive 2-decimal seconds)
 * and the video-clock boundary observed for that slice. Upstream recording
 * identity (`kind`, `track`, `audioOnly`, `hasImage`, `sessionId` and the
 * per-lesson total durations) is preserved and forwarded untouched.
 */
export function buildUploadMeta(base, wallClockMs, clockPatch = null) {
  const source = base && typeof base === 'object' && !Array.isArray(base) ? base : {};
  const patch =
    clockPatch && typeof clockPatch === 'object' && !Array.isArray(clockPatch) ? clockPatch : null;
  const merged = { ...source, ...(patch || {}) };
  const bounds = segmentVideoBounds(source, patch);
  const explicitMs = normalizeSegmentDurationMs(
    wallClockMs !== null && wallClockMs !== undefined ? wallClockMs : null
  );
  // Astra R1 P1-2: keep real wall-clock recording length strictly separate from
  // video-clock span (e.g. 2x playback records 30s wall-clock over 60s video).
  // Only fall back to videoSpan / playbackRate when wall-clock is missing AND
  // a playbackRate is known.
  const explicitSeconds = normalizeSegmentAudioDurationSeconds(merged.audioDurationSeconds);
  const fallbackMs =
    normalizeSegmentDurationMs(merged.durationMs) ??
    (explicitSeconds !== null ? normalizeSegmentDurationMs(explicitSeconds * 1000) : null) ??
    (bounds.videoSpan !== null && bounds.playbackRate !== null
      ? normalizeSegmentDurationMs((bounds.videoSpan / bounds.playbackRate) * 1000)
      : null);
  const durationMs = explicitMs ?? fallbackMs;
  const audioDurationSeconds = audioSecondsFromMs(durationMs) ?? explicitSeconds;
  const videoDurationSeconds =
    finitePositiveSeconds(merged.videoDurationSeconds) ??
    finitePositiveSeconds(merged.durationSeconds);
  const meta = {
    ...merged,
    ...(durationMs !== null ? { durationMs } : {}),
    ...(audioDurationSeconds !== null ? { audioDurationSeconds } : {}),
    ...(bounds.start !== null ? { videoStartSeconds: bounds.start } : {}),
    ...(bounds.end !== null ? { videoEndSeconds: bounds.end } : {}),
    ...(bounds.videoSpan !== null ? { videoSpanSeconds: bounds.videoSpan } : {}),
    ...(bounds.playbackRate !== null ? { playbackRate: bounds.playbackRate } : {})
  };
  if (videoDurationSeconds !== null) {
    meta.durationSeconds = videoDurationSeconds;
    meta.videoDurationSeconds = videoDurationSeconds;
  } else {
    // #250: never forward a fake 0/NaN total duration.
    delete meta.durationSeconds;
    delete meta.videoDurationSeconds;
  }
  // Legacy desktop receivers still require an image data URL on every
  // capture (even audio-only slices), so keep the tiny placeholder fallback
  // visible in the meta itself for both WS and HTTP-binary transports.
  if (!meta.image) meta.image = PLACEHOLDER_IMAGE;
  return meta;
}

export function buildSegmentMeta(
  source,
  segmentIndex,
  segmentTotal,
  metaPatch = null,
  wallClockMs = null
) {
  const patch =
    metaPatch && typeof metaPatch === 'object' && !Array.isArray(metaPatch) ? metaPatch : null;
  const baseMeta = source && typeof source.meta === 'object' && source.meta ? source.meta : {};
  const prefix =
    (source && (source.segmentPrefix || source.operationId)) ||
    (baseMeta && baseMeta.operationId) ||
    '';
  const meta = buildUploadMeta(baseMeta, wallClockMs, {
    ...(patch || {}),
    operationId: segmentOperationId(prefix, segmentIndex),
    segmentIndex
  });
  // P1-3: caption cues belong to this slice's own [start, end] window. A null
  // or caption-less patch must never fall back to the recording-wide cue
  // list — background.js clips cues per slice and passes them in `metaPatch`.
  if (!patch || !Object.prototype.hasOwnProperty.call(patch, 'captions')) {
    meta.captions = [];
  }
  if (!patch || !Object.prototype.hasOwnProperty.call(patch, 'captionIntervals')) {
    meta.captionIntervals = [];
  }
  if (!Array.isArray(meta.captions)) meta.captions = [];
  if (!Array.isArray(meta.captionIntervals)) meta.captionIntervals = [];
  if (typeof segmentTotal === 'number' && Number.isFinite(segmentTotal)) {
    meta.segmentTotal = segmentTotal;
  }
  if (!meta.capturedAt && source && Number.isFinite(Number(source.startedAt))) {
    meta.capturedAt = new Date(source.startedAt).toISOString();
  }
  return meta;
}

/** Back-compat alias: the per-slice meta builder exported since E03/M09. */
export function segmentMetaFor(source, segmentIndex, segmentTotal, metaPatch = null) {
  return buildSegmentMeta(source, segmentIndex, segmentTotal, metaPatch);
}

function queueUnconfirmedSegment(source, entry) {
  if (pendingSegmentUploads.some((item) => item.entry === entry)) return;
  pendingSegmentUploads.push({
    source: {
      receiverOrigin: typeof source.receiverOrigin === 'string' ? source.receiverOrigin : '',
      tokenFingerprint: typeof source.tokenFingerprint === 'string' ? source.tokenFingerprint : '',
      mimeType: source.mimeType,
      meta: source.meta,
      operationId: source.operationId,
      segmentPrefix: source.segmentPrefix || source.operationId,
      startedAt: source.startedAt
    },
    entry
  });
}

async function uploadRecordingBlob(source, entry, meta, blob, mimeType) {
  const targetOrigin =
    typeof source.receiverOrigin === 'string' && source.receiverOrigin ? source.receiverOrigin : '';
  const enqueuedFingerprint =
    typeof source.tokenFingerprint === 'string' ? source.tokenFingerprint : '';
  const fetchAttemptConfig = async () => {
    const live = await resolveLatestUploadConfig();
    if (!live) {
      return {
        ok: false,
        transport: 'config',
        configStale: true,
        error: '无法获取实时配对配置：请检查扩展后台与 Popup 配对后重传'
      };
    }
    const liveOrigin = receiverOriginForUrl(live.receiverUrl);
    const liveFingerprint = tokenFingerprint(live.token);
    if (!targetOrigin || !liveOrigin || targetOrigin !== liveOrigin) {
      return {
        ok: false,
        transport: 'config',
        configStale: true,
        error: '接收端端口或目标已变化，分片已隔离在待处理队列且未发送'
      };
    }
    if (entry.authBlockedFingerprint && entry.authBlockedFingerprint === liveFingerprint) {
      return {
        ok: false,
        transport: 'config',
        configStale: true,
        authFailed: true,
        usedCredentialFingerprint: liveFingerprint,
        error: '本地令牌鉴权失败（401/403），已停止用同一凭据重试；请在 Popup 重新配对后再重传'
      };
    }
    if (enqueuedFingerprint && enqueuedFingerprint !== liveFingerprint) {
      entry.credentialRotated = true;
    }
    return {
      ok: true,
      config: live,
      credentialFingerprint: liveFingerprint
    };
  };

  try {
    const first = await fetchAttemptConfig();
    if (!first.ok) return first;
    const wsUpload = await uploadViaWs(first.config, meta, blob, mimeType);
    if (wsUpload.ok) {
      return { ...wsUpload, usedCredentialFingerprint: first.credentialFingerprint };
    }

    // Never fall back with a stale config: query the live pairing again
    // immediately before the HTTP-binary attempt, including after token/port
    // changes that occurred while the WebSocket upload was failing.
    const second = await fetchAttemptConfig();
    if (!second.ok) {
      return {
        ...second,
        authFailed: wsUpload.authFailed === true || second.authFailed === true,
        usedCredentialFingerprint: second.usedCredentialFingerprint || first.credentialFingerprint,
        error: `${wsUpload.error || 'WebSocket 上传失败'}；${second.error}`
      };
    }
    const fallback = await uploadViaBinary(second.config, meta, blob, mimeType);
    if (fallback.ok) {
      return { ...fallback, usedCredentialFingerprint: second.credentialFingerprint };
    }
    return {
      ...fallback,
      authFailed: fallback.authFailed === true || wsUpload.authFailed === true,
      usedCredentialFingerprint: second.credentialFingerprint,
      error: `${wsUpload.error || 'WebSocket 上传失败'}；二进制回退也失败：${fallback.error || '未知错误'}`
    };
  } catch (error) {
    return { ok: false, transport: 'unknown', error: errText(error) };
  }
}

async function deliverSegmentUpload(source, entry) {
  if (!entry.blob) return entry;
  const enqueuedOrigin = typeof source.receiverOrigin === 'string' ? source.receiverOrigin : '';
  const enqueuedFingerprint =
    typeof source.tokenFingerprint === 'string' ? source.tokenFingerprint : '';
  const meta = buildSegmentMeta(
    source,
    entry.segmentIndex,
    entry.segmentTotal,
    entry.metaPatch || null,
    entry.wallDurationMs ?? null
  );
  const upload = await uploadRecordingBlob(
    { ...source, receiverOrigin: enqueuedOrigin, tokenFingerprint: enqueuedFingerprint },
    entry,
    meta,
    entry.blob,
    source.mimeType
  );
  entry.attempts += 1;
  entry.upload = upload;
  entry.ok = !!upload.ok;
  entry.error = upload.ok ? null : upload.error || '上传失败';
  if (upload.configStale === true) entry.uploadConfigStale = true;
  if (!entry.ok && upload.authFailed === true) {
    entry.uploadConfigStale = true;
    entry.authBlockedFingerprint =
      upload.usedCredentialFingerprint || entry.authBlockedFingerprint || null;
  } else if (entry.ok) {
    entry.uploadConfigStale = false;
    entry.authBlockedFingerprint = null;
  }
  if (entry.ok) {
    entry.blob = null;
    const index = pendingSegmentUploads.findIndex((item) => item.entry === entry);
    if (index >= 0) pendingSegmentUploads.splice(index, 1);
  } else {
    // Every unconfirmed outcome, including config/port rejection before any
    // network I/O, stays in the isolated pending queue with its blob intact.
    queueUnconfirmedSegment(
      { ...source, receiverOrigin: enqueuedOrigin, tokenFingerprint: enqueuedFingerprint },
      entry
    );
  }
  reportPendingAudioState();
  return entry;
}

function snapshotRecordingUploadSource(record) {
  const meta = record.meta && typeof record.meta === 'object' ? record.meta : {};
  return {
    receiverOrigin: record.receiverOrigin || '',
    tokenFingerprint: record.tokenFingerprint || '',
    mimeType: record.mimeType,
    meta: {
      ...meta,
      ...(Array.isArray(meta.captions)
        ? {
            captions: meta.captions.map((cue) =>
              cue && typeof cue === 'object' ? { ...cue } : cue
            )
          }
        : {}),
      ...(Array.isArray(meta.captionIntervals)
        ? {
            captionIntervals: meta.captionIntervals.map((interval) =>
              Array.isArray(interval) ? [interval[0], interval[1]] : interval
            )
          }
        : {})
    },
    operationId: record.operationId,
    segmentPrefix: record.segmentPrefix || record.operationId,
    startedAt: record.startedAt
  };
}

function enqueueSegmentUpload(record, blob, segmentIndex, segmentTotal, options = {}) {
  // Freeze the lesson identity at enqueue time. A slow Lesson A upload keeps
  // its own source object even after `record` is rebound to Lesson B.
  const source = options.source || snapshotRecordingUploadSource(record);
  const entry = {
    segmentIndex,
    segmentTotal: typeof segmentTotal === 'number' ? segmentTotal : null,
    operationId: segmentOperationId(record.segmentPrefix || record.operationId, segmentIndex),
    blob,
    bytes: blob.size,
    attempts: 0,
    ok: false,
    upload: null,
    error: null,
    metaPatch: options.metaPatch || null,
    clockPromise: options.clockPromise || null,
    wallDurationMs: normalizeSegmentDurationMs(
      options.wallDurationMs !== undefined ? options.wallDurationMs : null
    )
  };
  record.segmentUploads.push(entry);
  const run = async () => {
    if (entry.clockPromise) {
      try {
        const patch = await entry.clockPromise;
        if (patch && typeof patch === 'object') entry.metaPatch = patch;
      } catch {
        /* fall back to the recording-level meta when the clock is unavailable */
      }
      entry.clockPromise = null;
    }
    return deliverSegmentUpload(source, entry);
  };
  record.uploadChain = record.uploadChain.then(run, run);
  return entry;
}

function withTimeout(promise, timeoutMs, fallback) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, timeoutMs);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(fallback);
      }
    );
  });
}

/**
 * E03/M09: ask the service worker to collect this slice's incremental
 * rateSegments/captionIntervals and reset the content-script clock for the
 * next slice (atomic STOP → START on the background side).
 */
async function requestSegmentClock(record, segmentIndex, startedAtMs, endedAtMs, options = {}) {
  if (typeof chrome === 'undefined' || !chrome.runtime) return null;
  if (typeof chrome.runtime.sendMessage !== 'function') return null;
  try {
    const res = await withTimeout(
      chrome.runtime.sendMessage({
        type: 'SD_OFFSCREEN_SEGMENT',
        ownerId: record.ownerId || null,
        operationId: record.operationId || record.meta.operationId || null,
        tabId: record.tabId ?? null,
        segmentIndex,
        segmentStartedAt: startedAtMs,
        segmentEndedAt: endedAtMs,
        final: options.final === true
      }),
      6000,
      null
    );
    if (res && res.ok && res.patch && typeof res.patch === 'object') return res.patch;
    return null;
  } catch {
    return null;
  }
}

async function retryPendingUploads() {
  const snapshot = [...pendingSegmentUploads];
  const results = [];
  for (const item of snapshot) {
    if (item.entry.ok || !item.entry.blob) continue;
    const entry = await deliverSegmentUpload(item.source, item.entry);
    results.push({
      ok: !!entry.ok,
      cardId: (entry.upload && entry.upload.cardId) || null,
      anchor: (entry.upload && entry.upload.anchor) || null,
      error: entry.error || null,
      ...(entry.uploadConfigStale === true ? { credential_stale: true } : {}),
      segmentIndex: entry.segmentIndex,
      sessionId: (item.source.meta && item.source.meta.sessionId) || null,
      operationId: entry.operationId || null
    });
  }
  reportPendingAudioState();
  return {
    results,
    remainingBySessionId: pendingRemainingBySessionId()
  };
}

function attachRecorder(record, recorder) {
  record.recorder = recorder;
  record.segmentChunks = [];
  record.segmentBytes = 0;
  let stopResolve = null;
  record.stopped = new Promise((resolve) => {
    stopResolve = resolve;
  });
  record.stopResolve = stopResolve;
  recorder.ondataavailable = (event) => {
    const data = event.data;
    if (!data || !data.size) return;
    record.segmentChunks.push(data);
    record.segmentBytes += data.size;
    record.recordedBytes += data.size;
    if (record.segmentBytes >= MAX_SEGMENT_BYTES && !record.finishing && !record.rotating) {
      void rotateSegment(record);
    }
  };
  recorder.onstop = () => {
    if (record.stopResolve) record.stopResolve();
  };
  recorder.onerror = (event) => {
    console.warn('[studydesk] recorder error', errObj(event && event.error));
  };
}

function startNextRecorder(record) {
  let recorder;
  try {
    const selected = record.mimeType || chooseMimeType();
    if (selected) {
      try {
        recorder = new MediaRecorder(record.stream, {
          mimeType: selected,
          audioBitsPerSecond: 128000
        });
      } catch {
        recorder = new MediaRecorder(record.stream);
      }
    } else {
      recorder = new MediaRecorder(record.stream);
    }
  } catch (error) {
    record.restartError = errText(error);
    return null;
  }
  attachRecorder(record, recorder);
  try {
    recorder.start(1000);
  } catch (error) {
    record.restartError = errText(error);
    return null;
  }
  record.segmentStartedAt = Date.now();
  return recorder;
}

async function rotateSegment(record) {
  if (!record || record.finishing || record.rotating) return;
  record.rotating = true;
  const task = (async () => {
    try {
      if (record.recorder && record.recorder.state !== 'inactive') {
        try {
          record.recorder.stop();
        } catch {
          /* ignore */
        }
        await Promise.race([record.stopped, sleep(4000)]);
      }
      const blob = new Blob(record.segmentChunks, { type: record.mimeType });
      record.segmentChunks = [];
      record.segmentBytes = 0;
      const segmentEndedAt = Date.now();
      const segmentStartedAt = record.segmentStartedAt || record.startedAt || segmentEndedAt;
      const segmentIndex = record.segmentIndex;
      record.segmentIndex += 1;
      const ending = record.finishing || record.track.readyState === 'ended';
      if (!ending) startNextRecorder(record);
      const clockPromise =
        blob.size > 0
          ? requestSegmentClock(record, segmentIndex, segmentStartedAt, segmentEndedAt, {
              final: ending
            })
          : null;
      if (blob.size > 0) {
        enqueueSegmentUpload(record, blob, segmentIndex, null, {
          clockPromise,
          wallDurationMs: Math.max(0, segmentEndedAt - segmentStartedAt)
        });
      }
    } finally {
      record.rotating = false;
      record.rotatePromise = null;
    }
  })();
  record.rotatePromise = task;
  await task;
}

async function startRecording(msg) {
  // E04: only the owner may hold the shared offscreen recorder. A second tab
  // that fails to start must never tear down the first tab's active session.
  if (active) return { ok: false, error: `已有录音在进行（${active.label}）` };
  if (starting) return { ok: false, error: `另一标签页正在启动录音（${starting.label}）` };
  const { streamId, tabId = null, label = `audio-${Date.now()}`, meta = {}, config = {} } = msg;
  if (!streamId) return { ok: false, error: '缺少音频流 ID' };
  if (!config || !config.receiverUrl || !config.token) {
    return { ok: false, error: '缺少接收端地址或本地令牌' };
  }
  const ownerId = typeof msg.ownerId === 'string' && msg.ownerId ? msg.ownerId : newOwnerId();
  const operationId =
    (typeof msg.operationId === 'string' && msg.operationId) ||
    (typeof meta.operationId === 'string' && meta.operationId) ||
    newOperationId();
  const segmentPrefix =
    (typeof msg.segmentOperationIdPrefix === 'string' && msg.segmentOperationIdPrefix.trim()) ||
    operationId;
  starting = { ownerId, label, startedAt: Date.now() };
  const abortStarting = (error) => {
    clearStarting(ownerId);
    return { ok: false, error, ownerId, code: 'start_failed' };
  };
  const startedAt = Date.now();
  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { mandatory: { chromeMediaSource: 'tab', chromeMediaSourceId: streamId } },
      video: false
    });
  } catch (error) {
    return abortStarting(`getUserMedia 失败：${errText(error)}`);
  }
  const track = stream.getAudioTracks()[0];
  if (!track) {
    try {
      stream.getTracks().forEach((item) => item.stop());
    } catch {
      /* ignore */
    }
    return abortStarting('未获得标签页音轨');
  }
  let monitorContext = null;
  let monitorSource = null;
  let monitor = { enabled: false };
  try {
    monitorContext = new AudioContext();
    monitorSource = monitorContext.createMediaStreamSource(stream);
    monitorSource.connect(monitorContext.destination);
    if (monitorContext.state === 'suspended') {
      try {
        await monitorContext.resume();
      } catch {
        /* ignore resume failure */
      }
    }
    monitor = {
      enabled: true,
      state: monitorContext.state,
      sampleRate: monitorContext.sampleRate
    };
  } catch (error) {
    monitor = { enabled: false, error: errText(error) };
  }
  const chosenMime = chooseMimeType();
  const record = {
    label,
    tabId,
    ownerId,
    operationId,
    segmentPrefix,
    meta: { ...meta, operationId },
    receiverOrigin: receiverOriginForUrl(config.receiverUrl),
    tokenFingerprint: tokenFingerprint(config.token),
    startedAt,
    stream,
    track,
    recorder: null,
    segmentChunks: [],
    segmentBytes: 0,
    segmentIndex: 0,
    segmentTotal: null,
    segmentStartedAt: null,
    recordedBytes: 0,
    segmentUploads: [],
    uploadChain: Promise.resolve(),
    rotating: false,
    rotatePromise: null,
    mimeType: chosenMime || 'audio/webm;codecs=opus',
    monitorContext,
    monitorSource,
    monitor,
    stopped: null,
    stopResolve: null,
    stopReason: null,
    finishing: false,
    restartError: null
  };
  const recorder = startNextRecorder(record);
  if (!recorder) {
    await releaseStream(stream, monitorSource, monitorContext);
    return abortStarting(`MediaRecorder 初始化失败：${record.restartError || '未知错误'}`);
  }
  record.mimeType = recorder.mimeType || record.mimeType;
  clearStarting(ownerId);
  track.addEventListener('ended', () => {
    if (active && !active.finishing) void finishRecording('track-ended');
  });
  active = record;
  return {
    ok: true,
    label,
    ownerId,
    operationId,
    startedAt: new Date(startedAt).toISOString(),
    mimeType: record.mimeType,
    monitor,
    track: snapshotTrack(track),
    segmentBytesLimit: MAX_SEGMENT_BYTES
  };
}

function summarizeSegmentUploads(record) {
  return [...record.segmentUploads]
    .sort((a, b) => a.segmentIndex - b.segmentIndex)
    .map((entry) => ({
      segmentIndex: entry.segmentIndex,
      segmentTotal: typeof entry.segmentTotal === 'number' ? entry.segmentTotal : null,
      operationId: entry.operationId,
      ok: entry.ok,
      bytes: entry.bytes,
      attempts: entry.attempts,
      transport: entry.upload && entry.upload.transport ? entry.upload.transport : null,
      cardId: entry.upload && entry.upload.cardId ? entry.upload.cardId : null,
      anchor: entry.upload && entry.upload.anchor ? entry.upload.anchor : null,
      idempotentReplay: !!(entry.upload && entry.upload.idempotent_replay),
      duplicate: !!(entry.upload && entry.upload.duplicate),
      credentialStale: entry.uploadConfigStale === true,
      error: entry.error
    }));
}

function uploadedCardIds(segments) {
  const out = [];
  for (const segment of Array.isArray(segments) ? segments : []) {
    if (!segment || segment.ok === false) continue;
    const cardId = typeof segment.cardId === 'string' ? segment.cardId : '';
    if (cardId && !out.includes(cardId)) out.push(cardId);
  }
  return out;
}

function patchMeta(patch, ownerId, operationId = '') {
  if (!active || !patch || typeof patch !== 'object') {
    return { ok: false, error: '当前没有进行中的录音' };
  }
  if (ownerId && active.ownerId && active.ownerId !== ownerId) {
    return { ok: false, code: 'not_owner', error: '当前录音属于另一个标签会话' };
  }
  // P0-6: a caption patch fetched for the previous lesson must never land on
  // the freshly rotated lesson segment.
  if (operationId && active.operationId && operationId !== active.operationId) {
    return {
      ok: false,
      code: 'stale_lesson',
      error: '录音已切换到新的讲次，忽略旧讲次的元数据补丁'
    };
  }
  active.meta = { ...active.meta, ...patch };
  return { ok: true };
}

async function finishRecording(reason = 'manual', ownerId = null, finalMetaPatch = null) {
  const record = active;
  if (!record) return { ok: false, error: '当前没有进行中的录音' };
  if (ownerId && record.ownerId && record.ownerId !== ownerId) {
    return { ok: false, code: 'not_owner', error: '当前录音属于另一个标签会话，已拒绝停止' };
  }
  if (record.finishing) return { ok: false, error: '录音正在收尾，请稍候' };
  record.finishing = true;
  record.stopReason = reason;
  if (!record.meta.operationId) record.meta = { ...record.meta, operationId: record.operationId };
  if (record.rotatePromise) {
    try {
      await record.rotatePromise;
    } catch {
      /* keep finishing even if a roll failed */
    }
  }
  if (record.recorder && record.recorder.state !== 'inactive') {
    try {
      record.recorder.stop();
    } catch {
      /* ignore */
    }
    await Promise.race([record.stopped, sleep(4000)]);
  }
  const durationMs = Date.now() - record.startedAt;
  const finalIndex = record.segmentIndex;
  const finalStartedAt = record.segmentStartedAt || record.startedAt;
  const finalEndedAt = Date.now();
  const finalBlob = new Blob(record.segmentChunks, { type: record.mimeType });
  record.segmentChunks = [];
  record.segmentBytes = 0;
  if (finalBlob.size > 0 || record.segmentUploads.length === 0) {
    record.segmentTotal = finalIndex + 1;
    // E03/M09: the final slice carries only the last slice's clock/captions —
    // either computed by the background stop handler or requested here
    // (e.g. track-ended without a manual stop).
    const patch =
      finalMetaPatch && typeof finalMetaPatch === 'object'
        ? finalMetaPatch
        : await requestSegmentClock(record, finalIndex, finalStartedAt, finalEndedAt, {
            final: true
          });
    enqueueSegmentUpload(record, finalBlob, finalIndex, record.segmentTotal, {
      metaPatch: patch,
      wallDurationMs: Math.max(0, finalEndedAt - finalStartedAt)
    });
    record.segmentIndex = finalIndex + 1;
  } else {
    record.segmentTotal = finalIndex;
  }
  await releaseStream(record.stream, record.monitorSource, record.monitorContext);
  try {
    await record.uploadChain;
  } catch {
    /* per-segment failures are recorded on their entries */
  }
  // Retry any unconfirmed segments with the same idempotent operationId.
  for (let attempt = 0; attempt < MAX_SEGMENT_UPLOAD_RETRIES; attempt += 1) {
    const pending = record.segmentUploads.filter((entry) => !entry.ok && entry.blob);
    if (pending.length === 0) break;
    for (const entry of pending) {
      await deliverSegmentUpload(record, entry);
    }
  }
  const segments = summarizeSegmentUploads(record);
  const failed = segments.filter((segment) => !segment.ok);
  const lastSegment = segments.length > 0 ? segments[segments.length - 1] : null;
  const upload = lastSegment
    ? {
        ok: lastSegment.ok,
        transport: lastSegment.transport,
        cardId: lastSegment.cardId,
        anchor: lastSegment.anchor,
        idempotent_replay: lastSegment.idempotentReplay,
        duplicate: lastSegment.duplicate,
        ...(lastSegment.error ? { error: lastSegment.error } : {})
      }
    : { ok: false, transport: 'none', error: '没有可上传的录音分片' };
  const success = segments.length > 0 && failed.length === 0;
  const result = {
    ok: success,
    label: record.label,
    ownerId: record.ownerId || null,
    operationId: record.operationId || record.meta.operationId || null,
    sessionId: (record.meta && record.meta.sessionId) || null,
    durationMs,
    blobBytes: segments.reduce((sum, segment) => sum + (segment.bytes || 0), 0),
    mimeType: record.mimeType,
    stopReason: reason,
    monitor: record.monitor,
    segmentTotal: record.segmentTotal,
    segments,
    pendingUploads: pendingSegmentUploads.length,
    remainingBySessionId: pendingRemainingBySessionId(),
    pendingError: pendingSegmentError(),
    backgroundUploadsBySessionId: backgroundUploadsBySessionId(),
    upload,
    error: success
      ? null
      : failed.length > 0
        ? failed
            .map(
              (segment) => `分片 ${segment.segmentIndex} 上传失败：${segment.error || '未知错误'}`
            )
            .join('；')
        : '上传失败',
    at: new Date().toISOString()
  };
  lastCompleted = result;
  active = null;
  reportPendingAudioState();
  return result;
}

/**
 * P0-6: seal the current lesson's audio slice and bind the SAME live tab
 * capture stream to the next lesson's metadata. The stop->start handoff is
 * local-only: Lesson A's already-captured blob is queued on an independent
 * background upload chain while Lesson B's fresh MediaRecorder starts at once.
 */
async function rotateLesson(message = {}) {
  const record = active;
  if (!record) return { ok: false, error: '当前没有进行中的录音' };
  const ownerId = typeof message.ownerId === 'string' ? message.ownerId : '';
  if (ownerId && record.ownerId && record.ownerId !== ownerId) {
    return { ok: false, code: 'not_owner', error: '当前录音属于另一个标签会话，已拒绝切换讲次' };
  }
  if (record.finishing) return { ok: false, error: '录音正在收尾，请稍候' };
  const nextMeta = message.meta && typeof message.meta === 'object' ? message.meta : null;
  if (!nextMeta) return { ok: false, error: '缺少新讲次的录音元数据' };
  if (record.rotatePromise) {
    try {
      await record.rotatePromise;
    } catch {
      /* keep rotating even if an in-flight roll failed */
    }
  }
  if (record.rotating) return { ok: false, error: '录音分片正在滚动，请稍候重试' };
  record.rotating = true;
  const task = (async () => {
    try {
      if (record.recorder && record.recorder.state !== 'inactive') {
        try {
          record.recorder.stop();
        } catch {
          /* ignore */
        }
        // P0-6 boundary: the ONLY wait before Lesson B starts is the local
        // MediaRecorder onstop event (bounded at 4s). Lesson A's blob is then
        // handed to its detached upload chain; no network I/O is awaited here.
        await Promise.race([record.stopped, sleep(4000)]);
      }
      const segmentEndedAt = Date.now();
      const lessonStartedAt = record.startedAt || record.segmentStartedAt || segmentEndedAt;
      const lessonSessionId = (record.meta && record.meta.sessionId) || null;
      const lessonLabel = record.label;
      const lessonOwnerId = record.ownerId || null;
      const previousOperationId = record.operationId;
      const frozenMeta =
        message.frozenLessonMeta && typeof message.frozenLessonMeta === 'object'
          ? message.frozenLessonMeta
          : null;
      if (frozenMeta) {
        const frozenCopy = { ...frozenMeta };
        if (frozenCopy.t === null || frozenCopy.t === undefined) delete frozenCopy.t;
        if (!Array.isArray(frozenCopy.captions) && Array.isArray(record.meta.captions)) {
          delete frozenCopy.captions;
        }
        if (
          !Array.isArray(frozenCopy.captionIntervals) &&
          Array.isArray(record.meta.captionIntervals)
        ) {
          delete frozenCopy.captionIntervals;
        }
        record.meta = {
          ...record.meta,
          ...frozenCopy,
          operationId: frozenMeta.operationId || previousOperationId,
          sessionId: frozenMeta.sessionId || lessonSessionId
        };
      }
      const blob = new Blob(record.segmentChunks, { type: record.mimeType });
      record.segmentChunks = [];
      record.segmentBytes = 0;
      if (blob.size > 0) {
        const segmentIndex = record.segmentIndex;
        record.segmentIndex = segmentIndex + 1;
        // P0-6: never round-trip to the page/content script here — use the
        // frozen Lesson A captions supplied with the rotation command.
        let patch =
          message.finalMetaPatch && typeof message.finalMetaPatch === 'object'
            ? { ...message.finalMetaPatch }
            : {
                captions: [],
                captionIntervals: [],
                captionCoverageSeconds: null
              };
        if (
          (!Array.isArray(patch.captions) || patch.captions.length === 0) &&
          Array.isArray(record.meta.captions) &&
          record.meta.captions.length > 0
        ) {
          patch = {
            ...patch,
            captions: record.meta.captions.map((cue) =>
              cue && typeof cue === 'object' ? { ...cue } : cue
            ),
            captionIntervals: Array.isArray(record.meta.captionIntervals)
              ? record.meta.captionIntervals.map((interval) =>
                  Array.isArray(interval) ? [interval[0], interval[1]] : interval
                )
              : [],
            captionCoverageSeconds:
              typeof record.meta.captionCoverageSeconds === 'number'
                ? record.meta.captionCoverageSeconds
                : null
          };
        }
        enqueueSegmentUpload(record, blob, segmentIndex, null, {
          metaPatch: patch,
          wallDurationMs: Math.max(0, segmentEndedAt - lessonStartedAt)
        });
      }
      const lessonEntries = record.segmentUploads;
      const lessonUploadChain = record.uploadChain;
      const buildLessonSummary = (segments, backgroundUploads = 0) => {
        const failed = segments.filter(
          (segment) => Number(segment.attempts) > 0 && segment.ok === false
        );
        return {
          sessionId: lessonSessionId,
          label: lessonLabel,
          ownerId: lessonOwnerId,
          previousOperationId,
          durationMs: Math.max(0, segmentEndedAt - lessonStartedAt),
          segments,
          cardIds: uploadedCardIds(segments),
          anchor: (segments.find((segment) => segment.anchor) || {}).anchor || null,
          allSegmentsOk: failed.length === 0,
          pendingForSession: failed.length,
          backgroundUploads,
          backgroundUploadsBySessionId: backgroundUploadsBySessionId(lessonSessionId),
          segmentError:
            failed.length > 0
              ? failed
                  .map(
                    (segment) =>
                      `分片 ${segment.segmentIndex} 上传失败：${segment.error || '未知错误'}`
                  )
                  .join('；')
              : null,
          pendingUploads: pendingSegmentUploads.length,
          remainingBySessionId: pendingRemainingBySessionId(),
          pendingError: pendingSegmentError(),
          at: new Date().toISOString()
        };
      };
      const immediateSegments = summarizeSegmentUploads({ segmentUploads: lessonEntries });

      // Rebind to Lesson B immediately. Lesson A's chain still owns frozen
      // source snapshots and continues independently in the background.
      const nextOperationId =
        (typeof message.operationId === 'string' && message.operationId) || newOperationId();
      const nextSegmentPrefix =
        (typeof message.segmentOperationIdPrefix === 'string' &&
          message.segmentOperationIdPrefix.trim()) ||
        nextOperationId;
      record.operationId = nextOperationId;
      record.segmentPrefix = nextSegmentPrefix;
      record.segmentIndex = 0;
      record.segmentTotal = null;
      record.segmentUploads = [];
      record.uploadChain = Promise.resolve();
      record.recordedBytes = 0;
      record.label =
        typeof nextMeta.label === 'string' && nextMeta.label ? nextMeta.label : lessonLabel;
      record.tabId = Number(message.tabId) || record.tabId;
      record.meta = {
        ...nextMeta,
        operationId: nextOperationId,
        captions: Array.isArray(nextMeta.captions)
          ? nextMeta.captions.map((cue) => (cue && typeof cue === 'object' ? { ...cue } : cue))
          : null,
        captionIntervals: Array.isArray(nextMeta.captionIntervals)
          ? nextMeta.captionIntervals.map((interval) =>
              Array.isArray(interval) ? [interval[0], interval[1]] : interval
            )
          : []
      };
      const nextStartedAtMs = Date.now();
      record.startedAt = nextStartedAtMs;
      record.segmentStartedAt = nextStartedAtMs;
      record.restartError = null;
      const nextRecorder = startNextRecorder(record);

      if (lessonEntries.length > 0) {
        trackBackgroundUpload(
          Promise.resolve(lessonUploadChain)
            .catch(() => undefined)
            .then(async () => {
              const segments = summarizeSegmentUploads({ segmentUploads: lessonEntries });
              const remainingJobs = Math.max(0, backgroundUploadJobs.size - 1);
              const result = buildLessonSummary(segments, remainingJobs);
              if (typeof chrome !== 'undefined' && chrome.runtime) {
                try {
                  const notification = chrome.runtime.sendMessage({
                    type: 'SD_BG_AUDIO_UPLOAD_SETTLED',
                    result,
                    pendingUploads: pendingSegmentUploads.length,
                    remainingBySessionId: pendingRemainingBySessionId(),
                    pendingError: pendingSegmentError(),
                    backgroundUploads: remainingJobs,
                    backgroundUploadsBySessionId: backgroundUploadsBySessionId(lessonSessionId)
                  });
                  if (notification && typeof notification.catch === 'function') {
                    notification.catch(() => undefined);
                  }
                } catch {
                  /* ownership confirmation is best-effort */
                }
              }
              return result;
            }),
          lessonSessionId
        );
      }
      const immediateSummary = buildLessonSummary(immediateSegments, backgroundUploadJobs.size);
      if (!nextRecorder) {
        await releaseStream(record.stream, record.monitorSource, record.monitorContext);
        active = null;
        return {
          ...immediateSummary,
          ok: false,
          rotated: false,
          stopped: true,
          audioPending: lessonEntries.length > 0,
          error: `新讲次 MediaRecorder 初始化失败：${record.restartError || '未知错误'}`
        };
      }
      record.mimeType = nextRecorder.mimeType || record.mimeType;
      return {
        ...immediateSummary,
        ok: true,
        rotated: true,
        audioPending: lessonEntries.length > 0,
        backgroundUploads: backgroundUploadJobs.size,
        backgroundUploadsBySessionId: backgroundUploadsBySessionId(),
        nextOperationId,
        nextStartedAt: new Date(record.startedAt).toISOString()
      };
    } finally {
      record.rotating = false;
      record.rotatePromise = null;
    }
  })();
  record.rotatePromise = task;
  return task;
}

function getState() {
  return {
    ok: true,
    starting: starting
      ? {
          label: starting.label,
          ownerId: starting.ownerId,
          elapsedMs: Date.now() - starting.startedAt
        }
      : null,
    active: active
      ? {
          label: active.label,
          ownerId: active.ownerId || null,
          operationId: active.operationId || null,
          sessionId: (active.meta && active.meta.sessionId) || null,
          startedAt: active.startedAt,
          elapsedMs: Date.now() - active.startedAt,
          bytesSoFar: active.recordedBytes,
          segmentBytes: active.segmentBytes,
          segmentIndex: active.segmentIndex,
          recorderState: active.recorder ? active.recorder.state : 'inactive',
          mimeType: active.mimeType,
          monitor: active.monitor,
          uploading: !!active.finishing
        }
      : null,
    pendingUploads: pendingSegmentUploads.length,
    remainingBySessionId: pendingRemainingBySessionId(),
    pendingError: pendingSegmentError(),
    backgroundUploads: backgroundUploadJobs.size,
    backgroundUploadsBySessionId: backgroundUploadsBySessionId(),
    lastCompleted
  };
}

function registerOffscreenMessageHandler() {
  if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.onMessage) return;
  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || message.target !== 'offscreen') return false;
    const run = async () => {
      switch (message.type) {
        case 'SD_OFFSCREEN_PING':
          return {
            ok: true,
            active: active
              ? {
                  label: active.label,
                  ownerId: active.ownerId || null,
                  elapsedMs: Date.now() - active.startedAt,
                  uploading: !!active.finishing
                }
              : null,
            starting: starting ? { label: starting.label, ownerId: starting.ownerId } : null,
            pendingUploads: pendingSegmentUploads.length,
            remainingBySessionId: pendingRemainingBySessionId(),
            pendingError: pendingSegmentError(),
            backgroundUploads: backgroundUploadJobs.size,
            backgroundUploadsBySessionId: backgroundUploadsBySessionId()
          };
        case 'SD_OFFSCREEN_START':
          return await startRecording(message);
        case 'SD_OFFSCREEN_PATCH_META':
          return patchMeta(message.patch, message.ownerId || null, message.operationId || '');
        case 'SD_OFFSCREEN_STOP':
          return await finishRecording(
            'manual',
            message.ownerId || null,
            message.finalMetaPatch || null
          );
        case 'SD_OFFSCREEN_ROTATE_LESSON':
          return await rotateLesson(message);
        case 'SD_OFFSCREEN_RETRY_PENDING': {
          const retry = await retryPendingUploads();
          const results = retry.results;
          return {
            ok: true,
            retried: results.length,
            succeeded: results.filter((entry) => entry && entry.ok).length,
            uploaded: results,
            pendingUploads: pendingSegmentUploads.length,
            remainingBySessionId: retry.remainingBySessionId,
            backgroundUploads: backgroundUploadJobs.size,
            backgroundUploadsBySessionId: backgroundUploadsBySessionId(),
            pendingError: pendingSegmentError()
          };
        }
        case 'SD_OFFSCREEN_ABORT': {
          const ownerId = typeof message.ownerId === 'string' ? message.ownerId : '';
          if (starting && (!ownerId || starting.ownerId === ownerId)) {
            starting = null;
            return { ok: true, aborted: 'starting' };
          }
          if (active && ownerId && active.ownerId === ownerId && !active.finishing) {
            try {
              if (active.recorder && active.recorder.state !== 'inactive') {
                active.recorder.stop();
              }
            } catch {
              /* ignore */
            }
            await releaseStream(active.stream, active.monitorSource, active.monitorContext);
            active = null;
            return { ok: true, aborted: 'active' };
          }
          return { ok: false, error: '没有可中止的会话（不会影响其他标签的录音）' };
        }
        case 'SD_OFFSCREEN_STATE':
          return getState();
        default:
          return { ok: false, error: `未知 offscreen 消息：${message.type}` };
      }
    };
    run()
      .then((res) => sendResponse(res))
      .catch((error) => sendResponse({ ok: false, error: errText(error) }));
    return true;
  });
}

registerOffscreenMessageHandler();
