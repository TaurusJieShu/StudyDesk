import crypto from 'node:crypto';
import path from 'node:path';
import { BrowserWindow, ipcMain, session, type Session } from 'electron';
import type {
  ExportDocumentMeta,
  ExportedAssetItem
} from '../entities/notes/noteExportAssets';
import {
  EXPORT_ASSETS_MAX_BYTES,
  EXPORT_ASSETS_MAX_COUNT
} from '../shared/assetBudgets';
import type { NotePrintPayload } from '../preload/notePrint';

export const PRINT_IMAGE_DECODE_FAILED_PREFIX = 'IMAGE_DECODE_FAILED:';

export interface NotePdfPrintInput {
  meta: ExportDocumentMeta;
  markdown: string;
  assets: ExportedAssetItem[];
  onWarnings?: (warnings: string[]) => void;
  onFailedAssets?: (assetKeys: string[]) => void;
}

export function decodePrintImageWarning(rawError?: string): {
  failedAssetKeys: string[];
  warnings: string[];
} {
  if (typeof rawError !== 'string' || !rawError.trim()) {
    return { failedAssetKeys: [], warnings: [] };
  }
  const trimmed = rawError.trim();
  if (!trimmed.startsWith(PRINT_IMAGE_DECODE_FAILED_PREFIX)) {
    return { failedAssetKeys: [], warnings: [trimmed] };
  }
  try {
    const parsed = JSON.parse(trimmed.slice(PRINT_IMAGE_DECODE_FAILED_PREFIX.length)) as unknown;
    const items = Array.isArray(parsed)
      ? [
          ...new Set(
            parsed
              .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
              .map((v) => v.trim())
          )
        ]
      : [];
    if (items.length === 0) {
      return {
        failedAssetKeys: [],
        warnings: ['存在图片无法解码，导出的 PDF 可能缺图']
      };
    }
    const preview = items.slice(0, 3).join('、');
    const suffix = items.length > 3 ? ` 等 ${items.length} 张图片` : '';
    return {
      failedAssetKeys: items,
      warnings: [`图片解码失败，PDF 中可能缺图：${preview}${suffix}`]
    };
  } catch {
    return {
      failedAssetKeys: [],
      warnings: ['存在图片无法解码，导出的 PDF 可能缺图']
    };
  }
}

interface ActivePrintJob {
  payload: NotePrintPayload;
  onReady: (status: { ok: boolean; error?: string }) => void;
}

const activeJobsByWebContentsId = new Map<number, ActivePrintJob>();
let ipcRegistered = false;

function ensurePrintIpcHandlers(): void {
  if (ipcRegistered) return;
  ipcRegistered = true;
  ipcMain.handle('note-print:get-payload', (event) => {
    const job = activeJobsByWebContentsId.get(event.sender.id);
    if (!job) {
      throw new Error('打印任务已过期');
    }
    return job.payload;
  });
  ipcMain.on('note-print:ready', (event, rawStatus: unknown) => {
    const job = activeJobsByWebContentsId.get(event.sender.id);
    if (!job) return;
    const record =
      rawStatus && typeof rawStatus === 'object' ? (rawStatus as Record<string, unknown>) : {};
    job.onReady({
      ok: record.ok === true,
      ...(typeof record.error === 'string' && record.error ? { error: record.error } : {})
    });
  });
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function resolvePrintPaths(): { htmlPath: string; preloadPath: string } {
  const htmlPath = path.resolve(__dirname, '..', 'renderer', 'note-print.html');
  const preloadPath = path.resolve(__dirname, '..', 'preload', 'notePrint.js');
  return { htmlPath, preloadPath };
}

function buildHeaderTemplate(meta: ExportDocumentMeta): string {
  const title = escapeHtml(meta.title.slice(0, 64));
  const eyebrow = escapeHtml((meta.eyebrow ?? '').slice(0, 48));
  return `<div style="box-sizing:border-box;width:100%;padding:0 18.8mm 2.5pt 18.8mm;font-family:'PingFang SC','Hiragino Sans GB','Microsoft YaHei','Noto Sans CJK SC',sans-serif;font-size:7.2pt;color:#82908B;-webkit-print-color-adjust:exact;display:flex;justify-content:space-between;align-items:center;border-bottom:0.5pt solid rgba(23,76,64,0.14);margin-bottom:0;">
    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:65%;letter-spacing:0.01em;">${title}</span>
    <span style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:32%;color:#96A39E;">${eyebrow}</span>
  </div>`;
}

function buildFooterTemplate(): string {
  return `<div style="box-sizing:border-box;width:100%;padding:2.5pt 18.8mm 0 18.8mm;font-family:'PingFang SC','Hiragino Sans GB','Microsoft YaHei','Noto Sans CJK SC',sans-serif;font-size:7.2pt;color:#82908B;-webkit-print-color-adjust:exact;display:flex;justify-content:space-between;align-items:center;border-top:0.5pt solid rgba(23,76,64,0.14);">
    <span style="color:#96A39E;">StudyDesk</span>
    <span style="font-variant-numeric:tabular-nums;">第 <span class="pageNumber"></span> / <span class="totalPages"></span> 页</span>
  </div>`;
}

function isAllowedPrintUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.protocol === 'file:' ||
      parsed.protocol === 'studydesk-asset:' ||
      parsed.protocol === 'data:'
    );
  } catch {
    return false;
  }
}

