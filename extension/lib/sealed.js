// Pure helpers for the persisted "recently sealed sessions" archive shared by
// the MV3 service worker and Popup. No chrome.* access lives here.

export const SEALED_ARCHIVE_MAX = 6;
export const SEALED_RECAP_WINDOW_MS = 30 * 60 * 1000;
export const SEALED_THUMB_MAX = 5;

export const SEALED_STATUS = Object.freeze({
  READY: 'ready',
  PENDING: 'pending',
  PROMOTED: 'promoted',
  FAILED: 'failed'
});

const VALID_STATUSES = new Set(Object.values(SEALED_STATUS));

function cleanString(value) {
  return typeof value === 'string' ? value : '';
}

function finiteNumberOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : null;
}

function finitePositiveSecondsOrNull(value) {
  if (value === null || value === undefined || value === '') return null;
  const numeric = Number(value);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  return Math.round(numeric * 100) / 100;
}

function cleanCardIds(value) {
  return Array.isArray(value) ? value.filter((item) => typeof item === 'string' && item) : [];
}

function cleanThumbs(value) {
  if (!Array.isArray(value)) return [];
  return value
    .filter((entry) => entry && typeof entry === 'object' && typeof entry.thumbUrl === 'string')
    .filter((entry) => entry.thumbUrl.length > 0)
    .filter((entry) => entry.thumbUrl.startsWith('data:image/'))
    .slice(-SEALED_THUMB_MAX)
    .map((entry) => ({
      cardId: cleanString(entry.cardId) || null,
      t: finiteNumberOrNull(entry.t),
      anchor: cleanString(entry.anchor) || null,
      thumbUrl: entry.thumbUrl,
      capturedAt: cleanString(entry.capturedAt) || null,
      seq: finiteNumberOrNull(entry.seq)
    }));
}

export function normalizeSealedSession(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const sessionId = Number(raw.sessionId);
  if (!Number.isFinite(sessionId)) return null;
  const audioCardIds = cleanCardIds(raw.audioCardIds);
  const cardIds = cleanCardIds(raw.cardIds);
  const archiveStatus = VALID_STATUSES.has(raw.archiveStatus)
    ? raw.archiveStatus
    : SEALED_STATUS.PENDING;
  return {
    sessionId,
    captureSessionId: cleanString(raw.captureSessionId),
    url: cleanString(raw.url),
    lessonUrl: cleanString(raw.lessonUrl),
    title: cleanString(raw.title),
    course: cleanString(raw.course) || cleanString(raw.title),
    lessonTitle: cleanString(raw.lessonTitle) || cleanString(raw.title),
    startedAt: cleanString(raw.startedAt) || null,
    stoppedAt: cleanString(raw.stoppedAt) || null,
    sealedAt: cleanString(raw.sealedAt) || cleanString(raw.stoppedAt) || null,
    lastCaptureAt: cleanString(raw.lastCaptureAt) || null,
    capturedFrames: Math.max(0, Math.floor(Number(raw.capturedFrames) || 0)),
    skippedDuplicates: Math.max(0, Math.floor(Number(raw.skippedDuplicates) || 0)),
    failedFrames: Math.max(0, Math.floor(Number(raw.failedFrames) || 0)),
    pendingFrameUploads: Math.max(0, Math.floor(Number(raw.pendingFrameUploads) || 0)),
    pendingFrameCount: Math.max(0, Math.floor(Number(raw.pendingFrameCount) || 0)),
    withAudio: raw.withAudio === true,
    videoDurationSeconds: finitePositiveSecondsOrNull(
      raw.videoDurationSeconds ?? raw.durationSeconds ?? raw.lastDurationSeconds
    ),
    audioPending: raw.audioPending === true,
    audioCardId: cleanString(raw.audioCardId) || null,
    audioCardIds,
    audioAnchor: cleanString(raw.audioAnchor) || null,
    audioDurationMs: finiteNumberOrNull(raw.audioDurationMs),
    audioError: cleanString(raw.audioError) || null,
    cardIds: cardIds.length > 0 ? cardIds : [...audioCardIds],
    recentThumbs: cleanThumbs(raw.recentThumbs),
    archiveStatus,
    archiveError: cleanString(raw.archiveError) || null,
    archiveTaskId: cleanString(raw.archiveTaskId) || null,
    archiveTaskTitle: cleanString(raw.archiveTaskTitle) || null,
    archiveExtraTaskIds: cleanCardIds(raw.archiveExtraTaskIds),
    archivedAt: cleanString(raw.archivedAt) || null,
    archiveAttemptedAt: cleanString(raw.archiveAttemptedAt) || null,
    unreconciledFrameCount: Math.max(0, Math.floor(Number(raw.unreconciledFrameCount) || 0)),
    unreconciledAudioCount: Math.max(0, Math.floor(Number(raw.unreconciledAudioCount) || 0))
  };
}

