(() => {
  if (window.__studydeskCaptureLoaded) return;
  window.__studydeskCaptureLoaded = true;

  const OVERLAY_ATTR = 'data-studydesk-overlay';
  const TOOLS_ATTR = 'data-studydesk-tools';
  const TOAST_ATTR = 'data-studydesk-toast';
  const HIGHLIGHT_STYLE_ID = 'studydesk-highlight-style';
  const SYSTEM_FONT =
    '-apple-system, BlinkMacSystemFont, "PingFang SC", "Segoe UI", "Microsoft YaHei", sans-serif';
  const SERIF_FONT = '"Iowan Old Style", "Palatino Linotype", "Songti SC", Georgia, serif';

  let activeSelection = null;
  let tools = null;
  let toolsTimer = null;
  let toastTimer = null;
  let captionCache = null;
  let captionWarmPromise = null;
  let captionWarmKey = '';
  let lessonEpoch = 0;
  let lessonHref = '';
  let lessonMediaSrc = '';
  let lessonStartedPerf = 0;
  let lastSelection = null;
  let lastColor = 'amber';

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function errText(error) {
    if (!error) return '未知错误';
    if (typeof error === 'string') return error;
    return error.message || String(error);
  }

  function round2(value) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? Math.round(numeric * 100) / 100 : null;
  }

  function truncate(text, max) {
    const value = String(text || '');
    return value.length > max ? `${value.slice(0, max)}…` : value;
  }

  function formatTime(seconds) {
    const total = Math.max(0, Math.floor(Number(seconds) || 0));
    const hours = Math.floor(total / 3600);
    const minutes = Math.floor((total % 3600) / 60);
    const secs = String(total % 60).padStart(2, '0');
    if (hours > 0) return `${hours}:${String(minutes).padStart(2, '0')}:${secs}`;
    return `${minutes}:${secs}`;
  }

  // E03: pure timeline builder — turns chronological state samples into
  // continuous rateSegments (2x / pause / seek aware). Kept dependency-free so
  // unit tests can extract and exercise it directly.
  function buildRateSegmentsFromSamples(samples) {
    const round = (value) => Math.round(Number(value) * 100) / 100;
    const list = (Array.isArray(samples) ? samples : [])
      .map((sample) => ({
        wallMs: Number(sample && sample.wallMs),
        videoTime: Number(sample && sample.videoTime),
        playbackRate: Number(sample && sample.playbackRate),
        paused: !!(sample && sample.paused)
      }))
      .filter((sample) => Number.isFinite(sample.wallMs) && Number.isFinite(sample.videoTime))
      .map((sample) => ({
        wallMs: Math.max(0, sample.wallMs),
        videoTime: Math.max(0, sample.videoTime),
        playbackRate: sample.playbackRate > 0 ? sample.playbackRate : 1,
        paused: sample.paused
      }))
      .sort((a, b) => a.wallMs - b.wallMs);
    if (list.length === 0) return [];
    const toleranceFor = (playbackRate, paused, elapsedSec) =>
      paused ? 0.75 : Math.max(1.5, elapsedSec * playbackRate * 0.35 + 0.75);
    const segments = [];
    let open = {
      wallStartMs: list[0].wallMs,
      videoStart: list[0].videoTime,
      playbackRate: list[0].playbackRate,
      paused: list[0].paused
    };
    const closeOpen = (wallEndMs, videoEnd) => {
      const end = Math.max(
        open.videoStart,
        Number.isFinite(Number(videoEnd)) ? Number(videoEnd) : open.videoStart
      );
      segments.push({
        videoStart: round(open.videoStart),
        videoEnd: round(end),
        wallStartMs: Math.round(open.wallStartMs),
        wallEndMs: Math.round(Math.max(open.wallStartMs, wallEndMs)),
        playbackRate: open.playbackRate,
        paused: open.paused
      });
    };
    for (let index = 1; index < list.length; index += 1) {
      const prev = list[index - 1];
      const sample = list[index];
      const elapsedSec = Math.max(0, (sample.wallMs - prev.wallMs) / 1000);
      const expected = prev.paused
        ? prev.videoTime
        : prev.videoTime + elapsedSec * prev.playbackRate;
      const seeked =
        Math.abs(sample.videoTime - expected) >
        toleranceFor(prev.playbackRate, prev.paused, elapsedSec);
      const stateChanged =
        sample.paused !== open.paused || Math.abs(sample.playbackRate - open.playbackRate) > 0.001;
      if (!seeked && !stateChanged) continue;
      if (seeked) {
        // A seek jump must not stretch the old segment: end it at the predicted
        // continuous position just before the jump.
        const openElapsed = Math.max(0, (sample.wallMs - open.wallStartMs) / 1000);
        const predicted = open.paused
          ? open.videoStart
          : open.videoStart + openElapsed * open.playbackRate;
        closeOpen(sample.wallMs, predicted);
      } else {
        closeOpen(sample.wallMs, sample.videoTime);
      }
      open = {
        wallStartMs: sample.wallMs,
        videoStart: sample.videoTime,
        playbackRate: sample.playbackRate,
        paused: sample.paused
      };
    }
    const last = list[list.length - 1];
    const elapsedSinceOpen = Math.max(0, (last.wallMs - open.wallStartMs) / 1000);
    const predictedEnd = open.paused
      ? open.videoStart
      : open.videoStart + elapsedSinceOpen * open.playbackRate;
    const observedClose =
      Math.abs(last.videoTime - predictedEnd) <=
      toleranceFor(open.playbackRate, open.paused, elapsedSinceOpen);
    closeOpen(last.wallMs, observedClose ? last.videoTime : predictedEnd);
    return segments.filter(
      (segment, index) =>
        segments.length === 1 ||
        segment.paused ||
        segment.wallEndMs > segment.wallStartMs ||
        segment.videoEnd > segment.videoStart ||
        index < segments.length - 1
    );
  }

  // E07: per-cue [startSec, endSec] intervals. Inferred ends are capped at
  // min(nextStart, start + 6) so a wide gap is never merged into one interval.
  function buildCaptionIntervals(captions) {
    const round = (value) => Math.round(Number(value) * 100) / 100;
    const entries = (Array.isArray(captions) ? captions : [])
      .map((cue, index) => {
        const start = Number(cue && cue.from);
        const rawEnd = Number(cue && cue.to);
        return {
          index,
          start,
          explicitEnd: Number.isFinite(rawEnd) && rawEnd > start ? rawEnd : null
        };
      })
      .filter((entry) => Number.isFinite(entry.start) && entry.start >= 0)
      .sort((a, b) => a.start - b.start || a.index - b.index);
    const intervals = [];
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index];
      let end;
      if (entry.explicitEnd !== null) {
        end = entry.explicitEnd;
      } else {
        let nextStart = null;
        for (let next = index + 1; next < entries.length; next += 1) {
          if (entries[next].start > entry.start) {
            nextStart = entries[next].start;
            break;
          }
        }
        const capped = entry.start + 6;
        end = nextStart !== null ? Math.min(nextStart, capped) : capped;
        if (!(end > entry.start)) end = capped;
      }
      intervals.push([round(entry.start), round(Math.max(end, entry.start))]);
    }
    return intervals;
  }

  function localDayString() {
    const now = new Date();
    const month = String(now.getMonth() + 1).padStart(2, '0');
    const day = String(now.getDate()).padStart(2, '0');
    return `${now.getFullYear()}-${month}-${day}`;
  }

  function newId(prefix) {
    const source = globalThis.crypto;
    if (source && typeof source.randomUUID === 'function')
      return `${prefix}-${source.randomUUID()}`;
    return `${prefix}-${Date.now()}-${Math.random().toString(16).slice(2, 10)}`;
  }

  function runtimeMessage(message, timeoutMs = 15000) {
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({ ok: false, error: `扩展消息超时（${timeoutMs}ms）` });
      }, timeoutMs);
      const settle = (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value || { ok: false, error: '扩展无响应' });
      };
      try {
        chrome.runtime
          .sendMessage(message)
          .then(settle)
          .catch((error) => settle({ ok: false, error: errText(error) }));
      } catch (error) {
        settle({ ok: false, error: errText(error) });
      }
    });
  }

  function blobToDataUrl(blob) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result || ''));
      reader.onerror = () => reject(reader.error || new Error('FileReader 失败'));
      reader.readAsDataURL(blob);
    });
  }

  const DEEP_MEDIA_SCAN_TTL_MS = 2000;
  let deepMediaScanCache = null;

  function detectEmbeddedPlayerFromFrames(frames) {
    const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
    for (const frame of frames) {
      let width = 0;
      let height = 0;
      try {
        const rect = frame.getBoundingClientRect();
        width = Math.max(0, rect.width);
        height = Math.max(0, rect.height);
      } catch {
        width = 0;
        height = 0;
      }
      // P2 (round 3 #7): ignore 0x0 / tiny tracking or ad iframes — they are
      // not a visible player surface.
      if (width < 160 || height < 90) continue;
      let src = '';
      try {
        src = String(frame.getAttribute('src') || frame.src || '');
      } catch {
        src = '';
      }
      let crossOrigin = false;
      try {
        const doc = frame.contentDocument;
        if (!doc) crossOrigin = true;
      } catch {
        crossOrigin = true;
      }
      if (!crossOrigin && src) {
        try {
          const parsed = new URL(src, location.href);
          if (parsed.origin !== location.origin) crossOrigin = true;
        } catch {
          /* unparseable src: rely on the other signals */
        }
      }
      const area = width * height;
      const large = area >= Math.max(160 * 90, viewportArea * 0.2);
      const playerLike =
        /(player|video|play|course|learn|study|xuexitong|chaoxing|yuketang|icourse|bilibili|embed)/i.test(
          src
        );
      if (crossOrigin || large || playerLike) return true;
    }
    return false;
  }

  /**
   * P2 (round 3 #7): one DOM walk collects videos AND embedded-player frames.
   * No-video pages are cached for a short TTL so periodic ping/page-info/
   * timeline probes do not re-walk the entire tree every second.
   */
  function scanDeepMedia(force = false) {
    const now = Date.now();
    const href = location.href;
    if (
      !force &&
      deepMediaScanCache &&
      deepMediaScanCache.href === href &&
      deepMediaScanCache.videos.length === 0 &&
      now - deepMediaScanCache.at < DEEP_MEDIA_SCAN_TTL_MS
    ) {
      return deepMediaScanCache;
    }
    const videos = [];
    const frames = [];
    const visitedRoots = new Set();
    const walk = (root, depth) => {
      if (!root || depth > 5 || visitedRoots.has(root)) return;
      visitedRoots.add(root);
      let elements = [];
      try {
        elements = Array.from(root.querySelectorAll('*'));
      } catch {
        elements = [];
      }
      for (const element of elements) {
        const tag = element.tagName;
        if (tag === 'VIDEO') {
          if (!videos.includes(element)) videos.push(element);
          continue;
        }
        if (tag === 'IFRAME') {
          frames.push(element);
          let doc = null;
          try {
            doc = element.contentDocument;
          } catch {
            doc = null;
          }
          if (doc) walk(doc, depth + 1);
          continue;
        }
        if (element.shadowRoot) walk(element.shadowRoot, depth + 1);
      }
    };
    walk(document, 0);
    const scan = {
      href,
      at: now,
      videos,
      frames,
      hasEmbeddedPlayer: detectEmbeddedPlayerFromFrames(frames)
    };
    deepMediaScanCache = videos.length === 0 ? scan : null;
    return scan;
  }

  function pickBestVideo(videos) {
    if (!videos.length) return null;
    const playing = videos.find(
      (video) => !video.paused && !video.ended && (video.videoWidth || video.videoHeight)
    );
    if (playing) return playing;
    let best = videos[0];
    let bestArea = -1;
    for (const video of videos) {
      const rect = video.getBoundingClientRect();
      const area = Math.max(0, rect.width) * Math.max(0, rect.height);
      if (area > bestArea) {
        bestArea = area;
        best = video;
      }
    }
    return best;
  }

  function findVideo() {
    return pickBestVideo(scanDeepMedia().videos);
  }

  function currentLessonMediaSrc() {
    const video = findVideo();
    return video ? String(video.currentSrc || video.src || '') : '';
  }

  /**
   * P1-7: every caption extraction/cache is stamped with the current lesson
   * URL + monotonic generation. Switching Bilibili parts (p=2), MOOC hash
   * routes or replacing the player source bumps the generation and drops both
   * the cached cues and any in-flight warm promise from the previous lesson.
   */
  function syncLessonIdentity() {
    const href = location.href;
    const mediaSrc = currentLessonMediaSrc();
    if (!lessonHref) {
      lessonHref = href;
      lessonMediaSrc = mediaSrc;
      lessonEpoch = 0;
      lessonStartedPerf = 0;
    } else if (
      href !== lessonHref ||
      (lessonMediaSrc && mediaSrc && lessonMediaSrc !== mediaSrc)
    ) {
      lessonHref = href;
      lessonMediaSrc = mediaSrc;
      lessonEpoch += 1;
      lessonStartedPerf = performance.now();
      captionCache = null;
      captionWarmPromise = null;
      captionWarmKey = '';
    } else if (!lessonMediaSrc && mediaSrc) {
      lessonMediaSrc = mediaSrc;
    }
    return {
      url: href,
      trackId: href,
      generation: lessonEpoch,
      startedAtPerf: lessonStartedPerf
    };
  }

  function elementText(selector) {
    try {
      const element = document.querySelector(selector);
      if (!element) return '';
      return String(element.textContent || '')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 200);
    } catch {
      return '';
    }
  }

  function firstElementText(selectors) {
    for (const selector of selectors) {
      const text = elementText(selector);
      if (text) return text;
    }
    return '';
  }

  function collectLessonHints() {
    const host = location.hostname.toLowerCase();
    const isBilibili = /(^|\.)bilibili\.com$/i.test(host);
    const isIcourse = /(^|\.)icourse163\.org$/i.test(host);
    const hints = {};
    if (isBilibili) {
      hints.partTitle = firstElementText([
        '.video-pod__item.active .title-txt',
        '.video-pod__item.active .title',
        '.list-box li.on a',
        '.list-box li.on .title',
        '.multi-page-v1 .list-box li.on a',
        '.cur-page'
      ]);
      hints.collectionTitle = firstElementText([
        '.video-pod .video-pod__header .title',
        '.video-pod__header .title',
        '.collection-title',
        '.multi-page-v1 .head-left h2',
        '.multi-page .head-left h2'
      ]);
      hints.pageTitle = firstElementText(['h1.video-title', '.video-title', 'h1']);
    }
    if (isIcourse) {
      hints.lessonTitle = firstElementText([
        '.j-lessonName',
        '.lesson-title',
        '.u-lessonName',
        '.m-lessonName',
        '.j-lesson-title',
        '.lesson-name'
      ]);
      hints.unitTitle = firstElementText([
        '.j-unitName',
        '.unit-title',
        '.u-unitName',
        '.m-unitName',
        '.unit-name'
      ]);
      hints.courseTitle = firstElementText([
        '.u-courName',
        '.course-name',
        '.j-courseName',
        '.m-courName',
        '.course-title'
      ]);
      hints.breadcrumb = firstElementText([
        '.crumbs .current',
        '.m-crumbs .current',
        '.crumb .current',
        '.breadcrumb .active',
        '.path .current'
      ]);
    }
    if (!hints.heading) hints.heading = firstElementText(['h1']);
    return hints;
  }

  function fallbackLessonMeta(rawTitle) {
    const cleaned = String(rawTitle || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 90);
    const value = cleaned || '未命名课程';
    return { site: 'generic', course: value, lessonTitle: value, title: value, partNumber: null };
  }

  function lessonMetaForPage() {
    const rawTitle = document.title;
    const hints = collectLessonHints();
    const lib = globalThis.StudyDeskLessonMeta;
    if (lib && typeof lib.extractLessonMeta === 'function') {
      try {
        const meta = lib.extractLessonMeta({ url: location.href, title: rawTitle, hints });
        if (meta && meta.title) return { meta, hints };
      } catch {
        /* fall back to a conservative cleaned title */
      }
    }
    return { meta: fallbackLessonMeta(rawTitle), hints };
  }

  function collectPageInfo() {
    const mediaScan = scanDeepMedia();
    const videos = mediaScan.videos;
    const video = pickBestVideo(videos);
    const identity = syncLessonIdentity();
    const rawTitle = document.title;
    const lesson = lessonMetaForPage();
    const lessonMeta = lesson.meta;
    const tracks = video
      ? Array.from(video.textTracks).map((track, index) => {
          let cues = null;
          try {
            cues = track.cues ? track.cues.length : null;
          } catch {
            cues = null;
          }
          return {
            index,
            kind: track.kind,
            label: track.label,
            language: track.language,
            mode: track.mode,
            cues
          };
        })
      : [];
    const fullscreenElement = document.fullscreenElement;
    return {
      url: location.href,
      title: lessonMeta.title || rawTitle,
      rawTitle,
      course: lessonMeta.course || lessonMeta.title || rawTitle,
      lessonTitle: lessonMeta.lessonTitle || lessonMeta.title || rawTitle,
      lessonMeta,
      lessonHints: lesson.hints,
      host: location.hostname,
      origin: location.origin,
      t: video ? round2(video.currentTime) : null,
      currentTime: video ? round2(video.currentTime) : null,
      duration:
        video && Number.isFinite(video.duration) && video.duration > 0
          ? round2(video.duration)
          : null,
      paused: video ? video.paused : null,
      ended: video ? video.ended : null,
      playbackRate: video ? video.playbackRate : null,
      muted: video ? video.muted : null,
      volume: video ? video.volume : null,
      videoWidth: video ? video.videoWidth : null,
      videoHeight: video ? video.videoHeight : null,
      videoCount: videos.length,
      hasVideo: !!video,
      hasEmbeddedPlayer: mediaScan.hasEmbeddedPlayer,
      dpr: window.devicePixelRatio,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
      fullscreen: fullscreenElement
        ? { tag: fullscreenElement.tagName, isVideo: fullscreenElement.tagName === 'VIDEO' }
        : null,
      isFullscreen: !!fullscreenElement,
      textTracks: tracks,
      captionSummary: captionSummary(),
      captionTrackId: identity.trackId,
      captionGeneration: identity.generation,
      captionStatus:
        captionCache && captionCache.url === identity.url ? captionCache.status : null,
      captionsTruncated:
        captionCache && captionCache.url === identity.url
          ? captionCache.truncated === true
          : false,
      captionCoverageSeconds:
        captionCache &&
        captionCache.url === identity.url &&
        typeof captionCache.coverageSeconds === 'number'
          ? captionCache.coverageSeconds
          : null,
      captionIntervals:
        captionCache && captionCache.url === identity.url && Array.isArray(captionCache.intervals)
          ? captionCache.intervals
          : null,
      isBilibili: /(^|\.)bilibili\.com$/i.test(location.hostname),
      isIcourse: /(^|\.)icourse163\.org$/i.test(location.hostname),
      at: Date.now()
    };
  }

  function captionSummary() {
    if (!captionCache || captionCache.url !== location.href) return null;
    return {
      status: captionCache.status,
      count: captionCache.captions.length,
      truncated: captionCache.truncated === true,
      coverageSeconds:
        typeof captionCache.coverageSeconds === 'number' ? captionCache.coverageSeconds : null,
      at: captionCache.at
    };
  }

  function decodeBytes(bytes) {
    let text = '';
    try {
      const Decoder = globalThis.TextDecoder;
      if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
        text = new Decoder('utf-16le').decode(bytes);
      } else if (bytes.length >= 2 && bytes[0] === 0xfe && bytes[1] === 0xff) {
        text = new Decoder('utf-16be').decode(bytes);
      } else {
        text = new Decoder('utf-8').decode(bytes);
        const bad = (text.match(/\uFFFD/g) || []).length;
        if (bad > Math.max(2, text.length * 0.02)) {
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
    return text;
  }

  async function fetchText(url, timeoutMs = 8000) {
    const controller = new globalThis.AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(url, {
        credentials: 'omit',
        cache: 'no-store',
        signal: controller.signal
      });
      const buffer = await res.arrayBuffer();
      const bytes = new Uint8Array(buffer);
      return {
        ok: res.ok,
        status: res.status,
        contentType: res.headers.get('content-type') || '',
        bytes: bytes.length,
        text: decodeBytes(bytes).slice(0, 300000)
      };
    } catch (error) {
      return { ok: false, status: 0, contentType: '', bytes: 0, text: '', error: errText(error) };
    } finally {
      clearTimeout(timer);
    }
  }

  function parseTimestamp(input) {
    const value = String(input || '')
      .trim()
      .replace(',', '.');
    const parts = value.split(':');
    if (parts.length === 3) {
      return Number(parts[0]) * 3600 + Number(parts[1]) * 60 + Number(parts[2]);
    }
    if (parts.length === 2) return Number(parts[0]) * 60 + Number(parts[1]);
    const numeric = Number(value);
    return Number.isFinite(numeric) ? numeric : NaN;
  }

  function parseTimedText(text) {
    const cues = [];
    const blocks = String(text || '')
      .replace(/^\uFEFF/, '')
      .replace(/\r/g, '')
      .split(/\n{2,}/);
    for (const block of blocks) {
      const lines = block
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean);
      const timeIndex = lines.findIndex((line) => line.includes('-->'));
      if (timeIndex < 0) continue;
      const match = lines[timeIndex].match(
        /(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{1,3})/
      );
      if (!match) continue;
      const from = parseTimestamp(match[1]);
      const to = parseTimestamp(match[2]);
      const body = lines
        .slice(timeIndex + 1)
        .join(' ')
        .replace(/<[^>]+>/g, '')
        .replace(/\{\\[^}]+\}/g, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (body && Number.isFinite(from) && Number.isFinite(to)) cues.push({ from, to, text: body });
    }
    return cues;
  }

  function parseSubtitlePayload(text, contentType, url) {
    if (!text) return null;
    const trimmed = text.replace(/^\uFEFF/, '').trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const json = JSON.parse(trimmed);
        let list = null;
        if (Array.isArray(json)) list = json;
        else if (Array.isArray(json.body)) list = json.body;
        else if (Array.isArray(json.subtitles)) list = json.subtitles;
        else if (json.data && Array.isArray(json.data.body)) list = json.data.body;
        else if (json.data && Array.isArray(json.data.subtitles)) list = json.data.subtitles;
        if (list && list.length) {
          const cues = list
            .map((item) => ({
              from: Number(item.from ?? item.start ?? item.startTime),
              to: Number(item.to ?? item.end ?? item.endTime),
              text: String(item.content ?? item.text ?? '').trim()
            }))
            .filter((item) => item.text && Number.isFinite(item.from));
          if (cues.length) return { format: 'json', cues, contentType: contentType || '' };
        }
      } catch {
        /* not json */
      }
    }
    if (trimmed.includes('-->')) {
      const cues = parseTimedText(trimmed);
      if (cues.length) {
        return {
          format: /\.srt(?:[?#]|$)/i.test(url || '') ? 'srt' : 'vtt',
          cues,
          contentType: contentType || ''
        };
      }
    }
    return null;
  }

  function detectPlayerLoginPrompt() {
    const player =
      document.querySelector('.bpx-player-container') ||
      document.querySelector('.bpx-player-primary-area');
    const text = player ? player.innerText || '' : '';
    const match = text.match(/登录可享|登录即享|登录后[^\n]{0,20}|请先登录/);
    return { detected: !!match, match: match ? match[0] : null };
  }

  async function extractNativeTracks(video) {
    const tracks = [];
    const captions = [];
    let truncated = false;
    if (!video) return { tracks, captions, truncated };
    for (let index = 0; index < video.textTracks.length; index += 1) {
      const track = video.textTracks[index];
      const beforeMode = track.mode;
      let cues = null;
      try {
        cues = track.cues;
      } catch {
        cues = null;
      }
      if (!cues && beforeMode === 'disabled') {
        try {
          track.mode = 'hidden';
          await sleep(300);
          cues = track.cues;
        } catch {
          cues = null;
        }
      }
      const items = [];
      if (cues) {
        if (cues.length > 3000) truncated = true;
        for (let cueIndex = 0; cueIndex < Math.min(cues.length, 3000); cueIndex += 1) {
          const cue = cues[cueIndex];
          const text = String(cue.text || '')
            .replace(/<[^>]+>/g, '')
            .replace(/\s+/g, ' ')
            .trim();
          if (text) {
            items.push({
              from: cue.startTime,
              to: cue.endTime,
              text,
              source: `video.textTracks[${index}]`
            });
          }
        }
      }
      tracks.push({
        index,
        kind: track.kind,
        label: track.label,
        language: track.language,
        modeBefore: beforeMode,
        modeAfter: track.mode,
        cues: cues ? cues.length : null,
        itemsCount: items.length
      });
      if (items.length) captions.push(...items);
    }
    return { tracks, captions, truncated };
  }

  async function extractBilibili(video, options = {}) {
    const waitMs = Math.min(Math.max(Number(options.waitMs) || 2500, 500), 12000);
    const startedAt = performance.now();
    const snapshot = () => {
      const all = Array.from(
        document.querySelectorAll('.bpx-player-ctrl-subtitle-language-item')
      ).map((element) => ({
        text: String(element.innerText || element.textContent || '').trim(),
        visible: !!(element.offsetWidth || element.offsetHeight || element.getClientRects().length)
      }));
      return { items: all, visible: all.filter((item) => item.visible) };
    };
    let snap = snapshot();
    while (performance.now() - startedAt < waitMs && !snap.visible.length) {
      await sleep(250);
      snap = snapshot();
    }
    if (!snap.visible.length && options.openMenu === true) {
      const button = document.querySelector('.bpx-player-ctrl-subtitle');
      const player = document.querySelector('.bpx-player-container') || video;
      try {
        if (player) {
          player.dispatchEvent(new window.MouseEvent('mouseover', { bubbles: true }));
          player.dispatchEvent(new window.MouseEvent('mousemove', { bubbles: true }));
        }
      } catch {
        /* ignore */
      }
      await sleep(350);
      if (button) {
        try {
          button.click();
        } catch {
          /* ignore */
        }
        await sleep(700);
      }
      snap = snapshot();
    }
    let clicked = null;
    if (snap.visible.length) {
      const preferred = [
        '中文（简体）',
        '中文(简体)',
        '中文（中国）',
        '中文',
        'English',
        'English(US)'
      ];
      let target = null;
      for (const label of preferred) {
        target = snap.visible.find((item) => item.text === label);
        if (target) break;
      }
      if (!target) target = snap.visible[0];
      if (target) {
        const elements = Array.from(
          document.querySelectorAll('.bpx-player-ctrl-subtitle-language-item')
        );
        const match = elements.find(
          (element) =>
            String(element.innerText || element.textContent || '').trim() === target.text &&
            !!(element.offsetWidth || element.offsetHeight || element.getClientRects().length)
        );
        if (match) {
          try {
            match.click();
            clicked = target.text;
            await sleep(1500);
          } catch {
            /* ignore */
          }
        }
      }
    }
    const loginPrompt = detectPlayerLoginPrompt();
    return {
      visibleAtWaitEnd: snap.visible.length,
      itemCount: snap.items.length,
      clicked,
      loginGated: snap.visible.length === 0 && (loginPrompt.detected || snap.items.length > 0),
      loginPromptDetected: loginPrompt.detected
    };
  }

  function collectResourceUrls(sincePerf = 0) {
    try {
      return performance
        .getEntriesByType('resource')
        .filter((entry) => !sincePerf || entry.startTime >= sincePerf)
        .map((entry) => entry.name)
        .filter((name) => typeof name === 'string' && name);
    } catch {
      return [];
    }
  }

  async function extractCaptions(options = {}) {
    const identity = syncLessonIdentity();
    const startUrl = identity.url;
    const startTrackId = identity.trackId;
    const startGeneration = identity.generation;
    const deep = options.deep !== false;
    const waitMs = Math.min(Math.max(Number(options.waitMs ?? (deep ? 2500 : 800)), 300), 12000);
    const video = findVideo();
    const collected = [];
    const native = await extractNativeTracks(video);
    collected.push(...native.captions.map((cue) => ({ ...cue, source: cue.source || 'native' })));
    const isBilibili = /(^|\.)bilibili\.com$/i.test(location.hostname);
    const bilibili =
      isBilibili && deep
        ? await extractBilibili(video, { waitMs, openMenu: options.openMenu === true })
        : null;
    const localResources = collectResourceUrls(identity.startedAtPerf);
    let mainResources = [];
    if (deep) {
      const perf = await runtimeMessage({ type: 'SD_BG_MAIN_WORLD_PERF' }, 3000);
      if (perf && perf.ok && Array.isArray(perf.resources)) mainResources = perf.resources;
    }
    const resources = Array.from(new Set([...localResources, ...mainResources]));
    const candidates = resources
      .filter(
        (url) =>
          !/\/x\/v2\/subtitle\/web\/view/i.test(url) &&
          /aisubtitle|\/bfs\/(ai_)?subtitle\/|\.(?:srt|vtt)(?:[?#]|$)/i.test(url)
      )
      .slice(0, 6);
    for (const url of candidates) {
      const attempt = await fetchText(url, 5000);
      let parsed = attempt.text
        ? parseSubtitlePayload(attempt.text, attempt.contentType, url)
        : null;
      if (!parsed && deep) {
        const main = await runtimeMessage({ type: 'SD_BG_MAIN_WORLD_FETCH', url }, 6000);
        if (main && main.text)
          parsed = parseSubtitlePayload(main.text, main.contentType || '', url);
      }
      if (parsed) collected.push(...parsed.cues.map((cue) => ({ ...cue, source: url })));
    }
    // P1-7: if the SPA switched parts or the player changed while we were
    // awaiting subtitle resources / main-world fetches, discard the whole
    // extraction instead of tagging Lesson A's cues with Lesson B's URL.
    const afterIdentity = syncLessonIdentity();
    if (afterIdentity.url !== startUrl || afterIdentity.generation !== startGeneration) {
      return {
        ok: false,
        stale: true,
        url: startUrl,
        trackId: startTrackId,
        generation: startGeneration,
        status: 'stale_lesson',
        captions: [],
        captionCount: 0,
        captionsTruncated: false,
        captionCoverageSeconds: null,
        captionIntervals: [],
        nativeTracks: native.tracks.length,
        bilibili: null,
        at: Date.now()
      };
    }
    const seen = new Set();
    const unique = collected.filter((cue) => {
      const key = `${Math.round(Number(cue.from) * 1000)}|${Math.round(Number(cue.to) * 1000)}|${cue.text}`;
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    // E07: report truncation and real coverage span so a 1-line intro caption
    // cannot make the server think the whole recording is transcribed.
    const truncated = native.truncated === true || unique.length > 3000;
    const captions = unique
      .slice(0, 3000)
      .map((cue) => {
        const from = round2(cue.from);
        const to = Number.isFinite(Number(cue.to)) ? round2(cue.to) : undefined;
        const text = String(cue.text || '')
          .replace(/\s+/g, ' ')
          .trim();
        return to === undefined ? { from, text } : { from, to, text };
      })
      .filter((cue) => cue.text && cue.from !== null);
    let coverageSeconds = null;
    for (const cue of captions) {
      const from = Number(cue.from);
      const to = Number.isFinite(Number(cue.to)) ? Number(cue.to) : from;
      if (!Number.isFinite(from)) continue;
      if (coverageSeconds === null) {
        coverageSeconds = { min: from, max: Math.max(from, to) };
      } else {
        coverageSeconds.min = Math.min(coverageSeconds.min, from);
        coverageSeconds.max = Math.max(coverageSeconds.max, to);
      }
    }
    const captionCoverageSeconds =
      coverageSeconds === null
        ? null
        : round2(Math.max(0, coverageSeconds.max - coverageSeconds.min));
    const captionIntervals = buildCaptionIntervals(captions);
    let status = 'no_captions';
    if (captions.length) status = 'ok';
    else if (bilibili && (bilibili.loginGated || bilibili.visibleAtWaitEnd === 0)) {
      status = 'blocked_login';
    }
    captionCache = {
      url: startUrl,
      trackId: startTrackId,
      generation: startGeneration,
      at: Date.now(),
      status,
      captions,
      truncated,
      intervals: captionIntervals,
      coverageSeconds: captionCoverageSeconds
    };
    return {
      ok: true,
      url: startUrl,
      trackId: startTrackId,
      generation: startGeneration,
      title: document.title,
      status,
      captions,
      captionCount: captions.length,
      captionsTruncated: truncated,
      captionCoverageSeconds,
      captionIntervals,
      nativeTracks: native.tracks.length,
      bilibili: bilibili
        ? {
            loginGated: bilibili.loginGated,
            visibleItems: bilibili.visibleAtWaitEnd,
            clicked: bilibili.clicked
          }
        : null,
      at: captionCache.at
    };
  }

  function captionMeta() {
    const identity = syncLessonIdentity();
    if (!captionCache || captionCache.url !== identity.url) {
      return {
        captions: [],
        intervals: [],
        truncated: false,
        coverageSeconds: null,
        trackId: identity.trackId,
        generation: identity.generation,
        status: null
      };
    }
    return {
      captions: captionCache.captions,
      intervals: Array.isArray(captionCache.intervals) ? captionCache.intervals : [],
      truncated: captionCache.truncated === true,
      coverageSeconds:
        typeof captionCache.coverageSeconds === 'number' ? captionCache.coverageSeconds : null,
      trackId: captionCache.trackId || identity.trackId,
      generation:
        typeof captionCache.generation === 'number'
          ? captionCache.generation
          : identity.generation,
      status: captionCache.status || null
    };
  }

  function quickCaptions() {
    syncLessonIdentity();
    if (
      captionCache &&
      captionCache.url === location.href &&
      Date.now() - captionCache.at < 120000
    ) {
      return captionCache.captions;
    }
    return [];
  }

  function warmCaptions() {
    const identity = syncLessonIdentity();
    if (
      captionCache &&
      captionCache.url === identity.url &&
      Date.now() - captionCache.at < 30000
    ) {
      return Promise.resolve(captionCache);
    }
    const key = `${identity.trackId}#${identity.generation}`;
    if (captionWarmPromise && captionWarmKey === key) return captionWarmPromise;
    captionWarmKey = key;
    const task = extractCaptions({ deep: true, waitMs: 1200, openMenu: false })
      .catch(() => null)
      .finally(() => {
        if (captionWarmPromise === task) {
          captionWarmPromise = null;
          captionWarmKey = '';
        }
        if (tools) updateTools();
      });
    captionWarmPromise = task;
    return captionWarmPromise;
  }

  // E03: recording-time rate/pause/seek timeline. Event listeners plus a 1s
  // heartbeat feed concise samples into the pure builder above.
  const MAX_RATE_SAMPLES = 1200;
  const MAX_RATE_SEGMENTS = 4000;
  let rateTimeline = null;

  function videoClockSnapshot(video) {
    if (!video) return null;
    const currentTime = Number(video.currentTime);
    if (!Number.isFinite(currentTime)) return null;
    const rate = Number(video.playbackRate);
    return {
      videoTime: round2(Math.max(0, currentTime)),
      playbackRate: Number.isFinite(rate) && rate > 0 ? rate : 1,
      paused: video.paused === true
    };
  }

  function bindRateTimelineVideo(timeline, video) {
    if (!timeline || !video || timeline.video === video) return;
    timeline.video = video;
    for (const type of ['ratechange', 'pause', 'play', 'seeked']) {
      const handler = () => sampleRateTimeline(timeline, type);
      try {
        video.addEventListener(type, handler);
        timeline.listeners.push([video, type, handler]);
      } catch {
        /* ignore listener errors on synthetic videos */
      }
    }
  }

  function compactRateTimeline(timeline) {
    if (!timeline || timeline.samples.length < MAX_RATE_SAMPLES) return;
    const last = timeline.samples[timeline.samples.length - 1];
    timeline.segments.push(...buildRateSegmentsFromSamples(timeline.samples));
    if (timeline.segments.length > MAX_RATE_SEGMENTS) {
      timeline.segments.splice(0, timeline.segments.length - MAX_RATE_SEGMENTS);
    }
    timeline.samples = last ? [last] : [];
  }

  function sampleRateTimeline(timeline, reason) {
    if (!timeline) return;
    let video = timeline.video;
    if (!video || video.isConnected === false) {
      const found = findVideo();
      if (found) bindRateTimelineVideo(timeline, found);
      video = timeline.video;
    }
    const snapshot = videoClockSnapshot(video);
    if (!snapshot) return;
    const wallMs = Date.now();
    const samples = timeline.samples;
    const last = samples.length > 0 ? samples[samples.length - 1] : null;
    if (last) {
      const elapsedSec = Math.max(0, (wallMs - last.wallMs) / 1000);
      const expected = last.paused
        ? last.videoTime
        : last.videoTime + elapsedSec * last.playbackRate;
      const tolerance = last.paused
        ? 0.75
        : Math.max(1.5, elapsedSec * last.playbackRate * 0.35 + 0.75);
      const seeked = Math.abs(snapshot.videoTime - expected) > tolerance;
      const changed =
        snapshot.paused !== last.paused ||
        Math.abs(snapshot.playbackRate - last.playbackRate) > 0.001;
      const boundary = reason !== 'heartbeat';
      if (!seeked && !changed && !boundary) return;
      if (
        reason === 'stop' &&
        wallMs === last.wallMs &&
        snapshot.videoTime === last.videoTime &&
        snapshot.paused === last.paused &&
        snapshot.playbackRate === last.playbackRate
      ) {
        return;
      }
    }
    samples.push({
      wallMs,
      videoTime: snapshot.videoTime,
      playbackRate: snapshot.playbackRate,
      paused: snapshot.paused
    });
    if (samples.length >= MAX_RATE_SAMPLES) compactRateTimeline(timeline);
  }

  function startRateTimeline(options = {}) {
    stopRateTimeline();
    const timeline = {
      sessionId: typeof options.sessionId === 'string' ? options.sessionId : null,
      startedAtMs: Date.now(),
      video: null,
      samples: [],
      segments: [],
      listeners: [],
      timer: null
    };
    rateTimeline = timeline;
    bindRateTimelineVideo(timeline, findVideo());
    sampleRateTimeline(timeline, 'start');
    timeline.timer = setInterval(() => sampleRateTimeline(timeline, 'heartbeat'), 1000);
    return {
      ok: true,
      tracking: !!timeline.video,
      sessionId: timeline.sessionId,
      startedAtMs: timeline.startedAtMs,
      hasVideo: !!timeline.video
    };
  }

  function stopRateTimeline() {
    const timeline = rateTimeline;
    rateTimeline = null;
    if (!timeline) return [];
    if (timeline.timer) clearInterval(timeline.timer);
    for (const [target, type, handler] of timeline.listeners) {
      try {
        target.removeEventListener(type, handler);
      } catch {
        /* ignore */
      }
    }
    sampleRateTimeline(timeline, 'stop');
    const combined = [...timeline.segments, ...buildRateSegmentsFromSamples(timeline.samples)];
    return combined.slice(0, MAX_RATE_SEGMENTS);
  }

  async function cropScreenshot(dataUrl, rectCss) {
    const blob = await (await fetch(dataUrl)).blob();
    const bitmap = await window.createImageBitmap(blob);
    const viewport = { width: window.innerWidth, height: window.innerHeight };
    const observedScaleX = viewport.width > 0 ? bitmap.width / viewport.width : 1;
    const observedScaleY = viewport.height > 0 ? bitmap.height / viewport.height : 1;
    // 统一用宽度推导 scale：captureVisibleTab 的截图尺寸不一定等于 innerWidth×dpr，
    // 设备像素是正方形，X/Y 分开缩放会把裁切图拉变形。
    const scale = observedScaleX;
    const scaleX = scale;
    const scaleY = scale;
    const desiredRight = Math.round((rectCss.x + rectCss.width) * scale);
    const desiredBottom = Math.round((rectCss.y + rectCss.height) * scale);
    const sx = Math.max(0, Math.min(bitmap.width - 1, Math.round(rectCss.x * scale)));
    const sy = Math.max(0, Math.min(bitmap.height - 1, Math.round(rectCss.y * scale)));
    const sw = Math.max(1, Math.min(bitmap.width - sx, desiredRight - sx));
    const sh = Math.max(1, Math.min(bitmap.height - sy, desiredBottom - sy));
    let outBlob;
    let used = 'OffscreenCanvas';
    if (typeof window.OffscreenCanvas === 'function') {
      const canvas = new window.OffscreenCanvas(sw, sh);
      const context = canvas.getContext('2d');
      if (!context) throw new Error('无法创建离屏画布上下文');
      context.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
      outBlob = await canvas.convertToBlob({ type: 'image/png' });
    } else {
      used = 'HTMLCanvasElement';
      const canvas = document.createElement('canvas');
      canvas.width = sw;
      canvas.height = sh;
      const context = canvas.getContext('2d');
      if (!context) throw new Error('无法创建画布上下文');
      context.drawImage(bitmap, sx, sy, sw, sh, 0, 0, sw, sh);
      outBlob = await new Promise((resolve) =>
        canvas.toBlob((result) => resolve(result), 'image/png')
      );
    }
    if (!outBlob) throw new Error('裁切结果为空');
    const croppedDataUrl = await blobToDataUrl(outBlob);
    const screenshot = { width: bitmap.width, height: bitmap.height };
    try {
      bitmap.close();
    } catch {
      /* ignore */
    }
    return {
      dataUrl: croppedDataUrl,
      pngBytes: outBlob.size,
      width: sw,
      height: sh,
      used,
      rect: {
        css: rectCss,
        device: { x: sx, y: sy, width: sw, height: sh },
        dpr: window.devicePixelRatio,
        scaleX,
        scaleY,
        scaleSource: 'width',
        observedScaleX,
        observedScaleY,
        scaleMismatch: Math.abs(observedScaleX - observedScaleY) > 0.02,
        clippedByScreenshot: desiredRight > bitmap.width || desiredBottom > bitmap.height,
        viewport,
        screenshot,
        output: { width: sw, height: sh }
      }
    };
  }

  function showPageToast(text, tone = 'ok') {
    if (toastTimer) {
      clearTimeout(toastTimer);
      toastTimer = null;
    }
    const existing = document.querySelector(`[${TOAST_ATTR}]`);
    if (existing) existing.remove();
    const host = document.createElement('div');
    host.setAttribute(TOAST_ATTR, '1');
    host.style.cssText =
      'position:fixed;left:50%;bottom:28px;transform:translateX(-50%);z-index:2147483647;pointer-events:none;';
    const root = host.attachShadow({ mode: 'open' });
    const accent = tone === 'error' ? '#a83b0e' : '#1f6f5c';
    root.innerHTML = `<style>
      :host { all: initial; }
      .toast { display: flex; align-items: center; gap: 8px; max-width: 540px; background: #fffdf9; color: #2a2318; border: 1px solid #e7ddcc; border-left: 4px solid ${accent}; border-radius: 10px; padding: 10px 14px; font: 13px/1.45 ${SYSTEM_FONT}; box-shadow: 0 10px 30px rgba(43, 33, 18, 0.22); }
    </style><div class="toast" role="status"></div>`;
    root.querySelector('.toast').textContent = text;
    document.documentElement.appendChild(host);
    toastTimer = setTimeout(() => {
      toastTimer = null;
      try {
        host.remove();
      } catch {
        /* ignore */
      }
    }, 2800);
  }

  function startRegionSelection(msg = {}) {
    if (activeSelection) activeSelection.cancel('replaced');
    return new Promise((resolve) => {
      const label = msg.label || `region-${Date.now()}`;
      const host = document.createElement('div');
      host.setAttribute(OVERLAY_ATTR, '1');
      host.style.cssText = 'position:fixed;inset:0;z-index:2147483647;';
      const root = host.attachShadow({ mode: 'open' });
      root.innerHTML = `<style>
        :host { all: initial; }
        .shade { position: fixed; inset: 0; z-index: 1; background: rgba(43, 33, 18, 0.42); cursor: crosshair; user-select: none; }
        .sel { position: fixed; z-index: 2; display: none; box-sizing: border-box; border: 2px solid #1f6f5c; background: rgba(31, 111, 92, 0.14); box-shadow: 0 0 0 9999px rgba(43, 33, 18, 0.36); pointer-events: none; }
        .sel-tag { position: absolute; left: -2px; top: -32px; background: #1f6f5c; color: #fffdf9; font: 600 12px/1.2 ${SYSTEM_FONT}; padding: 5px 8px; border-radius: 6px; white-space: nowrap; letter-spacing: 0.01em; }
        .bar { position: fixed; z-index: 3; left: 50%; top: 16px; transform: translateX(-50%); display: flex; align-items: center; gap: 10px; background: #fffdf9; border: 1px solid #e7ddcc; border-radius: 999px; padding: 6px 14px 6px 8px; box-shadow: 0 10px 28px rgba(43, 33, 18, 0.2); font: 13px/1.35 ${SYSTEM_FONT}; color: #2a2318; white-space: nowrap; }
        .note { border: 1px solid #d8cab2; border-radius: 999px; background: #faf6ef; color: #2a2318; font: inherit; padding: 6px 12px; width: 220px; outline: none; }
        .note:focus { border-color: #1f6f5c; box-shadow: 0 0 0 2px rgba(31, 111, 92, 0.22); }
        .note::placeholder { color: #7a6c56; }
        .hint { color: #5c503d; }
        kbd { font: 600 11px/1 ui-monospace, SFMono-Regular, Menlo, monospace; background: #f1e9da; border: 1px solid #d8cab2; border-radius: 4px; padding: 2px 4px; color: #4b4030; }
      </style>
      <div class="bar">
        <input class="note" maxlength="200" placeholder="一句话笔记（可选）" aria-label="一句话笔记（可选）" />
        <span class="hint">拖拽框选 · <kbd>Esc</kbd> 取消</span>
      </div>
      <div class="shade"></div>
      <div class="sel"><span class="sel-tag"></span></div>`;
      const fullscreenElement = document.fullscreenElement;
      const parent =
        fullscreenElement && fullscreenElement.tagName !== 'VIDEO'
          ? fullscreenElement
          : document.documentElement;
      parent.appendChild(host);
      const shade = root.querySelector('.shade');
      const sel = root.querySelector('.sel');
      const selTag = root.querySelector('.sel-tag');
      const bar = root.querySelector('.bar');
      const noteInput = root.querySelector('.note');
      let startX = 0;
      let startY = 0;
      let curX = 0;
      let curY = 0;
      let dragging = false;
      let finished = false;
      let selectionViewport = null;
      let selectionUrl = '';

      const cleanup = () => {
        window.removeEventListener('keydown', onKey, true);
        window.removeEventListener('pointermove', onMove, true);
        window.removeEventListener('pointerup', onUp, true);
        try {
          host.remove();
        } catch {
          /* ignore */
        }
      };
      const rectFromPoints = () => {
        const left = Math.max(0, Math.min(startX, curX));
        const top = Math.max(0, Math.min(startY, curY));
        const right = Math.min(window.innerWidth, Math.max(startX, curX));
        const bottom = Math.min(window.innerHeight, Math.max(startY, curY));
        return {
          x: Math.round(left),
          y: Math.round(top),
          width: Math.max(0, Math.round(right - left)),
          height: Math.max(0, Math.round(bottom - top))
        };
      };
      const update = () => {
        const rect = rectFromPoints();
        sel.style.display = 'block';
        sel.style.left = `${rect.x}px`;
        sel.style.top = `${rect.y}px`;
        sel.style.width = `${rect.width}px`;
        sel.style.height = `${rect.height}px`;
        if (rect.y < 44) {
          selTag.style.top = '4px';
          selTag.style.left = '4px';
        } else {
          selTag.style.top = '-32px';
          selTag.style.left = '-2px';
        }
        const dpr = window.devicePixelRatio || 1;
        selTag.textContent = `${rect.width} × ${rect.height} CSS px · 约 ${Math.round(rect.width * dpr)} × ${Math.round(rect.height * dpr)} 设备像素`;
      };
      const cancel = (reason) => {
        if (finished) return;
        finished = true;
        cleanup();
        activeSelection = null;
        resolve({ ok: false, cancelled: true, reason, label });
      };
      const onKey = (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopPropagation();
          cancel('escape');
        }
      };
      const onDown = (event) => {
        if (event.button !== 0) return;
        dragging = true;
        startX = curX = event.clientX;
        startY = curY = event.clientY;
        // P2-1/P1-6: freeze the viewport/zoom (and page URL) at selection
        // start; any drift before capture aborts instead of cropping wrong
        // pixels from another layout/page.
        selectionViewport = {
          width: window.innerWidth,
          height: window.innerHeight,
          dpr: window.devicePixelRatio
        };
        selectionUrl = location.href;
        shade.style.display = 'none';
        bar.style.display = 'none';
        update();
        event.preventDefault();
        event.stopPropagation();
      };
      const onMove = (event) => {
        if (!dragging) return;
        curX = event.clientX;
        curY = event.clientY;
        update();
        event.preventDefault();
      };
      const onUp = async (event) => {
        if (!dragging) return;
        dragging = false;
        curX = event.clientX;
        curY = event.clientY;
        const rectCss = rectFromPoints();
        if (rectCss.width < 8 || rectCss.height < 8) {
          cancel('too_small');
          showPageToast('选区太小已取消（宽高至少 8px），请重新框选。', 'error');
          return;
        }
        if (finished) return;
        finished = true;
        const note = noteInput.value.trim();
        cleanup();
        activeSelection = null;
        try {
          await sleep(160);
          const cap = await runtimeMessage({ type: 'SD_BG_REGION_CAPTURE_REQUEST' }, 15000);
          if (!cap || !cap.ok || !cap.dataUrl) {
            const reason = (cap && cap.error) || 'captureVisibleTab 未返回画面';
            showPageToast(`截图失败：${reason}`, 'error');
            resolve({ ok: false, stage: 'capture', error: reason, label });
            return;
          }
          const crop = await cropScreenshot(cap.dataUrl, rectCss);
          const currentViewport = {
            width: window.innerWidth,
            height: window.innerHeight,
            dpr: window.devicePixelRatio
          };
          const currentUrl = location.href;
          const viewportChanged =
            !!selectionViewport &&
            (Math.abs(selectionViewport.width - currentViewport.width) > 1 ||
              Math.abs(selectionViewport.height - currentViewport.height) > 1 ||
              Math.abs(Number(selectionViewport.dpr) - Number(currentViewport.dpr)) > 0.001);
          const captureTargetChanged =
            viewportChanged || Boolean(selectionUrl && selectionUrl !== currentUrl);
          if (captureTargetChanged) {
            showPageToast('框选期间页面或视口已变化，已取消本次框选，请重新框选。', 'error');
            resolve({
              ok: false,
              stage: 'capture',
              error: '框选期间页面或视口已变化',
              label,
              captureTargetChanged: true
            });
            return;
          }
          const pageInfo = collectPageInfo();
          const captions = quickCaptions();
          const captionInfo = captionMeta();
          const payload = {
            label,
            track: 'manual',
            note,
            selectionViewport,
            currentViewport,
            captureTargetChanged: false,
            selectionUrl,
            currentUrl,
            // D11: capture time of the screenshot (not the later upload time).
            capturedAt:
              typeof cap.capturedAt === 'string' && cap.capturedAt
                ? cap.capturedAt
                : new Date().toISOString(),
            url: pageInfo.url,
            title: pageInfo.title,
            rawTitle: pageInfo.rawTitle,
            course: pageInfo.course,
            lessonTitle: pageInfo.lessonTitle,
            lessonMeta: pageInfo.lessonMeta,
            lessonHints: pageInfo.lessonHints,
            t: pageInfo.t,
            rect: crop.rect,
            image: crop.dataUrl,
            pngBytes: crop.pngBytes,
            captions,
            captionsTruncated: captionInfo.truncated,
            captionCoverageSeconds: captionInfo.coverageSeconds,
            captionIntervals: captionInfo.intervals,
            pageInfo,
            stats: {
              method: 'content overlay → captureVisibleTab → uniform-width-scale crop',
              cropUsed: crop.used,
              captureMs: cap.ms,
              screenshotDataUrlLength: cap.dataUrl.length,
              overlayRemovedBeforeCapture: true,
              captionCount: captions.length,
              hasNote: note.length > 0
            }
          };
          const done = await runtimeMessage({ type: 'SD_BG_REGION_CAPTURE_DONE', payload }, 35000);
          if (done && done.ok) {
            const anchor = done.anchor ? ` · ${done.anchor}` : '';
            const noteSuffix = note ? ` · 「${truncate(note, 18)}」` : '';
            showPageToast(`已落卡${anchor}${noteSuffix}`, 'ok');
          } else {
            showPageToast(`落卡失败：${(done && done.error) || '未知错误'}`, 'error');
          }
          resolve({ ok: !!(done && done.ok), label, rect: crop.rect, done });
        } catch (error) {
          showPageToast(`框选截图失败：${errText(error)}`, 'error');
          resolve({ ok: false, stage: 'crop_or_upload', error: errText(error), label });
        }
      };
      window.addEventListener('keydown', onKey, true);
      window.addEventListener('pointermove', onMove, true);
      window.addEventListener('pointerup', onUp, true);
      shade.addEventListener('pointerdown', onDown, true);
      activeSelection = { cancel };
      void warmCaptions();
      try {
        noteInput.focus({ preventScroll: true });
      } catch {
        /* ignore */
      }
    });
  }

  function ensureHighlightStyle() {
    if (document.getElementById(HIGHLIGHT_STYLE_ID)) return;
    const style = document.createElement('style');
    style.id = HIGHLIGHT_STYLE_ID;
    style.textContent = `
      mark.sd-hl { color: inherit; background: transparent; border-radius: 3px; padding: 0 1px; -webkit-box-decoration-break: clone; box-decoration-break: clone; }
      mark.sd-hl-amber { background: linear-gradient(transparent 10%, rgba(243, 202, 92, 0.46) 10%, rgba(243, 202, 92, 0.46) 92%, transparent 92%); }
      mark.sd-hl-sage { background: linear-gradient(transparent 10%, rgba(132, 186, 163, 0.44) 10%, rgba(132, 186, 163, 0.44) 92%, transparent 92%); }
      mark.sd-hl[data-sd-annotation] { cursor: pointer; }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function wrapRangeWithHighlight(range, color, annotationId) {
    ensureHighlightStyle();
    const mark = document.createElement('mark');
    mark.className = `sd-hl sd-hl-${color}`;
    mark.setAttribute('data-sd-annotation', annotationId);
    try {
      range.surroundContents(mark);
    } catch {
      const fragment = range.extractContents();
      mark.appendChild(fragment);
      range.insertNode(mark);
    }
    return mark;
  }

  function buildSelector(range) {
    try {
      const node = range.startContainer;
      const element = node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
      if (!element) return '';
      const parts = [];
      let current = element;
      let depth = 0;
      while (
        current &&
        current !== document.body &&
        current !== document.documentElement &&
        depth < 6
      ) {
        let part = current.tagName.toLowerCase();
        if (current.id) {
          part += `#${current.id}`;
          parts.unshift(part);
          break;
        }
        const parent = current.parentElement;
        if (parent) {
          const siblings = Array.from(parent.children).filter(
            (child) => child.tagName === current.tagName
          );
          if (siblings.length > 1) part += `:nth-of-type(${siblings.indexOf(current) + 1})`;
        }
        parts.unshift(part);
        current = current.parentElement;
        depth += 1;
      }
      const textOffset = node.nodeType === Node.TEXT_NODE ? range.startOffset : 0;
      return `${parts.join(' > ')}::text@${textOffset}`;
    } catch {
      return '';
    }
  }

  function currentVideoTime() {
    const video = findVideo();
    return video ? round2(video.currentTime) : null;
  }

  function buildAnnotation({ kind, quote, comment, selector, color, anchorSeconds }) {
    const lesson = lessonMetaForPage();
    const lessonMeta = lesson.meta;
    return {
      id: newId('ann'),
      day: localDayString(),
      url: location.href,
      title: lessonMeta.title,
      course: lessonMeta.title || document.title,
      courseName: lessonMeta.course,
      lessonTitle: lessonMeta.lessonTitle,
      rawTitle: document.title,
      lessonHints: lesson.hints,
      kind,
      quote,
      comment,
      selector,
      color,
      anchorSeconds,
      createdAt: new Date().toISOString()
    };
  }

  function updateToolsSelection() {
    if (!tools) return;
    const quoteElement = tools.root.querySelector('[data-role="quote"]');
    if (!quoteElement) return;
    if (lastSelection && lastSelection.text) {
      quoteElement.textContent = `「${truncate(lastSelection.text, 80)}」`;
      quoteElement.classList.add('has-quote');
    } else {
      quoteElement.textContent = '在页面里选中一段文字，再点下方高亮 / 批注 / 摘录…';
      quoteElement.classList.remove('has-quote');
    }
  }

  function setToolStatus(text, tone = 'info') {
    if (!tools) return;
    const status = tools.root.querySelector('[data-role="status"]');
    if (!status) return;
    status.textContent = text;
    status.dataset.tone = tone;
  }

  function updateTools() {
    if (!tools) return;
    const video = findVideo();
    const videoState = tools.root.querySelector('[data-role="vstate"]');
    if (videoState) {
      if (video) {
        const rate = Number(video.playbackRate) || 1;
        videoState.textContent = `${formatTime(video.currentTime)} / ${
          Number.isFinite(video.duration) ? formatTime(video.duration) : '—'
        } · ${rate}x`;
      } else {
        videoState.textContent = '未检测到视频';
      }
    }
    const toggle = tools.root.querySelector('[data-video="toggle"]');
    if (toggle) toggle.textContent = video && !video.paused ? '暂停' : '播放';
    for (const button of tools.root.querySelectorAll('[data-video="rate"]')) {
      const active =
        !!video && Math.abs(Number(video.playbackRate) - Number(button.dataset.rate)) < 0.01;
      button.classList.toggle('active', active);
      button.setAttribute('aria-pressed', active ? 'true' : 'false');
    }
    const capChip = tools.root.querySelector('[data-role="cap"]');
    if (capChip) {
      const summary = captionSummary();
      if (summary && summary.status === 'ok') capChip.textContent = `字幕：${summary.count} 条`;
      else if (summary && summary.status === 'blocked_login')
        capChip.textContent = '字幕：需登录后抓取';
      else if (summary) capChip.textContent = '字幕：未发现';
      else capChip.textContent = '字幕：未抓取';
    }
    updateToolsSelection();
  }

  function handleVideoControl(action, rate) {
    const video = findVideo();
    if (!video) {
      setToolStatus('当前页面未检测到 <video> 播放器', 'warn');
      return;
    }
    if (action === 'toggle') {
      if (video.paused) {
        const playing = video.play();
        if (playing && typeof playing.catch === 'function') playing.catch(() => undefined);
      } else {
        video.pause();
      }
    } else if (action === 'rate') {
      try {
        video.playbackRate = Number(rate) || 1;
      } catch {
        setToolStatus('当前播放器不支持修改倍速', 'warn');
      }
    } else if (action === 'back10') {
      video.currentTime = Math.max(0, video.currentTime - 10);
    }
    updateTools();
  }

  function closePageTools() {
    if (toolsTimer) {
      clearInterval(toolsTimer);
      toolsTimer = null;
    }
    if (tools) {
      document.removeEventListener('selectionchange', onSelectionChange);
      try {
        tools.host.remove();
      } catch {
        /* ignore */
      }
      tools = null;
    }
  }

  function onSelectionChange() {
    const selection = window.getSelection();
    const text = selection ? selection.toString().replace(/\s+/g, ' ').trim() : '';
    if (selection && !selection.isCollapsed && selection.rangeCount > 0 && text) {
      lastSelection = { range: selection.getRangeAt(0).cloneRange(), text };
    }
    updateToolsSelection();
  }

  async function handleSelectionAction(action) {
    if (!tools) return;
    const selected = lastSelection;
    const quote = selected ? selected.text.replace(/\s+/g, ' ').trim().slice(0, 2000) : '';
    if (!quote) {
      setToolStatus('请先在页面里选中一段文字，再点高亮 / 批注 / 摘录。', 'error');
      return;
    }
    const noteInput = tools.root.querySelector('[data-role="note"]');
    const comment = noteInput ? noteInput.value.trim().slice(0, 500) : '';
    let kind = 'highlight';
    let color = lastColor;
    let commentText = comment;
    if (action === 'amber' || action === 'sage') {
      color = action;
      lastColor = action;
      kind = 'highlight';
    } else if (action === 'annotate') {
      if (!comment) {
        setToolStatus('请先在「批注 / 摘录」输入框写下批注内容。', 'error');
        if (noteInput) noteInput.focus();
        return;
      }
      kind = 'note';
      commentText = comment;
    } else if (action === 'excerpt') {
      kind = 'bookmark';
      commentText = comment || '摘录到速记';
    }
    const annotation = buildAnnotation({
      kind,
      quote,
      comment: commentText,
      selector: buildSelector(selected.range),
      color,
      anchorSeconds: currentVideoTime()
    });
    let highlighted = false;
    try {
      wrapRangeWithHighlight(selected.range, color, annotation.id);
      highlighted = true;
    } catch {
      highlighted = false;
    }
    lastSelection = null;
    try {
      const selection = window.getSelection();
      if (selection) selection.removeAllRanges();
    } catch {
      /* ignore */
    }
    if (noteInput) noteInput.value = '';
    updateToolsSelection();
    const label =
      action === 'amber'
        ? '标黄'
        : action === 'sage'
          ? '松绿'
          : action === 'annotate'
            ? '批注'
            : '摘录';
    const res = await runtimeMessage({ type: 'SD_BG_SYNC_ANNOTATION', annotation }, 16000);
    if (res && res.ok) {
      setToolStatus(
        highlighted
          ? `已${label}并同步到学习台（${annotation.kind}）`
          : `已同步${label}到学习台（页面高亮未生效，但批注已保存）`,
        'ok'
      );
    } else {
      setToolStatus(
        `${highlighted ? `已在页面${label}` : `未能${label}页面文字`}（未同步：${(res && res.error) || '未知错误'}）`,
        'warn'
      );
    }
  }

  async function handleCaptureCaptions() {
    if (!tools) return;
    setToolStatus('正在抓取页面字幕（B 站会尝试展开字幕菜单）…', 'info');
    const res = await extractCaptions({ deep: true, waitMs: 6000, openMenu: true });
    if (res.captionCount > 0) {
      const coverage =
        typeof res.captionCoverageSeconds === 'number'
          ? `，覆盖约 ${Math.round(res.captionCoverageSeconds)} 秒`
          : '';
      setToolStatus(
        `已抓取 ${res.captionCount} 条字幕${coverage}${
          res.captionsTruncated ? '（超过 3000 条，已截断，服务端会据此补转写）' : ''
        }，会随下一次截图 / 录音附带。`,
        'ok'
      );
    } else if (res.status === 'blocked_login') {
      setToolStatus(
        '未拿到字幕：该站点（如 B 站）的字幕菜单需要登录，请先用已登录账号打开。',
        'warn'
      );
    } else {
      setToolStatus('未在当前页面发现可读取的字幕（<track> / SRT / VTT）。', 'warn');
    }
    updateTools();
  }

  function showPageTools() {
    if (tools) return;
    const host = document.createElement('div');
    host.setAttribute(TOOLS_ATTR, '1');
    host.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483646;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = `<style>
      :host { all: initial; }
      * { box-sizing: border-box; }
      .panel { width: 344px; max-width: calc(100vw - 24px); background: #fffdf9; color: #2a2318; border: 1px solid #e7ddcc; border-radius: 14px; box-shadow: 0 14px 40px rgba(43, 33, 18, 0.22); font: 13px/1.45 ${SYSTEM_FONT}; overflow: hidden; }
      .head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 10px 12px 10px 14px; border-bottom: 1px solid #e7ddcc; background: #faf6ef; }
      .brand { display: inline-flex; align-items: center; gap: 8px; font: 700 14px/1.2 ${SERIF_FONT}; letter-spacing: 0.02em; color: #2a2318; }
      .dot { width: 9px; height: 9px; border-radius: 50%; background: #1f6f5c; display: inline-block; }
      .icon-btn { display: inline-flex; align-items: center; justify-content: center; width: 30px; height: 30px; border: 1px solid transparent; border-radius: 8px; background: transparent; color: #5c503d; cursor: pointer; padding: 0; }
      .icon-btn:hover { background: #f1e9da; color: #2a2318; }
      .icon-btn:focus-visible { outline: 2px solid #1f6f5c; outline-offset: 2px; }
      .sec { padding: 10px 12px 12px; border-bottom: 1px solid #f0e8da; }
      .sec:last-of-type { border-bottom: 0; }
      .row { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 6px; }
      .lbl { font-size: 11px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: #6b5f4c; }
      .cap { font-size: 11.5px; color: #6b5f4c; }
      .quote { min-height: 20px; padding: 7px 9px; border: 1px dashed #d8cab2; border-radius: 8px; background: #faf6ef; color: #6b5f4c; font-size: 12.5px; word-break: break-word; }
      .quote.has-quote { border-style: solid; border-color: #d8cab2; color: #2a2318; background: #fbf4e4; }
      .note { width: 100%; margin-top: 8px; resize: vertical; min-height: 44px; max-height: 120px; border: 1px solid #d8cab2; border-radius: 8px; background: #faf6ef; color: #2a2318; font: inherit; padding: 7px 9px; outline: none; }
      .note:focus { border-color: #1f6f5c; box-shadow: 0 0 0 2px rgba(31, 111, 92, 0.22); }
      .note::placeholder { color: #7a6c56; }
      .btns { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 8px; }
      .chip { display: inline-flex; align-items: center; gap: 6px; min-height: 30px; padding: 5px 10px; border: 1px solid #d8cab2; border-radius: 999px; background: #fffdf9; color: #2a2318; font: 600 12px/1.2 ${SYSTEM_FONT}; cursor: pointer; }
      .chip:hover { border-color: #1f6f5c; background: #eef5f1; color: #14493c; }
      .chip:focus-visible { outline: 2px solid #1f6f5c; outline-offset: 2px; }
      .chip.strong { background: #1f6f5c; border-color: #1f6f5c; color: #fffdf9; }
      .chip.strong:hover { background: #18594a; color: #fffdf9; }
      .chip.active { border-color: #a83b0e; background: #f7e9e1; color: #8a2f0b; }
      .chip i { display: inline-block; width: 10px; height: 10px; border-radius: 3px; }
      .chip.amber i { background: rgba(243, 202, 92, 0.85); border: 1px solid #c99a2e; }
      .chip.sage i { background: rgba(132, 186, 163, 0.85); border: 1px solid #5d9480; }
      .status { padding: 9px 12px 11px; font-size: 12px; line-height: 1.45; color: #5c503d; background: #faf6ef; border-top: 1px solid #e7ddcc; word-break: break-word; }
      .status[data-tone="ok"] { color: #145245; }
      .status[data-tone="warn"] { color: #8a2f0b; }
      .status[data-tone="error"] { color: #8a2f0b; }
    </style>
    <div class="panel" role="dialog" aria-label="学习台页面工具">
      <div class="head">
        <span class="brand"><span class="dot"></span>学习台 · 页面工具</span>
        <button class="icon-btn" type="button" data-role="close" aria-label="关闭页面工具" title="关闭">
          <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true"><path d="M3.5 3.5l9 9M12.5 3.5l-9 9" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg>
        </button>
      </div>
      <div class="sec">
        <div class="row"><span class="lbl">选区文字</span><span class="cap" data-role="cap">字幕：未抓取</span></div>
        <div class="quote" data-role="quote">在页面里选中一段文字，再点下方高亮 / 批注 / 摘录…</div>
        <textarea class="note" data-role="note" rows="2" maxlength="500" placeholder="批注 / 摘录（可选）" aria-label="批注或摘录内容（可选）"></textarea>
        <div class="btns" data-role="selection-actions">
          <button class="chip amber" type="button" data-action="amber"><i></i>标黄</button>
          <button class="chip sage" type="button" data-action="sage"><i></i>松绿</button>
          <button class="chip" type="button" data-action="annotate">添加批注</button>
          <button class="chip" type="button" data-action="excerpt">摘录到速记</button>
        </div>
      </div>
      <div class="sec">
        <div class="row"><span class="lbl">视频控制</span><span class="cap" data-role="vstate">未检测到视频</span></div>
        <div class="btns" data-role="video-actions">
          <button class="chip strong" type="button" data-video="toggle">播放</button>
          <button class="chip" type="button" data-video="rate" data-rate="1" aria-pressed="false">1.0x</button>
          <button class="chip" type="button" data-video="rate" data-rate="1.25" aria-pressed="false">1.25x</button>
          <button class="chip" type="button" data-video="rate" data-rate="1.5" aria-pressed="false">1.5x</button>
          <button class="chip" type="button" data-video="rate" data-rate="2" aria-pressed="false">2.0x</button>
          <button class="chip" type="button" data-video="back10">快退 10s</button>
          <button class="chip" type="button" data-action="captions">抓取字幕</button>
        </div>
      </div>
      <div class="status" data-role="status" role="status" aria-live="polite">选中文字后选择高亮或批注；高亮与批注会同步到本机 StudyDesk。</div>
    </div>`;
    document.documentElement.appendChild(host);
    tools = { host, root };
    root.querySelector('[data-role="close"]').addEventListener('click', () => {
      closePageTools();
    });
    for (const button of root.querySelectorAll('[data-role="selection-actions"] button')) {
      button.addEventListener('mousedown', (event) => event.preventDefault());
      button.addEventListener('click', () => {
        void handleSelectionAction(button.dataset.action);
      });
    }
    for (const button of root.querySelectorAll('[data-role="video-actions"] button')) {
      button.addEventListener('mousedown', (event) => event.preventDefault());
      button.addEventListener('click', () => {
        if (button.dataset.action === 'captions') {
          void handleCaptureCaptions();
          return;
        }
        handleVideoControl(button.dataset.video, button.dataset.rate);
      });
    }
    document.addEventListener('selectionchange', onSelectionChange);
    onSelectionChange();
    updateTools();
    toolsTimer = setInterval(() => {
      if (tools) updateTools();
    }, 1000);
  }

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (!message || typeof message.type !== 'string' || !message.type.startsWith('SD_CONTENT_')) {
      return false;
    }
    const run = async () => {
      switch (message.type) {
        case 'SD_CONTENT_PING': {
          const mediaScan = scanDeepMedia();
          return {
            ok: true,
            scope: 'content',
            url: location.href,
            title: document.title,
            hasVideo: !!pickBestVideo(mediaScan.videos),
            hasEmbeddedPlayer: mediaScan.hasEmbeddedPlayer
          };
        }
        case 'SD_CONTENT_PAGE_INFO': {
          if (message.warmCaptions) void warmCaptions();
          const info = collectPageInfo();
          if (message.includeCaptions) {
            const captionInfo = captionMeta();
            info.captions = captionInfo.captions;
            info.captionsTruncated = captionInfo.truncated;
            info.captionCoverageSeconds = captionInfo.coverageSeconds;
            info.captionIntervals = captionInfo.intervals;
            info.captionTrackId = captionInfo.trackId;
            info.captionGeneration = captionInfo.generation;
            info.captionStatus = captionInfo.status;
          }
          return { ok: true, info };
        }
        case 'SD_CONTENT_RATE_TIMELINE_START':
          return startRateTimeline({ sessionId: message.sessionId });
        case 'SD_CONTENT_RATE_TIMELINE_STOP':
          return { ok: true, rateSegments: stopRateTimeline() };
        case 'SD_CONTENT_EXTRACT_CAPTIONS':
          return await extractCaptions(message.opts || {});
        case 'SD_CONTENT_SELECT_REGION': {
          const label = message.label || `region-${Date.now()}`;
          void startRegionSelection({ ...message, label }).catch(() => undefined);
          return { ok: true, started: true, label };
        }
        case 'SD_CONTENT_SHOW_TOOLS':
          showPageTools();
          return { ok: true };
        default:
          return { ok: false, error: `未知页面消息：${message.type}` };
      }
    };
    run()
      .then((res) => sendResponse(res))
      .catch((error) => sendResponse({ ok: false, error: errText(error) }));
    return true;
  });
})();
