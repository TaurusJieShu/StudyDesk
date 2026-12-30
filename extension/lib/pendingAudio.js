export const PENDING_AUDIO_STORAGE_KEY = 'sd_pending_audio_segments';

function toIso(now) {
  if (now instanceof Date && !Number.isNaN(now.getTime())) return now.toISOString();
  const parsed = new Date(now);
  return Number.isNaN(parsed.getTime()) ? new Date().toISOString() : parsed.toISOString();
}

function cleanError(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, 500);
}

function firstError(values) {
  for (const value of values) {
    const cleaned = cleanError(value);
    if (cleaned) return cleaned;
  }
  return null;
}

function cleanSessionCountMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const out = {};
  for (const [key, value] of Object.entries(raw)) {
    const numeric = Number(value);
    if (!Number.isFinite(numeric) || numeric <= 0) continue;
    const cleanKey = normalizePendingAudioSessionKey(String(key));
    if (!cleanKey) continue;
    out[cleanKey] = (out[cleanKey] || 0) + Math.floor(numeric);
  }
  return out;
}

function sumSessionCounts(map) {
  let total = 0;
  for (const value of Object.values(map || {})) total += Math.max(0, Number(value) || 0);
  return total;
}

function cleanNonNegativeInt(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric < 0) return null;
  return Math.floor(Math.min(numeric, 9999));
}

function cleanStringList(value) {
  if (!Array.isArray(value)) return null;
  const out = [];
  for (const entry of value) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (trimmed && !out.includes(trimmed)) out.push(trimmed);
  }
  return out;
}

export function normalizePendingAudioSessionKey(sessionId) {
  if (sessionId === null || sessionId === undefined) return '';
  const text = String(sessionId).trim();
  if (!text) return '';
  // P0-1: the unified external key is `auto-<local>-<random>`; per-session
  // bookkeeping and the legacy snapshots address it by the local sequence.
  const auto = /^auto-(\d+)(?:[-:][A-Za-z0-9._-]+)?$/i.exec(text);
  if (auto) return `auto-${auto[1]}`;
  if (/^\d+$/.test(text)) return `auto-${text}`;
  return text;
}

function lookupSessionCount(map, sessionId) {
  if (!map || typeof map !== 'object') return 0;
  const key = normalizePendingAudioSessionKey(sessionId);
  if (!key) return 0;
  const candidates = new Set([key, key.replace(/^auto-/, ''), `auto-${key}`]);
  for (const candidate of candidates) {
    if (Object.prototype.hasOwnProperty.call(map, candidate)) {
      const numeric = Number(map[candidate]);
      return Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0;
    }
  }
  return 0;
}

export function normalizePendingAudioSnapshot(raw) {
  const source = raw && typeof raw === 'object' ? raw : {};
  const numeric = Number(source.count);
  const remainingBySessionId = cleanSessionCountMap(source.remainingBySessionId);
  const backgroundUploadsBySessionId = cleanSessionCountMap(source.backgroundUploadsBySessionId);
  const durableAudioCount = cleanNonNegativeInt(source.durableAudioCount);
  const memoryOnlyPendingCount = cleanNonNegativeInt(source.memoryOnlyPendingCount);
  const pendingSettlementCount = cleanNonNegativeInt(source.pendingSettlementCount);
  const unackedSettlementsBySessionId = cleanSessionCountMap(source.unackedSettlementsBySessionId);
  const unackedOperationIds = cleanStringList(source.unackedOperationIds);
  let count = Number.isFinite(numeric) && numeric > 0 ? Math.floor(Math.min(numeric, 9999)) : 0;
  if (count === 0 && remainingBySessionId) {
    count = Math.min(9999, sumSessionCounts(remainingBySessionId));
  }
  if (memoryOnlyPendingCount !== null && memoryOnlyPendingCount > count) {
    count = memoryOnlyPendingCount;
  }
  const lastError = count > 0 ? firstError([source.lastError]) : null;
  const storageError =
    memoryOnlyPendingCount !== null && memoryOnlyPendingCount > 0
      ? firstError([source.storageError])
      : null;
  const updatedAt =
    typeof source.updatedAt === 'string' && source.updatedAt.trim()
      ? source.updatedAt.trim()
      : null;
  return {
    count,
    lastError,
    updatedAt,
    ...(remainingBySessionId ? { remainingBySessionId } : {}),
    ...(backgroundUploadsBySessionId ? { backgroundUploadsBySessionId } : {}),
    ...(durableAudioCount !== null ? { durableAudioCount } : {}),
    ...(memoryOnlyPendingCount !== null ? { memoryOnlyPendingCount } : {}),
    ...(storageError ? { storageError } : {}),
    ...(pendingSettlementCount !== null && pendingSettlementCount > 0
      ? { pendingSettlementCount }
      : {}),
    ...(unackedSettlementsBySessionId && Object.keys(unackedSettlementsBySessionId).length > 0
      ? { unackedSettlementsBySessionId }
      : {}),
    ...(unackedOperationIds && unackedOperationIds.length > 0 ? { unackedOperationIds } : {})
  };
}

