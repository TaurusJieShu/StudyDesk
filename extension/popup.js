import {
  clampAutoIntervalSeconds,
  loadSettings,
  normalizeReceiverOrigin,
  saveSettings,
  validateReceiverUrl
} from './lib/settings.js';
import { apiRequest, checkHealth, describeApiError, probeConnection } from './lib/api.js';
import {
  monitorPlaybackStatus,
  recordingActivityStatus
} from './lib/recorderStatus.js';
import {
  normalizePendingAudioSnapshot,
  pendingAudioDetailText,
  pendingAudioSummaryText
} from './lib/pendingAudio.js';
import { extractLessonMeta } from './lib/lessonMeta.js';
import { FRAME_PREVIEW_MAX } from './lib/frameDiff.js';
import {
  latestSealedSession,
  sealedArchiveStatusLabel,
  sealedPendingRecapSuffix,
  sealedPromoteButtonLabel,
  sealedRecapMeta,
  sealedUnreconciledNote,
  hasPromotableMaterial,
  selectSealedRecap
} from './lib/sealed.js';

const state = {
  settings: {
    receiverUrl: 'http://127.0.0.1:47821',
    token: '',
    syncAudioWithDistill: true,
    smartFrameDedup: true,
    autoPromoteOnStop: true,
    dedupSensitivity: 'medium',
    autoIntervalSeconds: 6
  },
  tab: null,
  pageInfo: null,
  recording: { active: null, last: null },
  pendingAudioSegments: { count: 0, lastError: null, updatedAt: null },
  auto: null,
  lastRegionPreview: null,
  previewKey: null,
  health: { state: 'unknown', detail: '' },
  configTouched: false,
  busy: {
    health: false,
    page: false,
    record: false,
    auto: false,
    promote: false,
    cookies: false,
    retryPending: false,
    settings: false
  }
};

const $ = (id) => document.getElementById(id);

function setText(id, text) {
  const element = $(id);
  if (element) element.textContent = text;
}

function showStatus(id, text, tone) {
  const element = $(id);
  if (!element) return;
  if (!text) {
    element.hidden = true;
    element.textContent = '';
    return;
  }
  element.hidden = false;
  element.textContent = text;
  element.dataset.tone = tone || 'info';
}

function setLastAction(text, tone = 'info') {
  const element = $('lastAction');
  if (!element) return;
  element.textContent = text;
  element.title = text;
  element.dataset.tone = tone;
}

function formatClock(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const minutes = String(Math.floor(total / 60)).padStart(2, '0');
  const seconds = String(total % 60).padStart(2, '0');
  return `${minutes}:${seconds}`;
}

