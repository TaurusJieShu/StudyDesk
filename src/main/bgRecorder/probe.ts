import { MEDIA_IDENTITY_FN } from '../../plugins/web-capture';

/**
 * Page-side probe scripts executed inside the isolated hidden background
 * BrowserWindow (`persist:course`). Zero Node references; strict ES syntax.
 */

const SHARED_PICK_BEST_VIDEO = `
  function __sdBgPickVideo() {
    const videos = Array.from(document.querySelectorAll('video'));
    if (videos.length === 0) return null;
    let best = null;
    let bestScore = -1;
    for (const v of videos) {
      const r = v.getBoundingClientRect();
      const area = Math.max(0, r.width) * Math.max(0, r.height);
      const readyBonus = v.readyState >= 2 ? 1e6 : 0;
      const srcBonus = (v.currentSrc || v.src || v.querySelector('source')) ? 1e5 : 0;
      const score = readyBonus + srcBonus + area;
      if (score > bestScore) {
        bestScore = score;
        best = v;
      }
    }
    return best;
  }
`;

export const BG_PAGE_PROBE_SCRIPT = `(() => {
  try {
    ${SHARED_PICK_BEST_VIDEO}
    ${MEDIA_IDENTITY_FN}
    const v = __sdBgPickVideo();
    const title = String(document.title || '').slice(0, 160);
    const bodyTextSnippet = String((document.body && document.body.innerText) || '').slice(0, 1600);
    const hasPasswordInput = Boolean(document.querySelector('input[type="password"]'));
    const hasCaptchaFrame = Boolean(
      document.querySelector('iframe[src*="recaptcha"], iframe[src*="hcaptcha"], iframe[src*="turnstile"], iframe[src*="captcha"], .geetest_panel, .cf-turnstile')
    );
    if (!v) {
      return {
        found: false,
        url: location.href,
        title,
        bodyTextSnippet,
        hasPasswordInput,
        hasCaptchaFrame,
        hasPlayableVideo: false,
        drmDetected: false,
        readyState: 0,
        videoWidth: 0,
        videoHeight: 0,
        currentTime: 0,
        duration: null,
        paused: true,
        ended: false,
        playbackRate: 1,
        preservesPitch: null,
        mozPreservesPitch: null,
        webkitPreservesPitch: null,
        muted: false,
        volume: 1,
        mediaSrc: null,
        mediaKey: null,
        mediaStable: false,
        videoId: null,
        platform: 'generic',
        singleVideoUrl: null,
        isFeedEntry: false,
        videoErrorCode: null,
        videoErrorMessage: null,
        rect: null
      };
    }
    const r = v.getBoundingClientRect();
    const err = v.error;
    const drmDetected = Boolean(v.mediaKeys) || (err && /encrypted|drm|key/i.test(String(err.message || '')));
    const readyState = Number(v.readyState) || 0;
    const videoWidth = Number(v.videoWidth) || 0;
    const videoHeight = Number(v.videoHeight) || 0;
    const hasPlayableVideo = readyState >= 2 && videoWidth >= 40 && videoHeight >= 40;
    const mediaSrcRaw = String(v.currentSrc || v.src || '').trim();
    const media = __sdMediaIdentity(v);
    return {
      found: true,
      url: location.href,
      title,
      bodyTextSnippet,
      hasPasswordInput,
      hasCaptchaFrame,
      hasPlayableVideo,
      drmDetected,
      readyState,
      videoWidth,
      videoHeight,
      currentTime: Number(v.currentTime) || 0,
      duration: Number.isFinite(v.duration) ? Number(v.duration) : null,
      paused: Boolean(v.paused),
      ended: Boolean(v.ended),
      playbackRate: Number(v.playbackRate) || 1,
      preservesPitch: typeof v.preservesPitch === 'boolean' ? v.preservesPitch : null,
      mozPreservesPitch: typeof v.mozPreservesPitch === 'boolean' ? v.mozPreservesPitch : null,
      webkitPreservesPitch: typeof v.webkitPreservesPitch === 'boolean' ? v.webkitPreservesPitch : null,
      muted: Boolean(v.muted),
      volume: typeof v.volume === 'number' && Number.isFinite(v.volume) ? Number(v.volume) : 1,
      mediaSrc: mediaSrcRaw ? mediaSrcRaw.slice(0, 500) : null,
      mediaKey: media && media.mediaKey ? String(media.mediaKey) : null,
      mediaStable: Boolean(media && media.stable),
      videoId: media && media.videoId ? String(media.videoId) : null,
      platform: media && media.platform ? String(media.platform) : 'generic',
      singleVideoUrl: media && media.singleVideoUrl ? String(media.singleVideoUrl) : null,
      isFeedEntry: Boolean(media && media.isFeedEntry),
      mediaTitle: media && typeof media.title === 'string' && media.title ? media.title : null,
      titleSource: media && media.titleSource ? String(media.titleSource) : null,
      titleOwnerId: media && media.titleOwnerId ? String(media.titleOwnerId) : null,
      titleVerified: media && typeof media.titleVerified === 'boolean' ? media.titleVerified : undefined,
      observedDomVideoId: media && media.observedDomVideoId ? String(media.observedDomVideoId) : null,
      identityConflict: Boolean(media && media.identityConflict),
      videoErrorCode: err ? Number(err.code) || null : null,
      videoErrorMessage: err ? String(err.message || '').slice(0, 200) : null,
      rect: { x: r.x, y: r.y, width: r.width, height: r.height }
    };
  } catch (err) {
    return {
      found: false,
      url: typeof location === 'object' ? String(location.href || '') : '',
      title: '',
      bodyTextSnippet: '',
      hasPasswordInput: false,
      hasCaptchaFrame: false,
      hasPlayableVideo: false,
      drmDetected: false,
      readyState: 0,
      videoWidth: 0,
      videoHeight: 0,
      currentTime: 0,
      duration: null,
      paused: true,
      ended: false,
      playbackRate: 1,
      preservesPitch: null,
      mozPreservesPitch: null,
      webkitPreservesPitch: null,
      muted: false,
      volume: 1,
      mediaSrc: null,
      mediaKey: null,
      mediaStable: false,
      videoId: null,
      platform: 'generic',
      singleVideoUrl: null,
      isFeedEntry: false,
      videoErrorCode: null,
      videoErrorMessage: err ? String(err.message || err).slice(0, 200) : 'probe-error',
      rect: null
    };
  }
})()`;

