const pad2 = (value: number): string => String(value).padStart(2, '0');

export function formatAnchor(totalSeconds: number): string {
  const safe = Number.isFinite(totalSeconds) ? Math.max(0, Math.floor(totalSeconds)) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  if (hours > 0) {
    return `${hours}:${pad2(minutes)}:${pad2(seconds)}`;
  }
  return `${minutes}:${pad2(seconds)}`;
}

export function buildAnchorUrl(courseUrl: string, seconds: number): string {
  const safe = Number.isFinite(seconds) ? Math.max(0, Math.floor(seconds)) : 0;
  try {
    const url = new URL(courseUrl);
    const host = url.hostname.toLowerCase();
    if (
      host === 'bilibili.com' ||
      host.endsWith('.bilibili.com') ||
      host === 'youtube.com' ||
      host.endsWith('.youtube.com') ||
      host === 'youtu.be'
    ) {
      url.searchParams.set('t', String(safe));
    } else {
      url.hash = `t=${safe}`;
    }
    return url.toString();
  } catch {
    const base = courseUrl.split('#')[0] ?? '';
    return `${base}#t=${safe}`;
  }
}

/**
 * Study day keys roll over at 05:00 local time so a late-night session that
 * crosses midnight still belongs to the evening it started.
 */
export function dayKey(date: Date, rolloverHour = 5): string {
  const shifted = new Date(date.getTime());
  if (shifted.getHours() < rolloverHour) {
    shifted.setDate(shifted.getDate() - 1);
  }
  return `${shifted.getFullYear()}-${pad2(shifted.getMonth() + 1)}-${pad2(shifted.getDate())}`;
}

/**
 * Pure helper that derives the study day for an arbitrary ISO timestamp.
 * Falls back when the input is missing or not a parseable date.
 */
export function dayKeyFromIso(iso: string, fallback?: string): string {
  if (typeof iso === 'string' && iso.trim()) {
    const parsed = new Date(iso);
    if (!Number.isNaN(parsed.getTime())) return dayKey(parsed);
  }
  return fallback ?? dayKey(new Date());
}

export function formatLocalIso(date: Date): string {
  const offsetMinutes = -date.getTimezoneOffset();
  const sign = offsetMinutes >= 0 ? '+' : '-';
  const abs = Math.abs(offsetMinutes);
  const offset = `${sign}${pad2(Math.floor(abs / 60))}:${pad2(abs % 60)}`;
  return (
    `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}` +
    `T${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}` +
    `.${String(date.getMilliseconds()).padStart(3, '0')}${offset}`
  );
}

export function cardIdFor(date: Date, suffix: string): string {
  const stamp =
    `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}` +
    `-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
  return `${stamp}-${suffix}`;
}