function sealedTimestampMs(entry) {
  const raw = entry && (entry.sealedAt || entry.stoppedAt || entry.startedAt || '');
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : 0;
}

function sealedSessionOrder(a, b) {
  const byTime = sealedTimestampMs(a) - sealedTimestampMs(b);
  if (byTime !== 0) return byTime;
  const left = Number(a && a.sessionId);
  const right = Number(b && b.sessionId);
  const leftId = Number.isFinite(left) ? left : 0;
  const rightId = Number.isFinite(right) ? right : 0;
  if (leftId !== rightId) return leftId - rightId;
  return String(a && a.sessionId).localeCompare(String(b && b.sessionId));
}

/**
 * P2-1: keep the capped archive deterministic and idempotent.
 * - Unpromoted sessions (and sessions with an explicit reconciliation gap) are
 *   protected so a failed archive can never be rotated out by `syncSealedArchive`.
 * - Everything else is trimmed newest-last; repeated syncs over the same
 *   candidate set always produce the exact same list.
 */
export function capSealedArchive(entries, max = SEALED_ARCHIVE_MAX) {
  const limit = Math.max(1, Math.floor(Number(max) || SEALED_ARCHIVE_MAX));
  const deduped = [];
  const indexBySession = new Map();
  for (const item of Array.isArray(entries) ? entries : []) {
    const normalized = normalizeSealedSession(item);
    if (!normalized) continue;
    const key = String(normalized.sessionId);
    if (indexBySession.has(key)) deduped[indexBySession.get(key)] = normalized;
    else {
      indexBySession.set(key, deduped.length);
      deduped.push(normalized);
    }
  }
  deduped.sort(sealedSessionOrder);
  if (deduped.length <= limit) return deduped;
  const protectedEntries = deduped.filter(
    (entry) => entry.archiveStatus !== SEALED_STATUS.PROMOTED || entry.unreconciledFrameCount > 0
  );
  const promotedEntries = deduped.filter(
    (entry) => entry.archiveStatus === SEALED_STATUS.PROMOTED && entry.unreconciledFrameCount <= 0
  );
  const kept = protectedEntries.slice(-limit);
  for (let index = promotedEntries.length - 1; index >= 0 && kept.length < limit; index -= 1) {
    kept.push(promotedEntries[index]);
  }
  kept.sort(sealedSessionOrder);
  return kept;
}

export function normalizeSealedArchive(raw) {
  return capSealedArchive(raw);
}

export function buildSealedArchiveEntry(session, options = {}) {
  if (!session || typeof session !== 'object') return null;
  const archiveStatus = VALID_STATUSES.has(options.archiveStatus)
    ? options.archiveStatus
    : SEALED_STATUS.PENDING;
  return normalizeSealedSession({
    ...session,
    sealedAt: options.sealedAt || session.sealedAt || session.stoppedAt || null,
    archiveStatus,
    archiveError: options.archiveError ?? null,
    archiveTaskId: options.archiveTaskId ?? null,
    archiveTaskTitle: options.archiveTaskTitle ?? null,
    archiveExtraTaskIds:
      options.archiveExtraTaskIds !== undefined
        ? options.archiveExtraTaskIds
        : session.archiveExtraTaskIds || [],
    archivedAt: options.archivedAt ?? null,
    archiveAttemptedAt: options.archiveAttemptedAt ?? null
  });
}

export function mergeSealedArchive(list, entry) {
  const normalized = normalizeSealedSession(entry);
  const out = normalizeSealedArchive(list);
  if (!normalized) return out;
  const index = out.findIndex((item) => item.sessionId === normalized.sessionId);
  if (index >= 0) {
    const existing = out[index];
    out[index] = {
      ...normalized,
      archiveStatus:
        normalized.archiveStatus === SEALED_STATUS.PENDING &&
        existing.archiveStatus === SEALED_STATUS.PROMOTED
          ? existing.archiveStatus
          : normalized.archiveStatus,
      archiveExtraTaskIds:
        normalized.archiveExtraTaskIds.length > 0
          ? normalized.archiveExtraTaskIds
          : existing.archiveExtraTaskIds,
      unreconciledFrameCount: Math.max(
        normalized.unreconciledFrameCount,
        existing.unreconciledFrameCount
      ),
      unreconciledAudioCount: Math.max(
        normalized.unreconciledAudioCount,
        existing.unreconciledAudioCount
      )
    };
  } else {
    out.push(normalized);
  }
  return capSealedArchive(out);
}

