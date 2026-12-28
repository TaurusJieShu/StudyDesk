import type { IpcMain } from 'electron';
import type {
  ExportAnkiTsvOptions,
  ListDueCardsOptions,
  SubmitReviewInput,
  SyncVaultOptions
} from '../../shared/flashcards';
import type { FlashcardsService } from './service';

export type FlashcardsIpcMain = Pick<IpcMain, 'handle'> & {
  removeHandler?: (channel: string) => void;
};

export interface FlashcardsSyncIpcInput extends SyncVaultOptions {
  vaultRoot?: string;
}

export const FLASHCARDS_IPC_CHANNELS = [
  'flashcards:summary',
  'flashcards:list-decks',
  'flashcards:list-due',
  'flashcards:get-card',
  'flashcards:sync',
  'flashcards:submit-review',
  'flashcards:export-anki',
  'flashcards:list-reviews'
] as const;

/**
 * Electron main-process wiring for `flashcards:*` IPC handlers.
 * Returns a disposer that removes every registered handler.
 */
export function registerFlashcardsIpc(
  ipcMain: FlashcardsIpcMain,
  service: FlashcardsService,
  getVaultRoot: () => string
): () => void {
  const channels: string[] = [];
  const register = (
    channel: string,
    listener: (event: unknown, ...args: unknown[]) => unknown
  ): void => {
    ipcMain.removeHandler?.(channel);
    // A trusted registrar validates the caller role before this listener runs.
    ipcMain.handle(channel, listener as Parameters<typeof ipcMain.handle>[1]);
    channels.push(channel);
  };

  register('flashcards:summary', () => service.getSummary());
  register('flashcards:list-decks', () => service.listDecks());
  register('flashcards:list-due', (_event, options) =>
    service.listDueCards(options as ListDueCardsOptions | undefined)
  );
  register('flashcards:get-card', (_event, id) => service.getCard(String(id ?? '')));
  register('flashcards:sync', (_event, input) => {
    const payload = (input ?? {}) as FlashcardsSyncIpcInput;
    const vaultRoot =
      typeof payload.vaultRoot === 'string' && payload.vaultRoot.trim()
        ? payload.vaultRoot.trim()
        : getVaultRoot();
    const options: SyncVaultOptions = {};
    if (typeof payload.file === 'string') options.file = payload.file;
    if (typeof payload.deck === 'string') options.deck = payload.deck;
    if (typeof payload.clozeMode === 'boolean') options.clozeMode = payload.clozeMode;
    return service.syncFromVault(vaultRoot, options);
  });
  register('flashcards:submit-review', (_event, input) =>
    service.submitReview((input ?? {}) as SubmitReviewInput)
  );
  register('flashcards:export-anki', (_event, options) =>
    service.exportAnkiTsv((options ?? {}) as ExportAnkiTsvOptions)
  );
  register('flashcards:list-reviews', (_event, cardId) =>
    service.listReviewLogs(typeof cardId === 'string' ? cardId : undefined)
  );

  return () => {
    for (const channel of channels) ipcMain.removeHandler?.(channel);
  };
}
