(function initLessonMetaCore(globalScope) {
  const MAX_LESSON_TITLE_LENGTH = 90;
  const FALLBACK_LESSON_TITLE = '未命名课程';
  const SEPARATOR = ' · ';

  // Only strip well-known site-owned suffixes so real lesson subtitles such as
  // "Lesson 1 - Introduction" are never damaged.
  const SITE_SUFFIX_PATTERNS = [
    /[\s_\-·|]*哔哩哔哩[\s_\-·|]*bilibili\s*$/i,
    /[\s_\-·|]*bilibili\s*$/i,
    /[\s_\-·|]*中国大学mooc(?:[\s_\-·|]*[（(]?慕课[）)]?)?\s*$/i,
    /[\s_\-·|]*youtube\s*$/i,
    /[\s_\-·|]*网易公开课\s*$/i,
    /[\s_\-·|]*腾讯课堂\s*$/i,
    /[\s_\-·|]*学堂在线\s*$/i
  ];

  function normalizeWhitespace(raw) {
    if (raw === null || raw === undefined) return '';
    return String(raw)
      .replace(/[\s\u00a0\u3000]+/g, ' ')
      .trim();
  }

  function stripSiteSuffix(raw) {
    let text = normalizeWhitespace(raw);
    for (let pass = 0; pass < 4; pass += 1) {
      let next = text;
      for (const pattern of SITE_SUFFIX_PATTERNS) {
        next = next.replace(pattern, '');
      }
      next = next.replace(/[\s_\-·|]+$/g, '').trim();
      if (next === text) break;
      text = next;
    }
    return text;
  }

  function cleanTitle(raw) {
    return stripSiteSuffix(raw).slice(0, MAX_LESSON_TITLE_LENGTH);
  }

  function composeLessonTitle(primary, secondary) {
    const first = normalizeWhitespace(primary).slice(0, MAX_LESSON_TITLE_LENGTH);
    const second = normalizeWhitespace(secondary).slice(0, MAX_LESSON_TITLE_LENGTH);
    if (!first) return second;
    if (!second || second === first) return first;
    const full = `${first}${SEPARATOR}${second}`;
    if (full.length <= MAX_LESSON_TITLE_LENGTH) return full;
    const room = MAX_LESSON_TITLE_LENGTH - SEPARATOR.length - second.length;
    if (room >= 8) {
      const clippedFirst = first.slice(0, room).trim();
      if (clippedFirst) {
        return `${clippedFirst}${SEPARATOR}${second}`.slice(0, MAX_LESSON_TITLE_LENGTH);
      }
    }
    return full.slice(0, MAX_LESSON_TITLE_LENGTH).trim();
  }

  function normalizeHints(raw) {
    if (!raw || typeof raw !== 'object') return {};
    const keys = [
      'partTitle',
      'activePartTitle',
      'collectionTitle',
      'courseTitle',
      'course',
      'lessonTitle',
      'lesson',
      'unitTitle',
      'breadcrumb',
      'pageTitle',
      'heading'
    ];
    const hints = {};
    for (const key of keys) {
      const value = raw[key];
      if (typeof value === 'string' && value.trim()) {
        hints[key] = normalizeWhitespace(value).slice(0, 200);
      }
    }
    return hints;
  }

  function hintValue(hints, keys) {
    for (const key of keys) {
      if (hints[key]) {
        const cleaned = cleanTitle(hints[key]);
        if (cleaned) return cleaned;
      }
    }
    return '';
  }

  function parseUrl(raw) {
    if (typeof raw !== 'string' || !raw.trim()) return null;
    try {
      const url = new URL(raw.trim());
      if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
      return url;
    } catch {
      return null;
    }
  }

  function limitTitlePart(raw) {
    const cleaned = normalizeWhitespace(raw).slice(0, MAX_LESSON_TITLE_LENGTH);
    return cleaned || FALLBACK_LESSON_TITLE;
  }

  function finalizeMeta(meta, rawTitle, url) {
    const course = limitTitlePart(meta.course);
    const lessonTitle = limitTitlePart(meta.lessonTitle);
    const title = limitTitlePart(meta.title || composeLessonTitle(lessonTitle, course));
    return {
      site: meta.site,
      url: url ? url.href : '',
      rawTitle: normalizeWhitespace(rawTitle),
      course,
      lessonTitle,
      title,
      partNumber:
        typeof meta.partNumber === 'number' &&
        Number.isFinite(meta.partNumber) &&
        meta.partNumber > 0
          ? Math.floor(meta.partNumber)
          : null
    };
  }

  function stripPartPrefix(partTitle, partNumber) {
    if (!partTitle || !partNumber) return partTitle;
    const p = String(partNumber);
    const patterns = [
      new RegExp(`^P\\s*${p}(?:\\s*[·:：、.\\-—)]|\\s+)`, 'i'),
      new RegExp(`^第\\s*${p}\\s*[Pp集讲]?\\s*[·:：、.\\-—]?\\s*`, 'i'),
      new RegExp(`^${p}\\s*[.、:：]\\s*(?!\\d)`),
      new RegExp(`^${p}\\s+`)
    ];
    for (const pattern of patterns) {
      if (pattern.test(partTitle)) {
        const stripped = partTitle.replace(pattern, '').trim();
        return stripped || partTitle;
      }
    }
    return partTitle;
  }

  function extractBilibili(url, cleanedTitle, hints, rawTitle) {
    const partRaw = url.searchParams.get('p');
    let partNumber = null;
    if (partRaw !== null && /^\d+$/.test(partRaw.trim())) {
      const parsed = Number(partRaw.trim());
      if (Number.isInteger(parsed) && parsed > 0) partNumber = parsed;
    }
    const hintPartRaw = hintValue(hints, ['partTitle', 'activePartTitle']);
    const hintCourse = hintValue(hints, ['collectionTitle', 'courseTitle']);
    const docTitle = cleanedTitle || hintValue(hints, ['pageTitle', 'heading']);
    const prefix = partNumber ? `P${partNumber}` : '';
    const prefixedPattern = partNumber
      ? new RegExp(`^P\\s*${partNumber}(?:\\s*[·:：、.\\-—)]|\\s+)`, 'i')
      : null;

    // Background re-normalizes payloads that were already built by content.js.
    // Recognize our own "P12 lesson · course" shape and keep it idempotent.
    if (prefixedPattern && prefixedPattern.test(docTitle)) {
      const body = docTitle.replace(prefixedPattern, '').trim();
      const segments = body.split(/\s*[·|｜]\s*/).filter(Boolean);
      if (segments.length > 1) {
        const lessonPart = segments[0];
        const coursePart = segments.slice(1).join(' · ').trim();
        if (lessonPart && coursePart) {
          return finalizeMeta(
            {
              site: 'bilibili',
              course: coursePart,
              lessonTitle: `${prefix} ${lessonPart}`,
              title: docTitle,
              partNumber
            },
            rawTitle,
            url
          );
        }
      }
      const coursePart = body || docTitle;
      return finalizeMeta(
        {
          site: 'bilibili',
          course: coursePart,
          lessonTitle: `${prefix} ${body || docTitle}`.trim(),
          title: docTitle,
          partNumber
        },
        rawTitle,
        url
      );
    }

    const partTitle = partNumber ? stripPartPrefix(hintPartRaw, partNumber) : hintPartRaw;
    const courseName = hintCourse || docTitle;

    if (partNumber && partNumber > 1) {
      if (partTitle) {
        const lessonTitle = `${prefix} ${partTitle}`;
        const title =
          courseName && courseName !== partTitle
            ? composeLessonTitle(lessonTitle, courseName)
            : lessonTitle;
        return finalizeMeta(
          {
            site: 'bilibili',
            course: courseName || partTitle,
            lessonTitle,
            title,
            partNumber
          },
          rawTitle,
          url
        );
      }
      const fallbackCourse = courseName || FALLBACK_LESSON_TITLE;
      const title = composeLessonTitle(prefix, fallbackCourse);
      return finalizeMeta(
        {
          site: 'bilibili',
          course: fallbackCourse,
          lessonTitle: title,
          title,
          partNumber
        },
        rawTitle,
        url
      );
    }

    if (partTitle) {
      const lessonTitle = partTitle;
      const course = hintCourse || docTitle || partTitle;
      const title =
        docTitle && docTitle !== partTitle
          ? composeLessonTitle(lessonTitle, course)
          : composeLessonTitle(
              lessonTitle,
              hintCourse && hintCourse !== partTitle ? hintCourse : ''
            );
      return finalizeMeta(
        {
          site: 'bilibili',
          course,
          lessonTitle,
          title,
          partNumber
        },
        rawTitle,
        url
      );
    }

    const base = docTitle || hintCourse;
    return finalizeMeta(
      {
        site: 'bilibili',
        course: hintCourse || base,
        lessonTitle: base,
        title: base,
        partNumber
      },
      rawTitle,
      url
    );
  }

  function extractIcourse(cleanedTitle, hints, rawTitle, url) {
    const lessonHint = hintValue(hints, ['lessonTitle', 'unitTitle', 'lesson']);
    const courseHint = hintValue(hints, ['courseTitle', 'course']);
    const breadcrumb = hintValue(hints, ['breadcrumb']);
    const lesson =
      lessonHint ||
      (breadcrumb && breadcrumb !== courseHint && breadcrumb !== cleanedTitle ? breadcrumb : '');
    let course = courseHint;
    let lessonTitle = lesson;
    if (!course && cleanedTitle) {
      course = cleanedTitle;
    }
    if (!lessonTitle) {
      lessonTitle = cleanedTitle || course;
    }
    if (!course) {
      course = cleanedTitle || lessonTitle;
    }
    const title = composeLessonTitle(lessonTitle, course);
    return finalizeMeta(
      {
        site: 'icourse163',
        course,
        lessonTitle,
        title,
        partNumber: null
      },
      rawTitle,
      url
    );
  }

  function extractGeneric(cleanedTitle, hints, rawTitle, url) {
    const heading = hintValue(hints, ['pageTitle', 'heading']);
    const chosen = cleanedTitle || heading;
    return finalizeMeta(
      {
        site: 'generic',
        course: chosen,
        lessonTitle: chosen,
        title: chosen,
        partNumber: null
      },
      rawTitle,
      url
    );
  }

  function extractLessonMeta(input) {
    const source = input && typeof input === 'object' ? input : {};
    const rawTitle = typeof source.title === 'string' ? source.title : '';
    const cleanedTitle = cleanTitle(rawTitle);
    const hints = normalizeHints(source.hints);
    const url = parseUrl(source.url);
    const host = url ? url.hostname.toLowerCase() : '';
    if (/(^|\.)bilibili\.com$/i.test(host)) {
      return extractBilibili(url, cleanedTitle, hints, rawTitle);
    }
    if (/(^|\.)icourse163\.org$/i.test(host)) {
      return extractIcourse(cleanedTitle, hints, rawTitle, url);
    }
    return extractGeneric(cleanedTitle, hints, rawTitle, url);
  }

  globalScope.StudyDeskLessonMeta = {
    MAX_LESSON_TITLE_LENGTH,
    FALLBACK_LESSON_TITLE,
    normalizeWhitespace,
    stripSiteSuffix,
    cleanTitle,
    composeLessonTitle,
    extractLessonMeta
  };
})(typeof globalThis !== 'undefined' ? globalThis : {});