export function updateSealedArchive(list, sessionIds, patch) {
  const targets = new Set(
    (Array.isArray(sessionIds) ? sessionIds : [sessionIds])
      .map((value) => Number(value))
      .filter((value) => Number.isFinite(value))
  );
  if (targets.size === 0) return normalizeSealedArchive(list);
  let changed = false;
  const existing = normalizeSealedArchive(list);
  const next = existing.map((entry) => {
    if (!targets.has(entry.sessionId)) return entry;
    const merged = normalizeSealedSession({ ...entry, ...patch });
    if (!merged) return entry;
    if (JSON.stringify(merged) !== JSON.stringify(entry)) changed = true;
    return merged;
  });
  return changed ? next : existing;
}

export function syncSealedArchive(list, sources, options = {}) {
  const existing = normalizeSealedArchive(list);
  const bySession = new Map(existing.map((entry) => [String(entry.sessionId), entry]));
  let changed = false;
  for (const source of Array.isArray(sources) ? sources : []) {
    const snapshot = buildSealedArchiveEntry(source, {});
    if (!snapshot) continue;
    const key = String(snapshot.sessionId);
    const current = bySession.get(key);
    if (!current) {
      if (options.addMissing === false) continue;
      const created = buildSealedArchiveEntry(source, {
        archiveStatus: options.defaultStatus || SEALED_STATUS.PENDING
      });
      if (!created) continue;
      bySession.set(key, created);
      changed = true;
      continue;
    }
    const merged = buildSealedArchiveEntry(source, {
      archiveStatus: current.archiveStatus,
      archiveError: current.archiveError,
      archiveTaskId: current.archiveTaskId,
      archiveTaskTitle: current.archiveTaskTitle,
      archiveExtraTaskIds: current.archiveExtraTaskIds,
      archivedAt: current.archivedAt,
      archiveAttemptedAt: current.archiveAttemptedAt,
      sealedAt: current.sealedAt
    });
    if (!merged) continue;
    const preserved = {
      ...merged,
      unreconciledFrameCount: Math.max(
        merged.unreconciledFrameCount,
        current.unreconciledFrameCount
      ),
      unreconciledAudioCount: Math.max(
        merged.unreconciledAudioCount,
        current.unreconciledAudioCount
      )
    };
    if (JSON.stringify(preserved) !== JSON.stringify(current)) {
      bySession.set(key, preserved);
      changed = true;
    }
  }
  if (!changed) return { list: existing, changed: false };
  const next = capSealedArchive([...bySession.values()]);
  const identical = JSON.stringify(next) === JSON.stringify(existing);
  return { list: next, changed: !identical };
}

export function latestSealedSession(auto) {
  const list = auto && Array.isArray(auto.sealedSessions) ? auto.sealedSessions : [];
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const entry = list[index];
    if (entry && typeof entry === 'object') return entry;
  }
  return null;
}

const PENDING_ARCHIVE_STATUSES = new Set([
  SEALED_STATUS.FAILED,
  SEALED_STATUS.PENDING,
  SEALED_STATUS.READY
]);

/**
 * P2-2: Popup recaps prioritize sessions that still need a manual/automatic
 * re-submit. When everything is already promoted, fall back to the newest
 * session that should still be visible in the recap window.
 */
export function selectSealedRecap(auto, now = Date.now()) {
  const raw = auto && Array.isArray(auto.sealedSessions) ? auto.sealedSessions : [];
  const visible = [];
  for (const item of raw) {
    const entry = normalizeSealedSession(item);
    if (entry && shouldShowSealedRecap(auto, entry, now)) visible.push(entry);
  }
  if (visible.length === 0) return { entry: null, pendingCount: 0, pendingEntries: [] };
  visible.sort(sealedSessionOrder);
  // P1/P2 (round 2 #11 + round 4): actionable, material-backed todo
  // (failed/pending/ready) strictly beats a promoted-with-gap or pure-gap
  // entry whose retry button is hidden or would submit an empty session.
  const pendingEntries = visible.filter(
    (entry) => PENDING_ARCHIVE_STATUSES.has(entry.archiveStatus) && hasPromotableMaterial(entry)
  );
  if (pendingEntries.length > 0) {
    return {
      entry: pendingEntries[pendingEntries.length - 1],
      pendingCount: pendingEntries.length,
      pendingEntries
    };
  }
  const promotedWithMaterial = visible.filter(
    (entry) =>
      entry.archiveStatus === SEALED_STATUS.PROMOTED &&
      hasPromotableMaterial(entry) &&
      entry.unreconciledFrameCount > 0
  );
  if (promotedWithMaterial.length > 0) {
    return {
      entry: promotedWithMaterial[promotedWithMaterial.length - 1],
      pendingCount: 0,
      pendingEntries: []
    };
  }
  const gapEntries = visible.filter((entry) => entry.unreconciledFrameCount > 0);
  if (gapEntries.length > 0) {
    return {
      entry: gapEntries[gapEntries.length - 1],
      pendingCount: 0,
      pendingEntries: []
    };
  }
  return { entry: visible[visible.length - 1], pendingCount: 0, pendingEntries: [] };
}