/**
 * Lightweight pre-submit media identity check executed immediately before any
 * buffered audio chunk is sent to the service. Avoids layout/captcha scans.
 */
export const BG_IDENTITY_CHECK_SCRIPT = `(() => {
  try {
    ${SHARED_PICK_BEST_VIDEO}
    ${MEDIA_IDENTITY_FN}
    const v = __sdBgPickVideo();
    if (!v) {
      return {
        found: false,
        url: location.href,
        mediaSrc: null,
        mediaKey: null,
        mediaStable: false,
        videoId: null,
        platform: 'generic',
        singleVideoUrl: null,
        isFeedEntry: false,
        ended: false,
        currentTime: 0,
        duration: null
      };
    }
    const mediaSrcRaw = String(v.currentSrc || v.src || '').trim();
    const media = __sdMediaIdentity(v);
    return {
      found: true,
      url: location.href,
      mediaSrc: mediaSrcRaw ? mediaSrcRaw.slice(0, 500) : null,
      mediaKey: media && media.mediaKey ? String(media.mediaKey) : null,
      mediaStable: Boolean(media && media.stable),
      videoId: media && media.videoId ? String(media.videoId) : null,
      platform: media && media.platform ? String(media.platform) : 'generic',
      singleVideoUrl: media && media.singleVideoUrl ? String(media.singleVideoUrl) : null,
      isFeedEntry: Boolean(media && media.isFeedEntry),
      titleSource: media && media.titleSource ? String(media.titleSource) : null,
      titleOwnerId: media && media.titleOwnerId ? String(media.titleOwnerId) : null,
      titleVerified: media && typeof media.titleVerified === 'boolean' ? media.titleVerified : undefined,
      observedDomVideoId: media && media.observedDomVideoId ? String(media.observedDomVideoId) : null,
      identityConflict: Boolean(media && media.identityConflict),
      ended: Boolean(v.ended),
      currentTime: Number(v.currentTime) || 0,
      duration: Number.isFinite(v.duration) ? Number(v.duration) : null
    };
  } catch (err) {
    return {
      found: false,
      url: typeof location === 'object' ? String(location.href || '') : '',
      mediaSrc: null,
      mediaKey: null,
      mediaStable: false,
      videoId: null,
      platform: 'generic',
      singleVideoUrl: null,
      isFeedEntry: false,
      ended: false,
      currentTime: 0,
      duration: null,
      error: err ? String(err.message || err).slice(0, 200) : 'identity-check-error'
    };
  }
})()`;

