import {
  isModuleVisible,
  isOptionalModuleId,
  type ModuleId,
  type OptionalModuleId
} from '../../../shared/modules';

const STANDALONE_MODULES = new Set<ModuleId>([
  'video',
  'notes',
  'tasks',
  'vault',
  'pdf',
  'practice'
]);

/**
 * Parses `?module=<id>` when a module is later opened in its own detached
 * window. Returns null for the default integrated workbench window.
 */
export function parseStandaloneModule(
  search = typeof window !== 'undefined' ? window.location.search : '',
  hiddenModules: readonly OptionalModuleId[] = []
): ModuleId | null {
  try {
    const params = new URLSearchParams(search);
    const raw = params.get('module') as ModuleId | null;
    if (raw && STANDALONE_MODULES.has(raw) && isModuleVisible(raw, hiddenModules)) return raw;
    return null;
  } catch {
    return null;
  }
}

export function resolveStandaloneRoute(
  standalone: ModuleId,
  active: ModuleId,
  ready: boolean,
  hidden: readonly OptionalModuleId[],
  plugins: Parameters<typeof isModuleVisible>[2]
): { effectiveModule: ModuleId; status: 'loading' | 'hidden' | 'visible' } {
  const status =
    isOptionalModuleId(standalone) && !ready
      ? 'loading'
      : isOptionalModuleId(standalone) && !isModuleVisible(standalone, hidden, plugins)
        ? 'hidden'
        : 'visible';
  const effectiveModule =
    standalone === 'vault'
      ? STANDALONE_MODULES.has(active) && isModuleVisible(active, hidden, plugins)
        ? active
        : 'vault'
      : standalone;
  return { effectiveModule, status };
}
