// P1-5 / P1-4 / P1-3: pure status helpers shared by background, offscreen and
// popup so "recording", "local playback restored" and "offscreen idle" are
// reported from the REAL recorder / AudioContext / pending-queue states.

export function nonEmptyString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : '';
}

/**
 * P1-5: "本地回放" must reflect the live AudioContext state. A failed
 * resume() or a still-suspended context is reported honestly, never as
 * "已恢复".
 */
export function monitorPlaybackStatus(monitor) {
  if (!monitor || typeof monitor !== 'object' || monitor.enabled === false) {
    return {
      state: 'unavailable',
      restored: false,
      label: monitor && monitor.error ? `本地回放未启用：${monitor.error}` : '本地回放未启用'
    };
  }
  const state = typeof monitor.state === 'string' ? monitor.state : 'unknown';
  if (state === 'running') {
    return { state: 'running', restored: true, label: '本地回放已恢复' };
  }
  if (state === 'suspended') {
    return { state: 'suspended', restored: false, label: '本地回放未恢复（监听仍被挂起）' };
  }
  if (state === 'closed') {
    return { state: 'closed', restored: false, label: '本地回放已关闭' };
  }
  return { state: 'unknown', restored: false, label: '本地回放状态未知' };
}

/**
 * P1-5: "录制中" requires BOTH a recording MediaRecorder and a live audio
 * track. A stopped recorder or ended track never keeps a fake "录音中" state.
 */
export function recordingActivityStatus(view) {
  const source = view && typeof view === 'object' ? view : {};
  const recorderState =
    typeof source.recorderState === 'string' ? source.recorderState : 'inactive';
  const trackReadyState =
    typeof source.trackReadyState === 'string' ? source.trackReadyState : 'live';
  if (source.finishing === true) {
    return { state: 'stopping', recording: false, label: '正在收尾上传' };
  }
  if (source.interruptedAt || source.restartError) {
    return { state: 'interrupted', recording: false, label: '录音已中断' };
  }
  if (recorderState === 'recording' && trackReadyState === 'live') {
    return { state: 'recording', recording: true, label: '录音中' };
  }
  if (recorderState === 'paused') {
    return { state: 'paused', recording: false, label: '录音已暂停' };
  }
  return { state: 'stopped', recording: false, label: '录音未运行' };
}

/** P1-5: only a confirmed business receipt with a real cardId releases a blob. */
export function hasValidUploadReceipt(upload) {
  if (!upload || typeof upload !== 'object') return false;
  if (upload.ok !== true) return false;
  return nonEmptyString(upload.cardId).length > 0;
}

/**
 * P1-4: an offscreen document may only be closed when its STATE is an
 * explicit idle answer. Timeouts / missing STATE / any recorder, upload or
 * durable backlog keep the document alive ("状态未知" never destroys audio).
 */
export function offscreenIdleDecision(state, options = {}) {
  if (options.timedOut === true) return 'keep';
  if (!state || typeof state !== 'object' || state.ok !== true) return 'keep';
  if (state.active || state.starting) return 'keep';
  if (Number(state.pendingUploads) > 0) return 'keep';
  if (Number(state.backgroundUploads) > 0) return 'keep';
  if (Number(state.durableAudioCount) > 0) return 'keep';
  if (Number(state.memoryOnlyPendingCount) > 0) return 'keep';
  if (Number(state.pendingSettlementCount) > 0) return 'keep';
  if (state.recorderState && state.recorderState !== 'inactive') return 'keep';
  return 'close';
}

/**
 * P1-3: restore the SW's recording context after a service-worker restart.
 * The checkpoint must match the authoritative offscreen active recorder on
 * ownerId + tabId + sessionId (when those are present). When the clock
 * baseline is missing the caller must mark time as explicitly unknown.
 */
export function restoreRecordingContext(checkpoint, offscreenState) {
  const source = checkpoint && typeof checkpoint === 'object' ? checkpoint : null;
  const active =
    offscreenState && typeof offscreenState === 'object' && offscreenState.active
      ? offscreenState.active
      : null;
  if (!source || !active) {
    return { ok: false, reason: 'no_active_recorder', context: null, clockUnknown: true };
  }
  const ownerId = nonEmptyString(source.ownerId);
  const activeOwnerId = nonEmptyString(active.ownerId);
  if (!ownerId || ownerId !== activeOwnerId) {
    return { ok: false, reason: 'owner_mismatch', context: null, clockUnknown: true };
  }
  const tabId = Number(source.tabId);
  const activeTabId = Number(active.tabId);
  if (Number.isFinite(tabId) && tabId > 0 && Number.isFinite(activeTabId) && activeTabId > 0 && tabId !== activeTabId) {
    return { ok: false, reason: 'tab_mismatch', context: null, clockUnknown: true };
  }
  const sessionId = nonEmptyString(source.sessionId);
  const activeSessionId = nonEmptyString(active.sessionId);
  if (sessionId && activeSessionId && sessionId !== activeSessionId) {
    return { ok: false, reason: 'session_mismatch', context: null, clockUnknown: true };
  }
  if (sessionId && !activeSessionId) {
    return { ok: false, reason: 'session_missing', context: null, clockUnknown: true };
  }
  const operationId = nonEmptyString(source.operationId);
  const activeOperationId = nonEmptyString(active.operationId);
  if (operationId && activeOperationId && operationId !== activeOperationId) {
    return { ok: false, reason: 'operation_mismatch', context: null, clockUnknown: true };
  }
  const startedAtMs = Number(source.startedAtMs);
  const segmentStartedAtMs = Number(source.segmentStartedAtMs);
  const clockUnknown = !(
    Number.isFinite(segmentStartedAtMs) &&
    segmentStartedAtMs > 0 &&
    Number.isFinite(startedAtMs) &&
    startedAtMs > 0
  );
  return {
    ok: true,
    reason: null,
    clockUnknown,
    context: {
      label: nonEmptyString(source.label) || nonEmptyString(active.label),
      ownerId,
      tabId: Number.isFinite(activeTabId) && activeTabId > 0 ? activeTabId : tabId,
      operationId: operationId || activeOperationId || '',
      sessionId: sessionId || activeSessionId || '',
      startedAtMs: Number.isFinite(startedAtMs) && startedAtMs > 0 ? startedAtMs : null,
      segmentStartedAtMs:
        Number.isFinite(segmentStartedAtMs) && segmentStartedAtMs > 0 ? segmentStartedAtMs : null,
      videoStartSeconds:
        typeof source.videoStartSeconds === 'number' && Number.isFinite(source.videoStartSeconds)
          ? source.videoStartSeconds
          : null,
      playbackRate:
        typeof source.playbackRate === 'number' && Number.isFinite(source.playbackRate)
          ? source.playbackRate
          : null,
      lessonUrl: nonEmptyString(source.lessonUrl),
      autoTrack: source.autoTrack === true
    }
  };
}
