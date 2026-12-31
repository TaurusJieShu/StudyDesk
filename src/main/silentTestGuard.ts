import { appendFileSync } from 'node:fs';
import type {
  MessageBoxOptions,
  MessageBoxReturnValue,
  OpenDialogOptions,
  OpenDialogReturnValue,
  SaveDialogOptions,
  SaveDialogReturnValue
} from 'electron';

interface DesktopOperations {
  showItemInFolder(target: string): void;
  revealWithOpen(target: string): Promise<void>;
  openPath(target: string): Promise<string>;
  openExternal(url: string): Promise<void>;
  trashItem(target: string): Promise<void>;
  showOpenDialog(options: OpenDialogOptions): Promise<OpenDialogReturnValue>;
  showSaveDialog?(options: SaveDialogOptions): Promise<SaveDialogReturnValue>;
  showMessageBox(options: MessageBoxOptions): Promise<MessageBoxReturnValue>;
}

interface ActivationControls {
  setActivationPolicy?(policy: 'accessory'): void;
  dock?: { hide(): void };
}

type DesktopIntent = Readonly<
  | { operation: 'showItemInFolder' | 'open -R' | 'openPath'; target: string }
  | { operation: 'openExternal' }
  | { operation: 'trashItem' }
  | { operation: 'showOpenDialog' | 'showSaveDialog' | 'showMessageBox'; title?: string }
>;

export function isSilentTestMode(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.STUDYDESK_E2E_SILENT === '1';
}

export function createSilentTestGuard(
  desktop: DesktopOperations,
  {
    env = process.env,
    logPath = env.STUDYDESK_E2E_DESKTOP_LOG
  }: {
    env?: NodeJS.ProcessEnv;
    logPath?: string;
  } = {}
) {
  const silent = isSilentTestMode(env);
  const intents: DesktopIntent[] = [];

  function perform<Result>(
    intent: DesktopIntent,
    call: () => Result,
    suppress: () => Result
  ): Result {
    if (!silent) return call();
    intents.push(intent);
    if (logPath) {
      try {
        appendFileSync(logPath, `${JSON.stringify(intent)}\n`, { mode: 0o600 });
      } catch {
        // An unavailable log must never cause a suppressed desktop call to run.
      }
    }
    return suppress();
  }

  const guard: DesktopOperations & {
    readonly silent: boolean;
    getIntents(): DesktopIntent[];
    suppressActivation(app: ActivationControls): void;
  } = {
    silent,
    getIntents: () => [...intents],
    suppressActivation(app) {
      if (!silent) return;
      try {
        app.setActivationPolicy?.('accessory');
      } catch {
        // Activation policy is platform-dependent and can fail before readiness.
      }
      try {
        app.dock?.hide();
      } catch {
        // The Dock API is only available on macOS.
      }
    },
    showItemInFolder(target) {
      return perform(
        { operation: 'showItemInFolder', target },
        () => desktop.showItemInFolder(target),
        () => undefined
      );
    },
    revealWithOpen(target) {
      return perform(
        { operation: 'open -R', target },
        () => desktop.revealWithOpen(target),
        () => Promise.resolve()
      );
    },
    openPath(target) {
      return perform(
        { operation: 'openPath', target },
        () => desktop.openPath(target),
        () => Promise.resolve('')
      );
    },
    openExternal(url) {
      // External URLs can carry credentials. Record only the requested operation.
      return perform(
        { operation: 'openExternal' },
        () => desktop.openExternal(url),
        () => Promise.resolve()
      );
    },
    trashItem(target) {
      // Moving files to the OS trash is a destructive desktop effect: record only
      // the operation intent (never the local path) and suppress it in silent mode.
      return perform(
        { operation: 'trashItem' },
        () => desktop.trashItem(target),
        () => Promise.resolve()
      );
    },
    showOpenDialog(options) {
      return perform(
        { operation: 'showOpenDialog', title: options.title },
        () => desktop.showOpenDialog(options),
        () => Promise.resolve({ canceled: true, filePaths: [] })
      );
    },
    showSaveDialog(options) {
      const configuredPath = env.STUDYDESK_E2E_SAVE_PATH?.trim();
      return perform<Promise<SaveDialogReturnValue>>(
        { operation: 'showSaveDialog', title: options.title },
        () =>
          desktop.showSaveDialog
            ? desktop.showSaveDialog(options)
            : Promise.resolve({ canceled: true, filePath: '' }),
        () =>
          Promise.resolve(
            configuredPath
              ? { canceled: false, filePath: configuredPath }
              : { canceled: true, filePath: '' }
          )
      );
    },
    showMessageBox(options) {
      return perform(
        { operation: 'showMessageBox', title: options.title },
        () => desktop.showMessageBox(options),
        () => Promise.resolve({ response: options.cancelId ?? -1, checkboxChecked: false })
      );
    }
  };
  return guard;
}
