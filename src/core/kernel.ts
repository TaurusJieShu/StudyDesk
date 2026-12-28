import type { PluginHealth, PluginId, PluginState } from '../shared/plugin';
import type {
  AnnotationStoreLike,
  CardStoreLike,
  EventBusLike,
  PluginKernelContext,
  RouteRegistry,
  StudyDeskPlugin,
  TaskStoreLike,
  TranscriberLike
} from './contracts';

export interface PluginKernelOptions {
  userDataDir: string;
  vaultRoot: string;
  store: CardStoreLike;
  tasks: TaskStoreLike;
  annotations: AnnotationStoreLike;
  transcriber: TranscriberLike;
  events: EventBusLike;
  routes: RouteRegistry;
  getDay: () => string;
  getReceiverUrl: () => string;
  log?: (type: string, data?: object) => void;
  now?: () => Date;
}

export interface RegisterPluginOptions {
  /** Register a reserved/optional plugin without running its lifecycle. */
  state?: Extract<PluginState, 'registered' | 'disabled'>;
}

interface PluginRecord {
  plugin: StudyDeskPlugin;
  state: PluginState;
  error: string | null;
  updatedAt: string;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message || error.name;
  if (typeof error === 'string') return error;
  try {
    return JSON.stringify(error) ?? String(error);
  } catch {
    return String(error);
  }
}

/**
 * Microkernel that owns plugin registration, lifecycle and strict fault
 * isolation. A plugin that throws during init / start / stop / safeRun is
 * marked `failed` or `degraded` with its error recorded and a `plugin:health`
 * event emitted — the kernel and every other plugin keep running.
 */
export class PluginKernel {
  readonly context: PluginKernelContext;

  private readonly records = new Map<PluginId, PluginRecord>();
  private readonly initialized = new Set<PluginId>();
  private readonly started = new Set<PluginId>();
  private readonly now: () => Date;
  private readonly options: PluginKernelOptions;
  private disposed = false;

  constructor(options: PluginKernelOptions) {
    this.options = options;
    this.now = options.now ?? (() => new Date());
    const log = (type: string, data?: object): void => this.log(type, data);
    this.context = {
      userDataDir: options.userDataDir,
      vaultRoot: options.vaultRoot,
      store: options.store,
      tasks: options.tasks,
      annotations: options.annotations,
      transcriber: options.transcriber,
      events: options.events,
      routes: options.routes,
      getDay: options.getDay,
      getReceiverUrl: options.getReceiverUrl,
      log,
      safeRun: (pluginId, label, fn) => this.safeRun(pluginId, label, fn)
    };
  }

  register(plugin: StudyDeskPlugin, options: RegisterPluginOptions = {}): void {
    try {
      const manifest = plugin?.manifest;
      const id = manifest?.id;
      if (!id || typeof id !== 'string') {
        this.log('kernel-register-invalid', { reason: 'plugin manifest.id is required' });
        return;
      }
      if (this.records.has(id)) {
        this.log('kernel-register-duplicate', { id });
        return;
      }
      const state: PluginState = options.state === 'disabled' ? 'disabled' : 'registered';
      this.records.set(id, {
        plugin,
        state,
        error: null,
        updatedAt: this.now().toISOString()
      });
      this.log('kernel-register', {
        id,
        state,
        optional: Boolean(manifest.optional),
        version: manifest.version
      });
    } catch (error) {
      this.log('kernel-register-error', { message: errorMessage(error) });
    }
  }

  has(id: PluginId): boolean {
    return this.records.has(id);
  }

  getPlugin<T extends StudyDeskPlugin = StudyDeskPlugin>(id: PluginId): T | null {
    const record = this.records.get(id);
    return record ? (record.plugin as T) : null;
  }

  getHealth(): PluginHealth[] {
    return [...this.records.values()].map((record) => this.healthOf(record));
  }

  getHealthFor(id: PluginId): PluginHealth | null {
    const record = this.records.get(id);
    return record ? this.healthOf(record) : null;
  }

  disable(id: PluginId): boolean {
    const record = this.records.get(id);
    if (!record) return false;
    if (record.state === 'disabled') return true;
    this.setState(record, 'disabled', null);
    return true;
  }

  enable(id: PluginId): boolean {
    const record = this.records.get(id);
    if (!record) return false;
    if (record.state !== 'disabled') return true;
    this.setState(record, 'registered', null);
    return true;
  }

  async initAll(): Promise<void> {
    if (this.disposed) return;
    for (const record of this.records.values()) {
      if (record.state === 'disabled' || record.state === 'failed') continue;
      await this.initRecord(record);
    }
  }

