import { parseWebSource } from './sourceIdentity';

export type TitleFetcher = typeof fetch;
export class TitleProbe {
  private active = 0;
  private queue: Array<() => void> = [];
  private cache = new Map<string, Promise<{ title: string; pages: string[] } | null>>();
  constructor(private fetcher: TitleFetcher = fetch) {}
  private async get(url: string): Promise<string> {
    const parsed = new URL(url);
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password)
      throw new Error('invalid URL');
    const controller = new AbortController();
    const timeout = new Promise<never>((_, reject) => {
      controller.signal.addEventListener('abort', () => reject(new Error('timeout')), {
        once: true
      });
    });
    const timer = setTimeout(() => controller.abort(), 4000);
    try {
      const response = await Promise.race([
        this.fetcher(url, { signal: controller.signal, credentials: 'omit', redirect: 'error' }),
        timeout
      ]);
      if (!response.ok) throw new Error('fetch failed');
      if (Number(response.headers.get('content-length')) > 512 * 1024)
        throw new Error('response too large');
      if (!response.body) return '';
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const part = await Promise.race([reader.read(), timeout]);
        if (part.done) break;
        size += part.value.length;
        if (size > 512 * 1024) {
          await reader.cancel();
          throw new Error('response too large');
        }
        chunks.push(part.value);
      }
      const bytes = new Uint8Array(size);
      let offset = 0;
      for (const chunk of chunks) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
      return new TextDecoder().decode(bytes);
    } finally {
      clearTimeout(timer);
    }
  }
  private async limited<T>(fn: () => Promise<T>): Promise<T> {
    if (this.active >= 2) await new Promise<void>((resolve) => this.queue.push(resolve));
    else this.active++;
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    }
  }
  async probe(url: string): Promise<string | null> {
    const source = parseWebSource(url);
    if (!source.ok) return null;
    return this.limited(async () => {
      if (source.bvid) {
        let request = this.cache.get(source.bvid);
        if (!request) {
          request = this.get(
            `https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(source.bvid)}`
          )
            .then((raw) => {
              const data = JSON.parse(raw).data;
              return typeof data?.title === 'string'
                ? {
                    title: data.title,
                    pages: Array.isArray(data.pages)
                      ? data.pages.map((p: { part?: unknown }) =>
                          typeof p.part === 'string' ? p.part : ''
                        )
                      : []
                  }
                : null;
            })
            .catch(() => null);
          this.cache.set(source.bvid, request);
          const key = source.bvid;
          void request.then((result) => {
            if (!result && this.cache.get(key) === request) this.cache.delete(key);
          });
          if (this.cache.size > 128) this.cache.delete(this.cache.keys().next().value!);
        }
        const result = await request;
        if (result) {
          const part = result.pages[(source.page ?? 1) - 1];
          return part && part !== result.title
            ? `${result.title} · ${part}`
            : !part && (source.page ?? 1) > 1
              ? `${result.title} · P${source.page}`
              : result.title;
        }
      }
      try {
        const html = await this.get(source.sourceUrl);
        const meta =
          html.match(/<meta\s+[^>]*(?:property|name)=["']og:title["'][^>]*content=["']([^"']+)/i) ||
          html.match(
            /<meta\s+[^>]*content=["']([^"']+)["'][^>]*(?:property|name)=["']og:title["']/i
          );
        return (meta?.[1] ?? html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? '').trim() || null;
      } catch {
        return null;
      }
    });
  }
}