function formatVideoStamp(seconds) {
  if (!Number.isFinite(seconds)) return '--:--';
  return formatClock(seconds * 1000);
}

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(1)} KB`;
  return `${(value / 1024 / 1024).toFixed(2)} MB`;
}

function formatTime(seconds) {
  const total = Math.max(0, Math.floor(Number(seconds) || 0));
  const minutes = Math.floor(total / 60);
  const secs = String(total % 60).padStart(2, '0');
  return `${minutes}:${secs}`;
}

function transportLabel(transport) {
  if (transport === 'websocket') return 'WS 二进制分片';
  if (transport === 'binary') return 'HTTP 二进制';
  return transport || '未知通道';
}

function captureErrorHint(error) {
  const text = (error && error.message) || String(error || '');
  if (/activeTab|invoked/i.test(text)) {
    return '当前标签页还没有扩展授权：先切回视频页、再点一次扩展图标后重试';
  }
  if (/chrome pages|cannot be captured/i.test(text)) {
    return 'Chrome 内置页面无法录音，请切到网页';
  }
  return text;
}

async function sendBg(message) {
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (error) {
    return { ok: false, error: (error && error.message) || String(error) };
  }
}

function syncConfigToggleAria() {
  const drawer = $('configDrawer');
  const expanded = drawer ? !drawer.hidden : false;
  for (const id of ['settingsToggleBtn', 'connBadge']) {
    const element = $(id);
    if (element) element.setAttribute('aria-expanded', String(expanded));
  }
}

function toggleConfigDrawer() {
  const drawer = $('configDrawer');
  if (!drawer) return;
  state.configTouched = true;
  drawer.hidden = !drawer.hidden;
  syncConfigToggleAria();
}

function applyConfigAutoCollapse() {
  const drawer = $('configDrawer');
  if (!drawer) return;
  if (!state.configTouched && state.health.state !== 'unknown') {
    drawer.hidden = state.health.state === 'ready';
  }
  syncConfigToggleAria();
}

function renderHealth() {
  const badge = $('connBadge');
  if (badge) badge.dataset.state = state.health.state;
  const offlineGuide = $('connOfflineGuide');
  if (offlineGuide) offlineGuide.hidden = state.health.state !== 'offline';
  const labels = {
    ready: '已连接',
    unauthorized: '令牌无效',
    forbidden: '来源被拒',
    'no-token': '待填令牌',
    offline: '未连接',
    version_mismatch: '版本不匹配',
    degraded: '业务接口异常',
    unknown: '探测中'
  };
  setText('connBadgeText', labels[state.health.state] || '探测中');
  setText('retryConnLabel', state.busy.health ? '正在检测…' : '重试连接');
  if (offlineGuide) {
    const guideText = offlineGuide.querySelector('.offline-guide-text');
    if (guideText) {
      const target = (state.settings && state.settings.receiverUrl) || '';
      guideText.textContent = target
        ? `请先启动 StudyDesk（当前目标：${target}），再到「设置 → 外部连接」复制当前地址和令牌后保存并重试`
        : '请启动 StudyDesk → 设置 → 外部连接，复制当前地址和令牌后保存并重试';
    }
  }
  const detail = $('connDetail');
  if (detail) {
    detail.textContent = state.health.detail || '';
    detail.dataset.tone =
      state.health.state === 'ready'
        ? 'ok'
        : state.health.state === 'offline' ||
            state.health.state === 'unauthorized' ||
            state.health.state === 'forbidden'
          ? 'error'
          : 'warn';
  }
  applyConfigAutoCollapse();
}

function renderPendingAudio() {
  const bar = $('pendingAudioBar');
  const button = $('retryPendingBtn');
  if (!bar || !button) return;
  const snapshot = normalizePendingAudioSnapshot(state.pendingAudioSegments);
  if (snapshot.count <= 0) {
    bar.hidden = true;
    delete bar.dataset.severity;
    return;
  }
  bar.hidden = false;
  if (Number(snapshot.memoryOnlyPendingCount) > 0) {
    bar.dataset.severity = 'danger';
  } else {
    delete bar.dataset.severity;
  }
  setText('pendingAudioTitle', pendingAudioSummaryText(snapshot.count, snapshot));
  setText('pendingAudioDetail', pendingAudioDetailText(snapshot));
  button.disabled = !!state.busy.retryPending;
  setText('retryPendingLabel', state.busy.retryPending ? '正在重传…' : '立即重传');
}

function hostOf(rawUrl) {
  try {
    const parsed = new URL(rawUrl || '');
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.hostname.replace(/^www\./i, '');
  } catch {
    return '';
  }
}

function cleanPageTitle(info, tab) {
  const rawTitle =
    (info && (info.rawTitle || info.title)) || (tab && tab.title) || (info && info.title) || '';
  const url = (info && info.url) || (tab && tab.url) || '';
  try {
    const meta = extractLessonMeta({
      url,
      title: rawTitle,
      hints: (info && info.lessonHints) || {}
    });
    if (meta && meta.title) return meta.title;
  } catch {
    /* fall through to the raw title */
  }
  return rawTitle || '（无标题页面）';
}

function captionText(info) {
  const summary = info && info.captionSummary;
  if (!summary) return '未抓取';
  if (summary.status === 'ok') return `${summary.count} 条`;
  if (summary.status === 'blocked_login') return '需登录';
  return '未发现';
}

function renderPage() {
  const info = state.pageInfo;
  const tab = state.tab;
  if (!info && !tab) {
    setText('pageName', '没有活动标签页');
    setText('pageChip', '不可用');
    setText('videoState', '请先打开 http/https 视频页面');
    setText('pageHost', '');
    return;
  }
  const title = cleanPageTitle(info, tab);
  const nameEl = $('pageName');
  if (nameEl) {
    nameEl.textContent = title;
    nameEl.title = title;
  }
  const pageUrl = (info && info.url) || (tab && tab.url) || '';
  setText('pageHost', hostOf(pageUrl));
  const chip = $('pageChip');
  if (chip) {
    if (info && !info.injectable) {
      chip.textContent = '受限页面';
      chip.dataset.tone = 'warn';
    } else if (info && info.hasVideo) {
      chip.textContent = '已识别视频';
      chip.dataset.tone = 'ok';
    } else if (info && info.hasEmbeddedPlayer) {
      chip.textContent = '已识别嵌入播放器';
      chip.dataset.tone = 'ok';
    } else if (info) {
      chip.textContent = '普通网页';
      chip.dataset.tone = '';
    }
  }
  if (!info) {
    setText('videoState', '正在读取页面信息…');
    return;
  }
  if (!info.injectable) {
    setText('videoState', '受限页面 · 请在 http/https 视频网页使用');
    return;
  }
  if (info.hasVideo) {
    const rate = `${Number(info.playbackRate) || 1}x`;
    const duration = Number.isFinite(info.duration) ? formatTime(info.duration) : '—';
    const paused = info.paused ? ' · 已暂停' : '';
    setText(
      'videoState',
      `${formatTime(info.t)} / ${duration} · ${rate}${paused} · 字幕 ${captionText(info)}`
    );
    return;
  }
  if (info.hasEmbeddedPlayer) {
    setText('videoState', '已识别嵌入播放器 · 按整页可见区继续截帧');
    return;
  }
  setText('videoState', '未检测到视频播放器 · 可框选或高亮');
}

function normalizeRecordingLast(last) {
  if (!last) return null;
  if (last.upload) {
    return {
      ok: !!last.ok,
      label: last.label || null,
      anchor: last.upload.anchor || null,
      durationMs: last.durationMs,
      blobBytes: last.blobBytes,
      transport: last.upload.transport,
      error: last.error || (last.upload && last.upload.error) || null
    };
  }
  return last;
}

function recordingElapsedMs(active) {
  if (!active) return 0;
  if (Number.isFinite(active.elapsedMs) && active.elapsedMs > 0) return active.elapsedMs;
  if (active.startedAt) {
    const started = Date.parse(active.startedAt);
    if (Number.isFinite(started)) return Math.max(0, Date.now() - started);
  }
  return 0;
}

function renderRecording() {
  const button = $('recordBtn');
  if (!button) return;
  const active = state.recording.active;
  const last = normalizeRecordingLast(state.recording.last);
  button.disabled = !!state.busy.record;
  if (active) {
    button.dataset.active = 'true';
    const elapsed = recordingElapsedMs(active);
    setText('recordTitle', state.busy.record ? '正在停止…' : `停止录音 ${formatClock(elapsed)}`);
    const activity = recordingActivityStatus({
      recorderState: active.recorderState,
      trackReadyState: active.trackReadyState,
      interruptedAt: active.interruptedAt,
      restartError: active.restartError,
      finishing: active.uploading === true
    });
    const playback =
      active.playback && typeof active.playback === 'object'
        ? active.playback
        : monitorPlaybackStatus(active.monitor);
    showStatus(
      'recordStatus',
      `${activity.label} ${formatClock(elapsed)} · ${formatBytes(active.bytesSoFar || 0)} · ${playback.label}`,
      activity.recording ? 'rec' : 'warn'
    );
    return;
  }
  button.dataset.active = 'false';
  setText('recordTitle', state.busy.record ? '正在启动录音…' : '单独录音');
  if (state.busy.record) {
    showStatus('recordStatus', '正在处理录音请求…', 'info');
    return;
  }
  if (last) {
    const manual = typeof last.label !== 'string' || !last.label.startsWith('distill-audio-');
    if (!manual) {
      showStatus('recordStatus', '', 'info');
      return;
    }
    if (last.ok) {
      showStatus(
        'recordStatus',
        `上次录音已落卡${last.anchor ? ` · ${last.anchor}` : ''} · ${formatClock(last.durationMs || 0)} · ${formatBytes(last.blobBytes)} · ${transportLabel(last.transport)}`,
        'ok'
      );
    } else {
      showStatus('recordStatus', `上次录音未完成：${last.error || '未知错误'}`, 'error');
    }
    return;
  }
  showStatus('recordStatus', '', 'info');
}

function audioElapsedMs(auto) {
  if (state.recording.active) return recordingElapsedMs(state.recording.active);
  if (auto && Number.isFinite(auto.audioDurationMs)) return auto.audioDurationMs;
  return null;
}

function distillSubtitle(settings) {
  const parts = [settings.smartFrameDedup !== false ? '画面变化自动截帧' : '定时自动截帧'];
  if (settings.syncAudioWithDistill !== false) parts.push('同步录音');
  const tail = settings.autoPromoteOnStop !== false ? '停止后自动入待蒸馏' : '停止后手动生成待蒸馏';
  return `${parts.join(' + ')} · ${tail}`;
}

function previewEntries() {
  const validThumb = (entry) =>
    !!entry && typeof entry.thumbUrl === 'string' && entry.thumbUrl.startsWith('data:image/');
  const autoThumbs =
    state.auto && Array.isArray(state.auto.recentThumbs)
      ? state.auto.recentThumbs.filter(validThumb)
      : [];
  const autoAt = autoThumbs.length
    ? Date.parse(autoThumbs[autoThumbs.length - 1].capturedAt || '') || 0
    : 0;
  const region = validThumb(state.lastRegionPreview) ? state.lastRegionPreview : null;
  const regionAt = region && region.thumbUrl ? Date.parse(region.capturedAt || '') || 0 : 0;
  if (region && region.thumbUrl && regionAt > autoAt) {
    return { kind: 'region', thumbs: [region] };
  }
  if (autoThumbs.length) return { kind: 'auto', thumbs: autoThumbs.slice(-FRAME_PREVIEW_MAX) };
  return { kind: 'none', thumbs: [] };
}

function renderPreview() {
  const grid = $('previewGrid');
  const guide = $('previewGuide');
  if (!grid || !guide) return;
  renderSealed();
  const { kind, thumbs } = previewEntries();
  const auto = state.auto;
  const active = !!(auto && auto.active);
  const frames = Number(auto && auto.capturedFrames) || 0;
  const audioMs = audioElapsedMs(auto);
  const withAudio = !!(auto && auto.withAudio);
  const audioText = withAudio && audioMs != null ? ` · 录音 ${formatClock(audioMs)}` : '';
  const previewKey = `${kind}|${thumbs
    .map((entry) => `${entry.cardId || ''}:${entry.capturedAt || ''}`)
    .join(',')}`;
  if (state.previewKey !== previewKey) {
    state.previewKey = previewKey;
    grid.replaceChildren(
      ...thumbs
        .filter(
          (entry) =>
            entry && typeof entry.thumbUrl === 'string' && entry.thumbUrl.startsWith('data:image/')
        )
        .map((entry) => {
          const button = document.createElement('button');
          button.type = 'button';
          button.className = 'thumb';
          const image = document.createElement('img');
          image.src = entry.thumbUrl;
          image.alt = entry.t != null ? `已捕获画面 ${formatVideoStamp(entry.t)}` : '已捕获画面';
          const stamp = document.createElement('span');
          stamp.className = 'thumb-time';
          stamp.textContent = entry.t != null ? formatVideoStamp(entry.t) : '--:--';
          button.append(image, stamp);
          button.title =
            entry.t != null
              ? `画面 ${formatVideoStamp(entry.t)} · 点击查看`
              : '已捕获画面 · 点击查看';
          button.addEventListener('click', () => {
            const label = entry.t != null ? formatVideoStamp(entry.t) : '—';
            const note = entry.note ? ` · ${entry.note}` : ' · 已入 StudyDesk';
            setLastAction(`画面 ${label}${note}`, 'ok');
          });
          return button;
        })
    );
  }
  if (kind !== 'none' && thumbs.length > 0) {
    guide.hidden = true;
    grid.hidden = false;
    if (kind === 'auto') {
      setText('previewTitle', `本次已捕获 · ${frames || thumbs.length} 张画面${audioText}`);
    } else {
      const note = thumbs[0].note ? ` · ${thumbs[0].note}` : '';
      setText('previewTitle', `刚捕获 · 1 张画面${note}`);
    }
    return;
  }
  grid.hidden = true;
  guide.hidden = false;
  if (active) {
    setText('previewTitle', `本次已捕获 · ${frames} 张画面${audioText}`);
  } else {
    setText('previewTitle', '本次已捕获');
  }
}

function renderSealed() {
  const strip = $('sealedStrip');
  if (!strip) return;
  const auto = state.auto;
  const recap = selectSealedRecap(auto);
  const sealed = recap.entry;
  if (!sealed) {
    strip.hidden = true;
    delete strip.dataset.sessionId;
    return;
  }
  strip.hidden = false;
  strip.dataset.sessionId = String(sealed.sessionId);
  const title = sealed.title || sealed.lessonTitle || sealed.course || '上一节';
  setText('sealedTitle', `上一节《${title}》已自动封口`);
  const status = sealedArchiveStatusLabel(sealed);
  const meta = sealedRecapMeta(sealed);
  const errorNote = sealed.archiveError ? `（${sealed.archiveError}）` : '';
  const pendingSuffix = sealedPendingRecapSuffix(recap.pendingCount);
  const unreconciledNote = sealedUnreconciledNote(sealed);
  // P1 (round 2 #9): a sealed lesson's audio loss warning (e.g. cache lost
  // while it is in history and B is active) must be visible in the recap strip.
  const audioErrorNote = sealed.audioError ? `录音告警：${sealed.audioError}` : '';
  setText(
    'sealedMeta',
    [meta, `${status}${errorNote}`, pendingSuffix, unreconciledNote, audioErrorNote]
      .filter(Boolean)
      .join(' · ')
  );
  const statusEl = $('sealedStatus');
  if (statusEl) {
    statusEl.textContent = status;
    statusEl.dataset.tone =
      sealed.archiveStatus === 'failed'
        ? 'error'
        : sealed.archiveStatus === 'promoted'
          ? 'ok'
          : 'warn';
  }
  const thumbsEl = $('sealedThumbs');
  if (thumbsEl) {
    const thumbs = (Array.isArray(sealed.recentThumbs) ? sealed.recentThumbs : [])
      .filter(
        (entry) =>
          entry && typeof entry.thumbUrl === 'string' && entry.thumbUrl.startsWith('data:image/')
      )
      .slice(-5);
    if (thumbs.length === 0) {
      thumbsEl.hidden = true;
      thumbsEl.replaceChildren();
      delete thumbsEl.dataset.key;
    } else {
      thumbsEl.hidden = false;
      const previewKey = thumbs
        .map((entry) => `${entry.cardId || ''}:${entry.capturedAt || ''}`)
        .join(',');
      if (thumbsEl.dataset.key !== previewKey) {
        thumbsEl.dataset.key = previewKey;
        thumbsEl.replaceChildren(
          ...thumbs.map((entry) => {
            const image = document.createElement('img');
            image.className = 'sealed-thumb';
            image.src = entry.thumbUrl;
            image.alt =
              entry.t != null ? `上一节画面 ${formatVideoStamp(entry.t)}` : '上一节已抓画面';
            image.title =
              entry.t != null ? `上一节画面 ${formatVideoStamp(entry.t)}` : '上一节已抓画面';
            return image;
          })
        );
      }
    }
  }
  const button = $('sealedPromoteBtn');
  const label = $('sealedPromoteLabel');
  if (button && label) {
    // P1 (round 4): a pure gap entry (no frames/cards) has nothing to submit;
    // hide the button instead of pointing at a guaranteed "no material" error.
    const noButton = sealed.archiveStatus === 'promoted' || !hasPromotableMaterial(sealed);
    button.hidden = noButton;
    button.disabled = noButton || !!state.busy.promote || !!state.busy.auto;
    button.dataset.sessionId = String(sealed.sessionId);
    label.textContent = state.busy.promote ? '正在补交…' : sealedPromoteButtonLabel(sealed);
  }
}

function renderAuto() {
  const button = $('autoBtn');
  const promote = $('promoteBtn');
  const label = $('promoteLabel');
  if (!button) return;
  const auto = state.auto;
  const active = !!(auto && auto.active);
  const controls = [
    'autoInterval',
    'syncAudioWithDistill',
    'smartFrameDedup',
    'autoPromoteOnStop',
    'dedupSensitivity'
  ]
    .map((id) => $(id))
    .filter(Boolean);
  button.disabled = !!state.busy.auto;
  if (active) {
    button.dataset.active = 'true';
    const frames = Number(auto.capturedFrames) || 0;
    const skipped = Number(auto.skippedDuplicates) || 0;
    const withAudio = auto.withAudio === true;
    const elapsed = audioElapsedMs(auto);
    const audioText = withAudio
      ? `录音 ${elapsed != null ? formatClock(elapsed) : '准备中'}`
      : '未录音';
    setText('autoTitle', state.busy.auto ? '正在停止并归档…' : '停止蒸馏并归档');
    setText('autoSub', `已抓 ${frames} 帧 · 跳过 ${skipped} 静帧 · ${audioText}`);
    const lastError = auto.lastError || auto.audioError;
    setText(
      'autoStatus',
      lastError ? `运行中 · ${lastError}` : `运行中 · 每 ${auto.intervalSeconds} 秒检测`
    );
    for (const control of controls) control.disabled = true;
    if (promote) {
      promote.hidden = true;
      promote.disabled = true;
    }
    renderPreview();
    return;
  }
  button.dataset.active = 'false';
  for (const control of controls) control.disabled = !!state.busy.auto;
  setText('autoTitle', state.busy.auto ? '正在开启一键蒸馏…' : '一键蒸馏当前视频');
  setText('autoSub', distillSubtitle(state.settings));
  const frames = Number(auto && auto.capturedFrames) || 0;
  const skipped = Number(auto && auto.skippedDuplicates) || 0;
  const promoted = !!(auto && auto.promotedAt);
  if (auto) {
    const lastError = auto.lastError || auto.audioError;
    if (auto.stoppedAt) {
      setText(
        'autoStatus',
        `上次 ${frames} 帧${skipped ? ` · 跳过 ${skipped} 静帧` : ''}${promoted ? ' · 已入待蒸馏' : ''}${lastError && !promoted ? ` · ${lastError}` : ''}`
      );
    } else if (lastError) {
      setText('autoStatus', lastError);
    } else {
      setText('autoStatus', '未开始');
    }
  } else {
    setText('autoStatus', '未开始');
  }
  if (promote && label) {
    promote.hidden = !(frames > 0 && !promoted);
    promote.disabled = frames === 0 || promoted || !!state.busy.promote || !!state.busy.auto;
    setText(
      'promoteLabel',
      state.busy.promote
        ? '正在生成待蒸馏任务…'
        : promoted
          ? '已归档至 StudyDesk「待蒸馏」'
          : frames > 0
            ? `生成待蒸馏任务（${frames} 帧）`
            : '生成待蒸馏任务'
    );
  }
  renderPreview();
}

function renderBusy() {
  const cookieBtn = $('cookieBtn');
  if (cookieBtn) cookieBtn.disabled = !!state.busy.cookies;
  const intervalInput = $('autoInterval');
  if (intervalInput && state.auto && state.auto.active) intervalInput.disabled = true;
}

function applySettingsToForm() {
  const urlInput = $('receiverUrl');
  if (urlInput) urlInput.value = state.settings.receiverUrl;
  const syncAudio = $('syncAudioWithDistill');
  if (syncAudio) syncAudio.checked = state.settings.syncAudioWithDistill !== false;
  const smartDedup = $('smartFrameDedup');
  if (smartDedup) smartDedup.checked = state.settings.smartFrameDedup !== false;
  const autoPromote = $('autoPromoteOnStop');
  if (autoPromote) autoPromote.checked = state.settings.autoPromoteOnStop !== false;
  const sensitivity = $('dedupSensitivity');
  if (sensitivity) sensitivity.value = state.settings.dedupSensitivity || 'medium';
  const interval = $('autoInterval');
  if (interval && !(state.auto && state.auto.active && state.auto.intervalSeconds)) {
    interval.value = String(
      clampAutoIntervalSeconds(
        state.settings.autoIntervalSeconds,
        clampAutoIntervalSeconds(interval.value)
      )
    );
  }
}

function readDistillForm() {
  return {
    syncAudioWithDistill: !!($('syncAudioWithDistill') && $('syncAudioWithDistill').checked),
    smartFrameDedup: !!($('smartFrameDedup') && $('smartFrameDedup').checked),
    autoPromoteOnStop: !!($('autoPromoteOnStop') && $('autoPromoteOnStop').checked),
    dedupSensitivity: $('dedupSensitivity') ? $('dedupSensitivity').value : 'medium',
    autoIntervalSeconds: clampAutoIntervalSeconds(
      $('autoInterval') ? $('autoInterval').value : state.settings.autoIntervalSeconds
    )
  };
}

async function persistDistillSettings(patch = {}, options = {}) {
  if (state.busy.settings) return false;
  state.busy.settings = true;
  try {
    const saved = await saveSettings({
      receiverUrl: state.settings.receiverUrl,
      token: state.settings.token,
      syncAudioWithDistill: state.settings.syncAudioWithDistill,
      smartFrameDedup: state.settings.smartFrameDedup,
      autoPromoteOnStop: state.settings.autoPromoteOnStop,
      dedupSensitivity: state.settings.dedupSensitivity,
      autoIntervalSeconds: state.settings.autoIntervalSeconds,
      ...patch
    });
    if (!saved.ok) {
      if (!options.quiet) setLastAction(saved.error || '保存捕获配置失败', 'error');
      return false;
    }
    state.settings = saved.settings;
    if (!options.quiet) setLastAction('捕获配置已保存', 'ok');
    return true;
  } finally {
    state.busy.settings = false;
  }
}

async function refreshHealth(options = {}) {
  if (state.busy.health) return;
  state.busy.health = true;
  try {
    if (options.light === true) {
      // P2-3: periodic polling is a lightweight public health probe. Business
      // permission (/api/tasks) is only verified on pairing or manual retry.
      const health = await checkHealth(state.settings, 3000);
      if (!health.ok) {
        state.health = {
          state: 'offline',
          detail: `${health.timedOut ? '未连接（探针超时）' : '未连接'}：${health.error}`
        };
      } else if (!state.settings.token) {
        state.health = {
          state: 'no-token',
          detail:
            '已连接 StudyDesk · 尚未填写本地令牌：请打开 StudyDesk → 设置 → 外部连接 复制令牌'
        };
      } else if (
        state.health.state === 'offline' ||
        state.health.state === 'unknown' ||
        state.health.state === 'degraded' ||
        state.health.state === 'version_mismatch'
      ) {
        state.health = {
          state: 'degraded',
          detail: '已连接 · 健康检查通过（业务权限待点击「重试连接」验证）'
        };
      }
    } else {
      state.health = await probeConnection(state.settings);
    }
  } catch (error) {
    state.health = {
      state: 'offline',
      detail: `未连接：${(error && error.message) || String(error)}`
    };
  } finally {
    state.busy.health = false;
    renderHealth();
  }
}

async function refreshPage() {
  if (!state.tab || state.busy.page) return;
  state.busy.page = true;
  try {
    const res = await sendBg({ type: 'SD_BG_PAGE_INFO', tabId: state.tab.id, warmCaptions: false });
    if (res && res.ok && res.info) {
      state.pageInfo = res.info;
      renderPage();
    }
  } finally {
    state.busy.page = false;
  }
}

async function refreshRecordingState() {
  const res = await sendBg({ type: 'SD_BG_RECORD_STATE' });
  if (res && res.ok) {
    const wasActive = !!state.recording.active;
    state.recording.active = res.active || null;
    if (res.pendingAudioSegments) {
      state.pendingAudioSegments = normalizePendingAudioSnapshot(res.pendingAudioSegments);
      renderPendingAudio();
    }
    if (!state.recording.active) {
      if (res.last) state.recording.last = res.last;
      if (wasActive && !(state.auto && state.auto.withAudio)) {
        setLastAction('录音已结束', 'info');
      }
    }
    renderRecording();
    renderAuto();
  }
}

async function refreshPendingAudio() {
  const res = await sendBg({ type: 'SD_GET_STATUS' });
  if (res && res.ok) {
    state.pendingAudioSegments = normalizePendingAudioSnapshot(
      res.pendingAudioSegments || {
        count: res.pendingUploads,
        lastError: res.pendingError,
        durableAudioCount: res.durableAudioCount,
        memoryOnlyPendingCount: res.memoryOnlyPendingCount,
        storageError: res.storageError
      }
    );
    renderPendingAudio();
  }
}

async function refreshAutoState() {
  const res = await sendBg({ type: 'SD_BG_AUTO_STATE' });
  if (res && res.ok) {
    state.auto = res.state || null;
    state.lastRegionPreview = res.lastRegionPreview || null;
    if (state.auto && state.auto.active && state.auto.intervalSeconds) {
      const interval = $('autoInterval');
      if (interval) interval.value = String(state.auto.intervalSeconds);
    }
    renderAuto();
  }
}

async function onSaveConfig() {
  const urlCheck = validateReceiverUrl($('receiverUrl').value);
  if (!urlCheck.ok) {
    setLastAction(urlCheck.error, 'error');
    state.health = { state: 'offline', detail: urlCheck.error };
    renderHealth();
    return;
  }
  const tokenInput = $('receiverToken');
  const typed = tokenInput.value.trim();
  // P2-3: the stored token belongs to the previously bound loopback port.
  // Changing the origin requires an explicit paste of the new port's token.
  const previousOrigin = normalizeReceiverOrigin(state.settings.receiverUrl);
  const nextOrigin = normalizeReceiverOrigin(urlCheck.value);
  const originChanged = Boolean(previousOrigin && nextOrigin && previousOrigin !== nextOrigin);
  if (originChanged && !typed && state.settings.token) {
    setLastAction('接收端地址/端口已变更，请重新粘贴该端口对应的本地令牌', 'error');
    tokenInput.focus();
    return;
  }
  const token = typed || (originChanged ? '' : state.settings.token);
  if (!token) {
    setLastAction('请先粘贴 StudyDesk 本地令牌（config.json 的 receiverToken）', 'error');
    tokenInput.focus();
    return;
  }
  // Item #242: label switches in place — 保存并检测 → 正在保存… → 已保存.
  setText('saveConfigLabel', '正在保存…');
  const saved = await saveSettings({ receiverUrl: urlCheck.value, token });
  if (!saved.ok) {
    setText('saveConfigLabel', '保存并检测');
    setLastAction(saved.error || '保存失败', 'error');
    if (saved.code === 'token_required_for_new_origin') tokenInput.focus();
    return;
  }
  setText('saveConfigLabel', '已保存');
  state.settings = saved.settings;
  state.configTouched = false;
  tokenInput.value = '';
  tokenInput.placeholder = '已保存（留空保持不变）';
  $('receiverUrl').value = state.settings.receiverUrl;
  state.health = { state: 'unknown', detail: '正在检测连接…' };
  renderHealth();
  setLastAction('连接配置已保存，正在检测…', 'info');
  await refreshHealth();
  setText('saveConfigLabel', '保存并检测');
  setLastAction(
    state.health.state === 'ready' ? '连接正常：可以开始捕获' : state.health.detail,
    state.health.state === 'ready' ? 'ok' : 'warn'
  );
}

async function onRetryConnection() {
  if (state.busy.health) return;
  setLastAction('正在重试连接 StudyDesk…', 'info');
  state.health = { ...state.health, state: 'unknown', detail: '正在重新检测连接…' };
  renderHealth();
  setText('retryConnLabel', '正在检测…');
  await refreshHealth();
  setText('retryConnLabel', '重试连接');
  setLastAction(
    state.health.state === 'ready'
      ? '连接已恢复：可以开始捕获'
      : state.health.detail || '仍未连接到 StudyDesk',
    state.health.state === 'ready' ? 'ok' : 'warn'
  );
}

async function onRetryPendingAudio() {
  if (state.busy.retryPending) return;
  state.busy.retryPending = true;
  renderPendingAudio();
  setLastAction('正在重传待上传录音分片…', 'info');
  const res = await sendBg({ type: 'SD_OFFSCREEN_RETRY_PENDING' });
  state.busy.retryPending = false;
  if (res && res.ok) {
    const pending = normalizePendingAudioSnapshot(
      res.pendingAudioSegments || {
        count: res.pendingUploads,
        lastError: res.pendingError,
        durableAudioCount: res.durableAudioCount,
        memoryOnlyPendingCount: res.memoryOnlyPendingCount,
        storageError: res.storageError,
        updatedAt: new Date().toISOString()
      }
    );
    state.pendingAudioSegments = pending;
    renderPendingAudio();
    if (pending.count === 0) {
      setLastAction(`重传完成：已补传 ${res.succeeded || 0} 段录音`, 'ok');
    } else if (Number(pending.memoryOnlyPendingCount) > 0) {
      setLastAction(
        `离线存储已满/写入失败，仍有 ${pending.memoryOnlyPendingCount} 段仅在内存中，请勿关闭浏览器并点击重试`,
        'error'
      );
    } else if (res.succeeded > 0) {
      setLastAction(`已补传 ${res.succeeded} 段，仍有 ${pending.count} 段待重传`, 'warn');
    } else {
      setLastAction(`重传未成功，仍有 ${pending.count} 段待重传`, 'error');
    }
  } else {
    if (res && res.pendingAudioSegments) {
      state.pendingAudioSegments = normalizePendingAudioSnapshot(res.pendingAudioSegments);
      renderPendingAudio();
    }
    setLastAction(`重传失败：${(res && res.error) || '未知错误'}`, 'error');
  }
  try {
    await refreshPendingAudio();
  } catch {
    /* keep the retry response snapshot */
  }
  void refreshAutoState().catch(() => undefined);
}

async function onRegion() {
  if (!state.tab) {
    setLastAction('没有可用的活动标签页', 'error');
    return;
  }
  setText('regionTitle', '正在框选…');
  const res = await sendBg({
    type: 'SD_BG_START_REGION',
    tabId: state.tab.id,
    label: `region-${Date.now()}`
  });
  if (res && res.ok) {
    setLastAction('已在页面上开启框选遮罩：拖拽选区即可落卡，Esc 取消', 'ok');
    setTimeout(() => window.close(), 160);
  } else {
    setText('regionTitle', '框选截图');
    setLastAction(`无法开启框选：${(res && res.error) || '未知错误'}`, 'error');
  }
}

async function onRecordToggle() {
  if (state.busy.record) return;
  if (state.recording.active) {
    state.busy.record = true;
    renderRecording();
    setLastAction('正在停止录音并上传到学习台…', 'info');
    const res = await sendBg({ type: 'SD_BG_RECORD_STOP' });
    state.busy.record = false;
    state.recording.active = null;
    if (res && res.ok) {
      state.recording.last = res;
      setLastAction(
        `录音已落卡${res.anchor ? ` · ${res.anchor}` : ''} · ${formatClock(res.durationMs || 0)} · ${formatBytes(res.blobBytes)}`,
        'ok'
      );
    } else if (res && res.pending) {
      state.recording.last = res;
      setLastAction(res.error || '后台仍在上传，完成后可在录音状态里查看结果', 'info');
    } else {
      state.recording.last = res || state.recording.last;
      setLastAction(`停止录音失败：${(res && res.error) || '未知错误'}`, 'error');
    }
    renderRecording();
    void refreshPendingAudio().catch(() => undefined);
    return;
  }
  const tab = state.tab;
  if (!tab || typeof tab.id !== 'number') {
    setLastAction('没有可用的活动标签页', 'error');
    return;
  }
  state.busy.record = true;
  renderRecording();
  // P1-8: never prefetch the one-shot tabCapture streamId in the Popup; the
  // service worker obtains it right before handing off to the offscreen doc.
  const res = await sendBg({
    type: 'SD_BG_RECORD_START',
    tabId: tab.id,
    label: `audio-${Date.now()}`
  });
  state.busy.record = false;
  if (res && res.ok) {
    const playback =
      res.monitor && res.monitor.playback
        ? res.monitor.playback
        : monitorPlaybackStatus(res.monitor);
    state.recording.active = {
      label: res.label,
      startedAt: res.startedAt,
      elapsedMs: 0,
      bytesSoFar: 0,
      playback
    };
    state.recording.last = null;
    setLastAction(`录音中：${playback.label}，可关闭 Popup 继续观看`, playback.restored ? 'ok' : 'warn');
  } else {
    setLastAction(`录音启动失败：${(res && res.error) || '未知错误'}`, 'error');
  }
  renderRecording();
}

async function onAutoToggle() {
  if (state.busy.auto) return;
  if (state.auto && state.auto.active) {
    state.busy.auto = true;
    renderAuto();
    setLastAction('正在停止蒸馏、等待录音上传并自动归档…', 'info');
    const res = await sendBg({ type: 'SD_BG_AUTO_STOP' });
    state.busy.auto = false;
    if (res && res.ok) {
      state.auto = res.state || state.auto;
      await refreshRecordingState().catch(() => undefined);
      await refreshPendingAudio().catch(() => undefined);
      const frames = (res.state && res.state.capturedFrames) || 0;
      const sealed = latestSealedSession(res.state);
      const sealedFrames = sealed ? Number(sealed.capturedFrames) || 0 : 0;
      const archivedFrames = Math.max(frames, sealedFrames);
      if (res.promote && res.promote.ok) {
        setLastAction(`已归档至 StudyDesk「待蒸馏」 · 本次已抓 ${archivedFrames} 帧`, 'ok');
      } else if (res.promote && res.promote.error && archivedFrames > 0) {
        setLastAction(
          `蒸馏已停止 · 已抓 ${archivedFrames} 帧 · 自动归档失败：${res.promote.error}`,
          'warn'
        );
      } else if (archivedFrames > 0) {
        setLastAction(`蒸馏已停止 · 已抓 ${archivedFrames} 帧 · 可一键生成待蒸馏任务`, 'ok');
      } else {
        setLastAction('蒸馏已停止 · 本次未捕获到画面', 'info');
      }
    } else {
      setLastAction(`停止蒸馏失败：${(res && res.error) || '未知错误'}`, 'error');
    }
    renderAuto();
    renderPreview();
    return;
  }
  if (!state.tab) {
    setLastAction('没有可用的活动标签页', 'error');
    return;
  }
  const interval = clampAutoIntervalSeconds($('autoInterval').value);
  $('autoInterval').value = String(interval);
  if (interval !== state.settings.autoIntervalSeconds) {
    state.settings = { ...state.settings, autoIntervalSeconds: interval };
    await persistDistillSettings({ autoIntervalSeconds: interval }, { quiet: true });
  }
  const withAudio = state.settings.syncAudioWithDistill !== false;
  state.busy.auto = true;
  renderAuto();
  // P1-8: background fetches the one-shot streamId immediately before handoff.
  const res = await sendBg({
    type: 'SD_BG_AUTO_START',
    tabId: state.tab.id,
    intervalSeconds: interval,
    withAudio,
    smartDedup: state.settings.smartFrameDedup !== false,
    sensitivity: state.settings.dedupSensitivity,
    autoPromote: state.settings.autoPromoteOnStop !== false
  });
  state.busy.auto = false;
  if (res && res.ok) {
    state.auto = res.state;
    await refreshRecordingState().catch(() => undefined);
    const audioError = res.state && res.state.audioError;
    setLastAction(
      audioError
        ? `一键蒸馏已开启（${audioError}）：仅画面自动截帧`
        : `一键蒸馏已开启：每 ${interval} 秒检测画面${withAudio ? ' + 同步录音' : ''}`,
      audioError ? 'warn' : 'ok'
    );
  } else {
    setLastAction(`无法开启一键蒸馏：${(res && res.error) || '未知错误'}`, 'error');
  }
  renderAuto();
  renderPreview();
}

async function onPromote() {
  if (state.busy.promote) return;
  state.busy.promote = true;
  renderAuto();
  setLastAction('正在生成「用户区待蒸馏任务」…', 'info');
  const res = await sendBg({ type: 'SD_BG_AUTO_PROMOTE' });
  state.busy.promote = false;
  if (res && res.ok) {
    const task = res.task || null;
    if (state.auto) {
      state.auto = {
        ...state.auto,
        active: false,
        promotedAt: new Date().toISOString(),
        promotedTaskId: (task && task.id) || 'created'
      };
    }
    setLastAction(
      `已归档至 StudyDesk「待蒸馏」${task && task.title ? `：${task.title}` : ''}`,
      'ok'
    );
  } else {
    setLastAction(`生成待蒸馏任务失败：${(res && res.error) || '未知错误'}`, 'error');
  }
  renderAuto();
  void refreshAutoState().catch(() => undefined);
}

async function onPromoteSealed(targetSessionId) {
  if (state.busy.promote) return;
  const button = $('sealedPromoteBtn');
  const target =
    targetSessionId !== undefined && targetSessionId !== null
      ? Number(targetSessionId)
      : button && button.dataset.sessionId
        ? Number(button.dataset.sessionId)
        : null;
  state.busy.promote = true;
  renderSealed();
  setLastAction('正在把上一节封口会话补交到 StudyDesk「待蒸馏」…', 'info');
  const res = await sendBg({
    type: 'SD_BG_AUTO_PROMOTE',
    scope: 'sealed',
    ...(Number.isFinite(target) ? { targetSessionId: target } : {})
  });
  state.busy.promote = false;
  if (res && res.ok) {
    setLastAction(
      res.skipped
        ? '上一节仍在等待素材结清，结清后会自动补交'
        : '上一节已归档至 StudyDesk「待蒸馏」',
      res.skipped ? 'info' : 'ok'
    );
  } else {
    setLastAction(`补交待蒸馏失败：${(res && res.error) || '未知错误'}`, 'error');
  }
  await refreshAutoState().catch(() => undefined);
  renderSealed();
}

async function onShowTools() {
  if (!state.tab) {
    setLastAction('没有可用的活动标签页', 'error');
    return;
  }
  const res = await sendBg({ type: 'SD_BG_SHOW_TOOLS', tabId: state.tab.id });
  if (res && res.ok) {
    setLastAction('已打开页面工具条：在页面右下角选区后高亮 / 批注 / 摘录', 'ok');
    setTimeout(() => window.close(), 160);
  } else {
    setLastAction(`无法打开页面工具：${(res && res.error) || '未知错误'}`, 'error');
  }
}

async function onSyncCookies() {
  if (state.busy.cookies) return;
  const tab = state.tab;
  if (!tab || !tab.url) {
    setLastAction('没有可用的活动标签页', 'error');
    return;
  }
  let url;
  try {
    url = new URL(tab.url);
  } catch {
    setLastAction('当前页面地址无效，无法同步登录态', 'error');
    return;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    setLastAction('仅支持 http/https 网页同步登录态', 'error');
    return;
  }
  if (!state.settings.token) {
    setLastAction('请先在配置里保存本地令牌，再同步登录态', 'error');
    return;
  }
  state.busy.cookies = true;
  renderBusy();
  try {
    const originPattern = `${url.protocol}//${url.hostname}/*`;
    const granted = await chrome.permissions.request({
      permissions: ['cookies'],
      origins: [originPattern]
    });
    if (!granted) {
      showStatus(
        'toolsStatus',
        '没有获得当前站点授权：登录态没有同步，也没有读取任何 Cookie。',
        'warn'
      );
      setLastAction('已取消同步登录态（未授权）', 'warn');
      return;
    }
    const cookies = await chrome.cookies.getAll({ url: tab.url });
    // E09: preserve hostOnly / sameSite / path / secure / httpOnly /
    // expirationDate verbatim. Partitioned cookies (partitionKey) cannot be
    // represented by the receiver yet — skip them explicitly (never downgrade
    // isolation by importing them as unpartitioned cookies).
    const importable = [];
    const partitioned = [];
    for (const cookie of cookies) {
      const record = {
        name: cookie.name,
        value: cookie.value,
        domain: cookie.domain,
        path: cookie.path,
        secure: !!cookie.secure,
        httpOnly: !!cookie.httpOnly,
        hostOnly: cookie.hostOnly === true,
        expirationDate:
          typeof cookie.expirationDate === 'number' ? cookie.expirationDate : undefined,
        sameSite: cookie.sameSite || 'unspecified'
      };
      if (cookie.partitionKey) {
        partitioned.push({ ...record, partitionKey: cookie.partitionKey });
      } else {
        importable.push(record);
      }
    }
    const payload = {
      origin: url.origin,
      url: tab.url,
      source: 'chrome-extension',
      cookies: importable,
      partitionedCookiesSkipped: partitioned
    };
    const res = await apiRequest(state.settings, '/api/browser/cookies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      timeoutMs: 20000
    });
    if (!res.ok) {
      const message = describeApiError(res);
      showStatus('toolsStatus', `登录态同步失败：${message}`, 'error');
      setLastAction(`登录态同步失败：${message}`, 'error');
      return;
    }
    const imported =
      res.json && typeof res.json.imported === 'number' ? res.json.imported : cookies.length;
    const skipped =
      (res.json && typeof res.json.skipped === 'number' ? res.json.skipped : 0) +
      partitioned.length;
    const text = `已同步 ${imported} 条登录态（跳过 ${skipped} 条）· ${url.hostname}`;
    const partitionedHint =
      partitioned.length > 0
        ? ` 已明确跳过 ${partitioned.length} 条分区 Cookie（partitionKey），避免降级混用隔离登录态。`
        : '';
    showStatus(
      'toolsStatus',
      `${text}。只同步了当前网站，没有读取其它域名，也没有触碰系统钥匙串。${partitionedHint}`,
      'ok'
    );
    setLastAction(text, 'ok');
  } catch (error) {
    const message = (error && error.message) || String(error);
    showStatus('toolsStatus', `登录态同步失败：${message}`, 'error');
    setLastAction(`登录态同步失败：${message}`, 'error');
  } finally {
    state.busy.cookies = false;
    renderBusy();
  }
}