  async startAll(): Promise<void> {
    if (this.disposed) return;
    for (const record of this.records.values()) {
      if (record.state === 'disabled' || record.state === 'failed') continue;
      await this.startRecord(record);
    }
  }

  async stopAll(): Promise<void> {
    const records = [...this.records.values()].reverse();
    for (const record of records) {
      const id = record.plugin.manifest.id;
      if (!this.started.has(id)) {
        if (record.state === 'active') this.setState(record, 'registered', null);
        continue;
      }
      await this.stopRecord(record);
    }
  }

  async disposeAll(): Promise<void> {
    const records = [...this.records.values()].reverse();
    for (const record of records) {
      const id = record.plugin.manifest.id;
      if (this.started.has(id)) await this.stopRecord(record);
      try {
        await record.plugin.dispose?.();
      } catch (error) {
        this.setState(record, 'degraded', `dispose: ${errorMessage(error)}`);
        this.log('kernel-dispose-error', { id, message: errorMessage(error) });
      }
      this.initialized.delete(id);
      this.started.delete(id);
      if (record.state !== 'disabled' && record.state !== 'failed') {
        this.setState(record, 'registered', null);
      }
    }
    this.disposed = true;
  }

  /** Alias kept for readability at app shutdown. */
  async dispose(): Promise<void> {
    await this.disposeAll();
  }

  /**
   * Runs arbitrary plugin work with error isolation. Never rejects: on failure
   * the plugin is marked `degraded` (with the error recorded) and `null` is
   * returned so callers can degrade gracefully.
   */
  async safeRun<T>(pluginId: PluginId, label: string, fn: () => Promise<T> | T): Promise<T | null> {
    try {
      return await fn();
    } catch (error) {
      this.reportFailure(pluginId, label, error);
      return null;
    }
  }

  reportFailure(pluginId: PluginId, label: string, error: unknown): void {
    const message = errorMessage(error);
    this.log('kernel-safe-run-error', { id: pluginId, label, message });
    const record = this.records.get(pluginId);
    if (!record || record.state === 'disabled') return;
    this.setState(record, 'degraded', `${label}: ${message}`);
  }

  private async initRecord(record: PluginRecord): Promise<void> {
    const id = record.plugin.manifest.id;
    if (this.initialized.has(id)) return;
    try {
      await record.plugin.init(this.context);
      this.initialized.add(id);
      this.setState(record, 'registered', null);
      this.log('kernel-init-ok', { id });
    } catch (error) {
      this.initialized.delete(id);
      const message = errorMessage(error);
      this.setState(record, 'failed', `init: ${message}`);
      this.log('kernel-init-error', { id, message });
    }
  }

  private async startRecord(record: PluginRecord): Promise<void> {
    const id = record.plugin.manifest.id;
    if (!this.initialized.has(id)) {
      await this.initRecord(record);
      if (!this.initialized.has(id)) return;
    }
    try {
      await record.plugin.start?.();
      this.started.add(id);
      this.setState(record, 'active', null);
      this.log('kernel-start-ok', { id });
    } catch (error) {
      this.started.delete(id);
      const message = errorMessage(error);
      this.setState(record, 'degraded', `start: ${message}`);
      this.log('kernel-start-error', { id, message });
    }
  }

  private async stopRecord(record: PluginRecord): Promise<void> {
    const id = record.plugin.manifest.id;
    try {
      await record.plugin.stop?.();
      this.started.delete(id);
      if (record.state !== 'disabled' && record.state !== 'failed') {
        this.setState(record, 'registered', null);
      }
      this.log('kernel-stop-ok', { id });
    } catch (error) {
      this.started.delete(id);
      const message = errorMessage(error);
      this.setState(record, 'degraded', `stop: ${message}`);
      this.log('kernel-stop-error', { id, message });
    }
  }

  private healthOf(record: PluginRecord): PluginHealth {
    const manifest = record.plugin.manifest;
    return {
      id: manifest.id,
      name: manifest.name,
      version: manifest.version,
      description: manifest.description,
      state: record.state,
      optional: Boolean(manifest.optional),
      error: record.error,
      capabilities: Array.isArray(manifest.capabilities) ? [...manifest.capabilities] : [],
      updatedAt: record.updatedAt
    };
  }

  private setState(record: PluginRecord, state: PluginState, error: string | null): void {
    record.state = state;
    record.error = error;
    record.updatedAt = this.now().toISOString();
    const health = this.healthOf(record);
    try {
      this.options.events.emit('plugin:health', health);
    } catch {
      // The event bus isolates listeners, but never trust it with kernel state.
    }
  }

  private log(type: string, data?: object): void {
    try {
      this.options.log?.(type, data);
    } catch {
      // Logging is diagnostics only.
    }
  }
}