export function pendingAudioStateFromOffscreen(state, previous = null, now = new Date()) {
  const source = state && typeof state === 'object' ? state : {};
  const numeric = Number(source.pendingUploads);
  const hasRemaining =
    source.remainingBySessionId !== undefined && source.remainingBySessionId !== null;
  const remainingBySessionId = hasRemaining
    ? cleanSessionCountMap(source.remainingBySessionId) || {}
    : null;
  const durableAudioCount = cleanNonNegativeInt(source.durableAudioCount);
  const memoryOnlyPendingCount = cleanNonNegativeInt(source.memoryOnlyPendingCount);
  const storageError = firstError([source.storageError]);
  const pendingSettlementCount = cleanNonNegativeInt(source.pendingSettlementCount);
  const unackedSettlementsBySessionId =
    source.unackedSettlementsBySessionId !== undefined &&
    source.unackedSettlementsBySessionId !== null
      ? cleanSessionCountMap(source.unackedSettlementsBySessionId) || {}
      : null;
  const unackedOperationIds = cleanStringList(source.unackedOperationIds);
  let count = Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0;
  if (count === 0 && remainingBySessionId) count = sumSessionCounts(remainingBySessionId);
  if (memoryOnlyPendingCount !== null && memoryOnlyPendingCount > count) {
    count = memoryOnlyPendingCount;
  }
  const prev = normalizePendingAudioSnapshot(previous);
  const updatedAt = toIso(now);
  const hasBackground =
    source.backgroundUploadsBySessionId !== undefined &&
    source.backgroundUploadsBySessionId !== null;
  const backgroundUploadsBySessionId = hasBackground
    ? cleanSessionCountMap(source.backgroundUploadsBySessionId) || {}
    : null;
  const extraDurableAndSettlement = {
    ...(durableAudioCount !== null ? { durableAudioCount } : {}),
    ...(memoryOnlyPendingCount !== null ? { memoryOnlyPendingCount } : {}),
    ...(pendingSettlementCount !== null && pendingSettlementCount > 0
      ? { pendingSettlementCount }
      : {}),
    ...(unackedSettlementsBySessionId && Object.keys(unackedSettlementsBySessionId).length > 0
      ? { unackedSettlementsBySessionId }
      : {}),
    ...(unackedOperationIds && unackedOperationIds.length > 0 ? { unackedOperationIds } : {})
  };
  if (count === 0) {
    return {
      count: 0,
      lastError: null,
      updatedAt,
      ...(remainingBySessionId ? { remainingBySessionId } : {}),
      ...(backgroundUploadsBySessionId ? { backgroundUploadsBySessionId } : {}),
      ...extraDurableAndSettlement
    };
  }
  let lastError = firstError([source.pendingError, source.lastPendingError]);
  if (!lastError && source.lastCompleted && typeof source.lastCompleted === 'object') {
    const completed = source.lastCompleted;
    lastError = firstError([completed.pendingError, completed.error]);
    if (!lastError && Array.isArray(completed.segments)) {
      for (const segment of completed.segments) {
        if (segment && segment.ok === false) {
          lastError = firstError([segment.error]);
          if (lastError) break;
        }
      }
    }
  }
  if (!lastError) lastError = prev.lastError;
  return normalizePendingAudioSnapshot({
    count,
    lastError,
    updatedAt,
    ...(remainingBySessionId ? { remainingBySessionId } : {}),
    ...(backgroundUploadsBySessionId ? { backgroundUploadsBySessionId } : {}),
    ...extraDurableAndSettlement,
    ...(memoryOnlyPendingCount !== null && memoryOnlyPendingCount > 0
      ? { storageError: storageError || prev.storageError || lastError }
      : {})
  });
}