/**
 * Renders a sanitized booklet PDF inside a hidden, muted, sandboxed BrowserWindow
 * backed by an ephemeral in-memory session with zero network access and a strict
 * manifest-only asset protocol.
 */
export async function renderNotePdfBuffer(input: NotePdfPrintInput): Promise<Buffer> {
  if (input.assets.length > EXPORT_ASSETS_MAX_COUNT) {
    throw new Error(`导出图片数量超出上限（最多 ${EXPORT_ASSETS_MAX_COUNT} 张）`);
  }
  let totalAssetBytes = 0;
  for (const asset of input.assets) {
    totalAssetBytes += asset.bytes.byteLength;
    if (totalAssetBytes > EXPORT_ASSETS_MAX_BYTES) {
      throw new Error(
        `导出图片总大小超出上限（最多 ${Math.round(EXPORT_ASSETS_MAX_BYTES / (1024 * 1024))} MiB）`
      );
    }
  }
  ensurePrintIpcHandlers();
  const { htmlPath, preloadPath } = resolvePrintPaths();
  const partition = `note-print-${crypto.randomUUID()}`;
  const ses: Session = session.fromPartition(partition, { cache: false });

  const assetMap = new Map<string, ExportedAssetItem>();
  for (const asset of input.assets) {
    assetMap.set(asset.key, asset);
  }

  let win: BrowserWindow | null = null;
  let webContentsId: number | null = null;
  try {
    ses.protocol.handle('studydesk-asset', (request) => {
      try {
        const parsed = new URL(request.url);
        if (
          parsed.protocol !== 'studydesk-asset:' ||
          parsed.hostname !== 'vault-file' ||
          parsed.username ||
          parsed.password ||
          parsed.port
        ) {
          return new Response('Forbidden', { status: 403 });
        }
        const key = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
        const item = assetMap.get(key);
        if (!item) {
          return new Response('Not found', { status: 404 });
        }
        return new Response(new Uint8Array(item.bytes), {
          status: 200,
          headers: {
            'Content-Type': item.mime,
            'X-Content-Type-Options': 'nosniff',
            'Cache-Control': 'no-store'
          }
        });
      } catch {
        return new Response('Forbidden', { status: 403 });
      }
    });

    ses.webRequest.onBeforeRequest((details, callback) => {
      if (isAllowedPrintUrl(details.url)) {
        callback({ cancel: false });
        return;
      }
      callback({ cancel: true });
    });

    win = new BrowserWindow({
      show: false,
      focusable: false,
      skipTaskbar: true,
      width: 794,
      height: 1123,
      useContentSize: true,
      backgroundColor: '#FFFFFF',
      webPreferences: {
        partition,
        preload: preloadPath,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
        spellcheck: false
      }
    });

    win.webContents.setAudioMuted(true);
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    win.webContents.on('will-navigate', (event, targetUrl) => {
      if (!targetUrl.startsWith('file://')) {
        event.preventDefault();
      }
    });

    webContentsId = win.webContents.id;

    const readyPromise = new Promise<{ ok: boolean; error?: string }>((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve({ ok: false, error: 'PDF 排版渲染超时' });
      }, 25_000);
      const finish = (status: { ok: boolean; error?: string }): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(status);
      };
      activeJobsByWebContentsId.set(webContentsId!, {
        payload: {
          meta: input.meta,
          markdown: input.markdown,
          assetKeys: input.assets.map((asset) => asset.key)
        },
        onReady: finish
      });
      win?.webContents.once('render-process-gone', () => {
        finish({ ok: false, error: 'PDF 渲染进程意外退出' });
      });
    });

    await win.loadFile(htmlPath);
    const ready = await readyPromise;
    if (!ready.ok) {
      throw new Error(ready.error || 'PDF 渲染失败');
    }
    if (ready.error) {
      const decoded = decodePrintImageWarning(ready.error);
      if (decoded.failedAssetKeys.length > 0) {
        input.onFailedAssets?.(decoded.failedAssetKeys);
      }
      if (decoded.warnings.length > 0) {
        input.onWarnings?.(decoded.warnings);
      }
    }

    const pdfBytes = await win.webContents.printToPDF({
      pageSize: 'A4',
      landscape: false,
      printBackground: true,
      preferCSSPageSize: false,
      margins: {
        top: 0.82,
        bottom: 0.8,
        left: 0.74,
        right: 0.74
      },
      displayHeaderFooter: true,
      headerTemplate: buildHeaderTemplate(input.meta),
      footerTemplate: buildFooterTemplate()
    });

    if (!pdfBytes || pdfBytes.byteLength === 0) {
      throw new Error('生成的 PDF 内容为空');
    }
    return Buffer.from(pdfBytes);
  } finally {
    assetMap.clear();
    if (webContentsId !== null) {
      activeJobsByWebContentsId.delete(webContentsId);
    }
    if (win && !win.isDestroyed()) {
      try {
        win.destroy();
      } catch {
        // best effort cleanup
      }
    }
    try {
      ses.webRequest.onBeforeRequest(null);
    } catch {
      // ignore
    }
    try {
      ses.protocol.unhandle('studydesk-asset');
    } catch {
      // ignore
    }
    try {
      await ses.clearCache();
    } catch {
      // ignore
    }
    try {
      await ses.clearStorageData();
    } catch {
      // ignore
    }
  }
}
