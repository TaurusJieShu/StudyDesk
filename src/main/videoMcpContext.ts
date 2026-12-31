import type { PluginKernel } from '../core/kernel';
import type { PluginHealth, PluginId } from '../shared/plugin';
import type { StudyDeskSettings } from '../shared/settings';
import { resolveDispatchAsrProvider } from '../shared/asrProvider';
import crypto from 'node:crypto';
import type { StudyDeskHomeService } from '../entities/desk/service';
import { parseWebSource } from '../entities/desk/sourceIdentity';
import type { AppBuildInfo } from './buildInfo';
import type { VideoMcpContext, VideoMcpDeskApi } from './videoMcpRoutes';

export interface VideoMcpContextDeps {
  appVersion: string;
  platform: NodeJS.Platform;
  resourcesDir: string;
  buildInfo?: AppBuildInfo | null;
  getKernelHealth: ((id: PluginId) => PluginHealth | null) | null;
  context: Omit<
    VideoMcpContext,
    'appVersion' | 'platform' | 'resourcesDir' | 'plugins' | 'settings' | 'resolveCapabilities'
  >;
  getSettings: () => StudyDeskSettings;
  isPluginActive: (id: PluginId) => boolean;
  hasVpmPack?: boolean;
}

export function pluginStatus(
  getHealth: ((id: PluginId) => PluginHealth | null) | null,
  id: PluginId,
  fallbackVersion: string,
  active: boolean
): { version: string; state: string } {
  const health = getHealth?.(id) ?? null;
  return {
    version: health?.version ?? fallbackVersion,
    state: health?.state ?? (active ? 'active' : 'disabled')
  };
}

/** Issue #23 main-process wiring; exposed separately so tests avoid Electron. */
export function createVideoMcpContext(deps: VideoMcpContextDeps): VideoMcpContext {
  const videoActive = deps.isPluginActive('video-distill');
  const capabilities: string[] = [];
  if (deps.context.notes?.readNote || deps.context.notesVault?.readNote) {
    capabilities.push('read_note');
  }
  if (deps.context.notes) capabilities.push('write_note');
  if (deps.context.taskStore && (deps.context.notesVault || deps.context.notes)) {
    capabilities.push('mark_task_distilled');
  }
  if (deps.context.taskStore) capabilities.push('get_task');
  if (videoActive) {
    if (deps.context.service) {
      capabilities.push('retry_task', 'cancel_task', 'control_video_distill');
    }
    if (deps.context.service && deps.context.desk) capabilities.push('start_video_distill');
    capabilities.push('get_task_coverage');
  }
  if (deps.hasVpmPack) {
    capabilities.push('vpm_pack');
  }
  const capabilityOrder = [
    'start_video_distill',
    'get_task',
    'retry_task',
    'cancel_task',
    'read_note',
    'control_video_distill',
    'get_task_coverage',
    'write_note',
    'mark_task_distilled',
    'vpm_pack'
  ];
  const orderedCapabilities = capabilityOrder.filter((name) => capabilities.includes(name));
  return {
    ...deps.context,
    appVersion: deps.appVersion,
    platform: deps.platform,
    resourcesDir: deps.resourcesDir,
    ...(deps.buildInfo !== undefined ? { build: deps.buildInfo } : {}),
    plugins: {
      videoDistill: pluginStatus(deps.getKernelHealth, 'video-distill', '0.4.0', videoActive),
      transcriber: pluginStatus(
        deps.getKernelHealth,
        'transcriber',
        '0.4.0',
        deps.isPluginActive('transcriber')
      )
    },
    settings: () => {
      const settings = deps.getSettings();
      return {
        vaultDir: settings.vaultDir,
        distill: { ...settings.distill },
        asr: { mode: settings.asr.mode, provider: settings.asr.provider },
        agent: {
          mutableWindowHours: settings.agent?.mutableWindowHours ?? 1,
          vaultOrganizeEnabled: settings.agent?.vaultOrganizeEnabled === true
        }
      };
    },
    resolveAsrProvider: () => {
      const settings = deps.getSettings();
      return resolveDispatchAsrProvider({
        settingsProvider: settings.asr.provider,
        envPreference: process.env.STUDYDESK_TRANSCRIBER
      });
    },
    resolveCapabilities: () => {
      return orderedCapabilities;
    }
  };
}

export function getPluginHealth(kernel: PluginKernel | null, id: PluginId): PluginHealth | null {
  try {
    return kernel?.getHealthFor(id) ?? null;
  } catch {
    return null;
  }
}

function identityOfSourceKey(sourceKey: string | null | undefined): string | null {
  return sourceKey
    ? crypto.createHash('sha256').update(sourceKey).digest('hex').slice(0, 32)
    : null;
}