export function buildBgPauseAndPrepareScript(options: {
  playbackRate: number;
  seekSeconds?: number | null;
  ensureUnmuted?: boolean;
  seekTimeoutMs?: number;
}): string {
  const safeRate =
    Number.isFinite(options.playbackRate) && options.playbackRate > 0
      ? Math.min(2, Math.max(0.5, options.playbackRate))
      : 1;
  const seekVal =
    typeof options.seekSeconds === 'number' && Number.isFinite(options.seekSeconds) && options.seekSeconds >= 0
      ? options.seekSeconds
      : null;
  const ensureUnmuted = options.ensureUnmuted === true;
  const seekTimeoutMs =
    typeof options.seekTimeoutMs === 'number' && Number.isFinite(options.seekTimeoutMs) && options.seekTimeoutMs > 0
      ? Math.min(10_000, Math.max(100, Math.floor(options.seekTimeoutMs)))
      : 3000;
  return `(async () => {
    ${SHARED_PICK_BEST_VIDEO}
    const v = __sdBgPickVideo();
    if (!v) return { ok: false, reason: 'no-video' };
    try { v.pause(); } catch {}
    try { v.loop = false; } catch {}
    try { v.playbackRate = ${JSON.stringify(safeRate)}; } catch {}
    if (${JSON.stringify(ensureUnmuted)}) {
      try { v.muted = false; } catch {}
      try { v.volume = 1; } catch {}
    }
    const targetSeek = ${JSON.stringify(seekVal)};
    let seeked = false;
    if (targetSeek !== null) {
      const hasDuration = Number.isFinite(v.duration) && v.duration > 1;
      const clamped = hasDuration
        ? Math.max(0, Math.min(v.duration - 0.5, targetSeek))
        : Math.max(0, targetSeek);
      if (Math.abs((Number(v.currentTime) || 0) - clamped) > 0.5) {
        seeked = await new Promise((resolve) => {
          let done = false;
          const finish = (ok) => {
            if (done) return;
            done = true;
            try { v.removeEventListener('seeked', onSeeked); } catch {}
            clearTimeout(timer);
            resolve(ok);
          };
          const onSeeked = () => finish(true);
          const timer = setTimeout(() => finish(false), ${JSON.stringify(seekTimeoutMs)});
          try { v.addEventListener('seeked', onSeeked, { once: true }); } catch {}
          try {
            v.currentTime = clamped;
          } catch {
            finish(false);
          }
        });
      } else {
        seeked = true;
      }
    }
    const finalTime = Number(v.currentTime) || 0;
    if (targetSeek !== null) {
      const hasDuration = Number.isFinite(v.duration) && v.duration > 1;
      const clamped = hasDuration
        ? Math.max(0, Math.min(v.duration - 0.5, targetSeek))
        : Math.max(0, targetSeek);
      if (Math.abs(finalTime - clamped) > 5) {
        seeked = false;
      }
    }
    return {
      ok: true,
      paused: Boolean(v.paused),
      currentTime: finalTime,
      duration: Number.isFinite(v.duration) ? Number(v.duration) : null,
      playbackRate: Number(v.playbackRate) || 1,
      muted: Boolean(v.muted),
      volume: typeof v.volume === 'number' && Number.isFinite(v.volume) ? Number(v.volume) : 1,
      seeked,
      preservesPitch: typeof v.preservesPitch === 'boolean' ? v.preservesPitch : null
    };
  })()`;
}

/** Explicit `video.play()` — never uses a toggle click that could accidentally pause. */
export const BG_EXPLICIT_PLAY_SCRIPT = `(async () => {
  ${SHARED_PICK_BEST_VIDEO}
  const v = __sdBgPickVideo();
  if (!v) return { ok: false, errorName: 'NoVideo', errorMessage: 'no video element' };
  try {
    const p = v.play();
    if (p && typeof p.then === 'function') {
      await Promise.race([
        p,
        new Promise((_, reject) => setTimeout(() => {
          const e = new Error('video.play() timed out');
          e.name = 'PlayTimeoutError';
          reject(e);
        }, 4500))
      ]);
    }
    return { ok: true, paused: Boolean(v.paused), currentTime: Number(v.currentTime) || 0 };
  } catch (err) {
    return {
      ok: false,
      errorName: err && err.name ? String(err.name) : 'PlayError',
      errorMessage: err && err.message ? String(err.message) : String(err)
    };
  }
})()`;

export const BG_EXPLICIT_PAUSE_SCRIPT = `(() => {
  ${SHARED_PICK_BEST_VIDEO}
  const v = __sdBgPickVideo();
  if (!v) return { ok: false };
  try { v.pause(); } catch {}
  return { ok: true, paused: Boolean(v.paused), currentTime: Number(v.currentTime) || 0, ended: Boolean(v.ended) };
})()`;