export function sealedPendingRecapSuffix(pendingCount) {
  const count = Math.max(0, Math.floor(Number(pendingCount) || 0));
  if (count <= 1) return '';
  return `另有 ${count - 1} 节待补交`;
}

export function sealedUnreconciledNote(entry) {
  const count = Math.max(0, Math.floor(Number(entry && entry.unreconciledFrameCount) || 0));
  if (count <= 0) return '';
  return `有 ${count} 帧在重启中断期间未确认，可能已在 StudyDesk 本地库中`;
}

export function sealedArchiveStatusLabel(entry) {
  if (!entry || typeof entry !== 'object') return '';
  if (entry.archiveStatus === SEALED_STATUS.PROMOTED) return '已入待蒸馏';
  if (entry.archiveStatus === SEALED_STATUS.FAILED) return '入池失败 · 点击重试';
  if (entry.archiveStatus === SEALED_STATUS.READY) return '已封口 · 待入池';
  return '等待素材结清后自动入池';
}

export function sealedPromoteButtonLabel(entry) {
  if (!entry || typeof entry !== 'object') return '入待蒸馏';
  if (entry.archiveStatus === SEALED_STATUS.FAILED) return '重试入池';
  if (entry.archiveStatus === SEALED_STATUS.PENDING) return '立即补交';
  if (entry.archiveStatus === SEALED_STATUS.READY) return '入待蒸馏';
  return '已入待蒸馏';
}

/**
 * P1 (round 4): a session is only a real re-submit target when it still has
 * submittable material. A pure gap entry (first-frame loss: no frames, no
 * cards) is informational only and must not steal the recap button from an
 * older failed lesson that actually has cardIds.
 */
export function hasPromotableMaterial(entry) {
  if (!entry || typeof entry !== 'object') return false;
  return (
    (Number(entry.capturedFrames) || 0) > 0 ||
    cleanCardIds(entry.cardIds).length > 0 ||
    cleanCardIds(entry.audioCardIds).length > 0 ||
    Boolean(entry.audioCardId)
  );
}

export function sealedRecapMeta(entry) {
  if (!entry || typeof entry !== 'object') return '';
  const frames = Math.max(0, Number(entry.capturedFrames) || 0);
  const skipped = Math.max(0, Number(entry.skippedDuplicates) || 0);
  const audioMs = finiteNumberOrNull(entry.audioDurationMs);
  const parts = [`已抓 ${frames} 帧`];
  if (skipped > 0) parts.push(`跳过 ${skipped} 静帧`);
  if (entry.withAudio === true && audioMs !== null) {
    const totalSeconds = Math.max(0, Math.floor(audioMs / 1000));
    const minutes = String(Math.floor(totalSeconds / 60)).padStart(2, '0');
    const seconds = String(totalSeconds % 60).padStart(2, '0');
    parts.push(`录音 ${minutes}:${seconds}`);
  }
  return parts.join(' · ');
}

export function shouldShowSealedRecap(auto, entry, now = Date.now()) {
  if (!auto || !entry || typeof entry !== 'object') return false;
  const frames = Math.max(0, Number(entry.capturedFrames) || 0);
  const cardIds = cleanCardIds(entry.cardIds);
  const unreconciled = Math.max(0, Number(entry.unreconciledFrameCount) || 0);
  // P1 (round 2 #6): a first-frame-only loss (no frames/cards, but an explicit
  // reconciliation gap) must remain visible in the archive recap.
  if (frames === 0 && cardIds.length === 0 && unreconciled === 0) return false;
  if (unreconciled > 0) return true;
  if (entry.archiveStatus !== SEALED_STATUS.PROMOTED) return true;
  const currentFrames = Math.max(0, Number(auto.capturedFrames) || 0);
  if (auto.active === true && currentFrames === 0) return true;
  const at = Date.parse(entry.archivedAt || entry.stoppedAt || entry.sealedAt || '');
  return Number.isFinite(at) && now - at >= -60_000 && now - at <= SEALED_RECAP_WINDOW_MS;
}