/**
 * Issue #23 narrow desk facade. It only uses public service methods and does
 * not widen the legacy `/api/desk/*` projection (which deliberately hides
 * hashes/source keys from MCP clients).
 */
export function createVideoMcpDeskAdapter(service: StudyDeskHomeService): VideoMcpDeskApi {
  return {
    lookupItem(input) {
      let sourceKey = input.sourceKey;
      if (!sourceKey && typeof input.url === 'string') {
        const parsed = parseWebSource(input.url);
        if (parsed.ok) sourceKey = parsed.sourceKey;
      }
      const result = service.lookupStartItem({
        ...(input.itemId !== undefined ? { itemId: input.itemId } : {}),
        ...(sourceKey !== undefined ? { sourceKey } : {})
      });
      if (!result.ok) return { ok: false, code: result.code, error: result.error };
      if (!result.item) return { ok: true, item: null };
      const item = result.item;
      return {
        ok: true,
        item: {
          id: item.id,
          kind: item.kind,
          title: item.title,
          hidden: item.hidden,
          source_url: item.sourceUrl,
          source_identity: identityOfSourceKey(item.sourceKey),
          task_id: item.taskId,
          pack_id: item.packId,
          note_rel_path: item.noteRelPath,
          note_missing: item.noteMissing,
          note_conflict: item.noteConflict,
          status: item.status,
          linked_task_status: item.linkedTaskStatus,
          claim_id: item.claimId,
          distilled_at: item.distilledAt
        }
      };
    },
    lookupItemInternal(input) {
      let sourceKey = input.sourceKey;
      if (!sourceKey && typeof input.url === 'string') {
        const parsed = parseWebSource(input.url);
        if (parsed.ok) sourceKey = parsed.sourceKey;
      }
      const result = service.lookupStartItemInternal({
        ...(input.itemId !== undefined ? { itemId: input.itemId } : {}),
        ...(sourceKey !== undefined ? { sourceKey } : {})
      });
      if (!result.ok) return { ok: false, code: result.code, error: result.error };
      if (!result.result) return { ok: true, item: null };
      const { item, rawSourceUrl, canonicalSourceKey } = result.result;
      return {
        ok: true,
        item: {
          id: item.id,
          kind: item.kind,
          title: item.title,
          hidden: item.hidden,
          source_url: item.sourceUrl,
          source_identity: identityOfSourceKey(canonicalSourceKey ?? item.sourceKey),
          task_id: item.taskId,
          pack_id: item.packId,
          note_rel_path: item.noteRelPath,
          note_missing: item.noteMissing,
          note_conflict: item.noteConflict,
          status: item.status,
          linked_task_status: item.linkedTaskStatus,
          claim_id: item.claimId,
          distilled_at: item.distilledAt
        },
        rawSourceUrl,
        canonicalSourceKey
      };
    },
    listItems(input) {
      const listed = service.listItems(input);
      if (!listed.ok) return { ok: false, code: listed.code, error: listed.error };
      return {
        ok: true,
        items: listed.items.map((item) => ({
          id: item.id,
          kind: item.kind,
          title: item.title,
          hidden: item.hidden,
          source_url: item.sourceUrl,
          task_id: null,
          pack_id: null,
          note_rel_path: null,
          note_missing: false,
          note_conflict: false
        }))
      };
    },
    async upsertItems(input) {
      const result = await service.upsertItems({
        items: input.items.map((item) => ({
          kind: item.kind,
          ...(item.title !== undefined ? { title: item.title } : {}),
          ...(item.sourceUrl !== undefined ? { sourceUrl: item.sourceUrl } : {}),
          ...(item.projectId !== undefined ? { projectId: item.projectId } : {})
        }))
      });
      if (!result.ok) return { ok: false, code: result.code, error: result.error };
      return {
        ok: true,
        results: result.results.map((entry) => ({
          index: entry.index,
          ...(entry.id ? { id: entry.id } : {}),
          outcome: entry.outcome,
          ...(entry.code ? { code: entry.code } : {})
        })),
        created_project_id: result.createdProjectId ?? null
      };
    },
    resolveStartDistill(itemId) {
      return service.resolveStartDistill(itemId) as unknown as Record<string, unknown>;
    },
    attachTaskToItem(itemId, taskId, packId) {
      const result = service.attachTaskToItem(itemId, taskId, packId ?? null);
      if (!result.ok) {
        return { ok: false, code: result.code ?? 'ATTACH_FAILED', error: result.error };
      }
      return {
        ok: true,
        item_id: result.itemId ?? null,
        task_id: result.taskId ?? null,
        pack_id: result.packId ?? null
      };
    }
  };
}