export function pendingAudioStateFromRetry(result, previous = null, now = new Date()) {
  const prev = normalizePendingAudioSnapshot(previous);
  const source = result && typeof result === 'object' ? result : {};
  const updatedAt = toIso(now);
  if (source.ok === false) {
    return normalizePendingAudioSnapshot({
      count: prev.count,
      lastError: firstError([source.error, source.pendingError]) || prev.lastError,
      updatedAt,
      ...(prev.remainingBySessionId ? { remainingBySessionId: prev.remainingBySessionId } : {}),
      ...(prev.backgroundUploadsBySessionId
        ? { backgroundUploadsBySessionId: prev.backgroundUploadsBySessionId }
        : {}),
      ...(prev.durableAudioCount !== undefined ? { durableAudioCount: prev.durableAudioCount } : {}),
      ...(prev.memoryOnlyPendingCount !== undefined
        ? { memoryOnlyPendingCount: prev.memoryOnlyPendingCount }
        : {}),
      ...(prev.storageError ? { storageError: prev.storageError } : {}),
      ...(prev.pendingSettlementCount !== undefined
        ? { pendingSettlementCount: prev.pendingSettlementCount }
        : {}),
      ...(prev.unackedSettlementsBySessionId
        ? { unackedSettlementsBySessionId: prev.unackedSettlementsBySessionId }
        : {}),
      ...(prev.unackedOperationIds ? { unackedOperationIds: prev.unackedOperationIds } : {})
    });
  }
  const numeric = Number(source.pendingUploads);
  const hasRemaining =
    source.remainingBySessionId !== undefined && source.remainingBySessionId !== null;
  const remainingBySessionId = hasRemaining
    ? cleanSessionCountMap(source.remainingBySessionId) || {}
    : null;
  const durableAudioCount = cleanNonNegativeInt(source.durableAudioCount);
  const memoryOnlyPendingCount = cleanNonNegativeInt(source.memoryOnlyPendingCount);
  const storageError = firstError([source.storageError]);
  const pendingSettlementCount = cleanNonNegativeInt(source.pendingSettlementCount);
  const unackedSettlementsBySessionId =
    source.unackedSettlementsBySessionId !== undefined &&
    source.unackedSettlementsBySessionId !== null
      ? cleanSessionCountMap(source.unackedSettlementsBySessionId) || {}
      : null;
  const unackedOperationIds = cleanStringList(source.unackedOperationIds);
  let count = Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0;
  if (count === 0 && remainingBySessionId) count = sumSessionCounts(remainingBySessionId);
  if (memoryOnlyPendingCount !== null && memoryOnlyPendingCount > count) {
    count = memoryOnlyPendingCount;
  }
  const hasBackground =
    source.backgroundUploadsBySessionId !== undefined &&
    source.backgroundUploadsBySessionId !== null;
  const backgroundUploadsBySessionId = hasBackground
    ? cleanSessionCountMap(source.backgroundUploadsBySessionId) || {}
    : null;
  const lastError =
    count > 0 ? firstError([source.pendingError, source.error]) || prev.lastError : null;
  return normalizePendingAudioSnapshot({
    count,
    lastError,
    updatedAt,
    ...(remainingBySessionId ? { remainingBySessionId } : {}),
    ...(backgroundUploadsBySessionId ? { backgroundUploadsBySessionId } : {}),
    ...(durableAudioCount !== null ? { durableAudioCount } : {}),
    ...(memoryOnlyPendingCount !== null ? { memoryOnlyPendingCount } : {}),
    ...(memoryOnlyPendingCount !== null && memoryOnlyPendingCount > 0
      ? { storageError: storageError || prev.storageError || lastError }
      : {}),
    ...(pendingSettlementCount !== null && pendingSettlementCount > 0
      ? { pendingSettlementCount }
      : {}),
    ...(unackedSettlementsBySessionId && Object.keys(unackedSettlementsBySessionId).length > 0
      ? { unackedSettlementsBySessionId }
      : {}),
    ...(unackedOperationIds && unackedOperationIds.length > 0 ? { unackedOperationIds } : {})
  });
}