function wireEvents() {
  $('saveConfigBtn').addEventListener('click', () => {
    void onSaveConfig();
  });
  $('retryConnBtn').addEventListener('click', () => {
    void onRetryConnection();
  });
  $('retryPendingBtn').addEventListener('click', () => {
    void onRetryPendingAudio();
  });
  $('connBadge').addEventListener('click', () => {
    toggleConfigDrawer();
  });
  $('settingsToggleBtn').addEventListener('click', () => {
    toggleConfigDrawer();
  });
  $('regionBtn').addEventListener('click', () => {
    void onRegion();
  });
  $('recordBtn').addEventListener('click', () => {
    void onRecordToggle();
  });
  $('autoBtn').addEventListener('click', () => {
    void onAutoToggle();
  });
  $('promoteBtn').addEventListener('click', () => {
    void onPromote();
  });
  $('sealedPromoteBtn').addEventListener('click', () => {
    const button = $('sealedPromoteBtn');
    const target = button && button.dataset.sessionId ? Number(button.dataset.sessionId) : null;
    void onPromoteSealed(Number.isFinite(target) ? target : undefined);
  });
  $('toolsBtn').addEventListener('click', () => {
    void onShowTools();
  });
  $('cookieBtn').addEventListener('click', () => {
    void onSyncCookies();
  });
  for (const id of [
    'syncAudioWithDistill',
    'smartFrameDedup',
    'autoPromoteOnStop',
    'dedupSensitivity'
  ]) {
    $(id).addEventListener('change', () => {
      state.settings = { ...state.settings, ...readDistillForm() };
      renderAuto();
      void persistDistillSettings();
    });
  }
  $('autoInterval').addEventListener('change', () => {
    const input = $('autoInterval');
    input.value = String(clampAutoIntervalSeconds(input.value));
    state.settings = { ...state.settings, ...readDistillForm() };
    renderAuto();
    void persistDistillSettings();
  });
  $('receiverUrl').addEventListener('change', () => {
    const check = validateReceiverUrl($('receiverUrl').value);
    if (!check.ok) return;
    $('receiverUrl').value = check.value;
    const tokenInput = $('receiverToken');
    if (!tokenInput) return;
    const changed =
      normalizeReceiverOrigin(check.value) !== normalizeReceiverOrigin(state.settings.receiverUrl);
    tokenInput.placeholder = changed
      ? '地址/端口已变更，请重新粘贴该端口的本地令牌'
      : state.settings.token
        ? '已保存（留空保持不变）'
        : '粘贴 StudyDesk 本地令牌';
  });
}