/**
 * P1-2: remaining failed audio segments for ONE lesson session. When offscreen
 * reports a per-session breakdown, never borrow the global count from another
 * lesson; only legacy snapshots without a breakdown fall back to the total.
 */
export function pendingAudioRemainingForSession(snapshot, sessionId) {
  const safe = normalizePendingAudioSnapshot(snapshot);
  const key = normalizePendingAudioSessionKey(sessionId);
  if (!key) return safe.count;
  if (safe.remainingBySessionId) return lookupSessionCount(safe.remainingBySessionId, key);
  return safe.count;
}

export function pendingAudioBackgroundForSession(snapshot, sessionId) {
  const safe = normalizePendingAudioSnapshot(snapshot);
  const key = normalizePendingAudioSessionKey(sessionId);
  if (!key) return 0;
  if (safe.backgroundUploadsBySessionId) {
    return lookupSessionCount(safe.backgroundUploadsBySessionId, key);
  }
  return 0;
}

export function pendingAudioUnackedForSession(snapshot, sessionId) {
  const safe = normalizePendingAudioSnapshot(snapshot);
  const key = normalizePendingAudioSessionKey(sessionId);
  if (!key) return Number(safe.pendingSettlementCount) || 0;
  if (safe.unackedSettlementsBySessionId) {
    return lookupSessionCount(safe.unackedSettlementsBySessionId, key);
  }
  return Number(safe.pendingSettlementCount) || 0;
}

export function pendingAudioHasSessionBreakdown(snapshot) {
  const safe = normalizePendingAudioSnapshot(snapshot);
  return !!safe.remainingBySessionId;
}

export function pendingAudioSummaryText(count, snapshot = null) {
  const safeSnapshot = snapshot ? normalizePendingAudioSnapshot(snapshot) : null;
  const memoryOnly = safeSnapshot ? Number(safeSnapshot.memoryOnlyPendingCount) || 0 : 0;
  if (memoryOnly > 0) {
    const durable = Number(safeSnapshot.durableAudioCount) || 0;
    return durable > 0
      ? `离线存储已满/写入失败：${memoryOnly} 段仅在内存（另 ${durable} 段已落盘）`
      : `离线存储已满/写入失败：${memoryOnly} 段录音仅在内存中`;
  }
  const numeric = Number(count);
  const safe = Number.isFinite(numeric) && numeric > 0 ? Math.floor(numeric) : 0;
  return `有 ${safe} 段录音尚未上传到 StudyDesk`;
}

export function pendingAudioDetailText(snapshot) {
  const safe = normalizePendingAudioSnapshot(snapshot);
  const memoryOnly = Number(safe.memoryOnlyPendingCount) || 0;
  if (memoryOnly > 0) {
    const reason = safe.storageError || safe.lastError;
    return reason
      ? `请勿关闭浏览器并点击重试（${reason}）`
      : '请勿关闭浏览器并点击重试，已停止继续累积新的离线分片。';
  }
  if (safe.count === 0) return '';
  if (safe.lastError) return `最近错误：${safe.lastError}`;
  return '点击「立即重传」会按原分片幂等补传，不会重复落卡。';
}