async function init() {
  wireEvents();
  state.settings = await loadSettings();
  applySettingsToForm();
  const tokenInput = $('receiverToken');
  tokenInput.value = '';
  tokenInput.placeholder = state.settings.token
    ? '已保存（留空保持不变）'
    : '粘贴 StudyDesk 本地令牌';
  try {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    state.tab = tabs && tabs[0] ? tabs[0] : null;
  } catch {
    state.tab = null;
  }
  renderPage();
  renderHealth();
  renderRecording();
  renderPendingAudio();
  renderAuto();
  renderPreview();
  await Promise.all([
    refreshPage(),
    refreshRecordingState(),
    refreshPendingAudio(),
    refreshAutoState()
  ]);
  void refreshHealth().catch(() => undefined);
  if (state.auto && state.auto.intervalSeconds) {
    $('autoInterval').value = String(state.auto.intervalSeconds);
  }
  let tick = 0;
  setInterval(() => {
    tick += 1;
    if (state.recording.active || state.busy.record) {
      void refreshRecordingState().catch(() => undefined);
    }
    if (state.auto && state.auto.active) void refreshAutoState().catch(() => undefined);
    if (tick % 2 === 0) {
      void refreshPage().catch(() => undefined);
      void refreshPendingAudio().catch(() => undefined);
    }
    if (tick % 4 === 0) void refreshHealth({ light: true }).catch(() => undefined);
  }, 1000);
}

void init().catch((error) => {
  setLastAction(`Popup 初始化失败：${(error && error.message) || String(error)}`, 'error');
});
