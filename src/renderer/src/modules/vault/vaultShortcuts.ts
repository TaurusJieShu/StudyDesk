export type VaultWorkspaceShortcut =
  'close_tab' | 'new_note' | 'toggle_tree' | 'toggle_outline' | 'history_back' | 'history_forward';

type ShortcutEvent = Pick<KeyboardEvent, 'key' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'> & {
  keyCode?: number;
  isComposing?: boolean;
};
type ShortcutContext = {
  hasActiveTab: boolean;
  isComposing: boolean;
  isEditingText: boolean;
  platform: 'darwin' | 'other';
};

export function matchVaultWorkspaceShortcut(
  event: ShortcutEvent,
  context: ShortcutContext
): VaultWorkspaceShortcut | null {
  if (context.isComposing || event.isComposing || event.keyCode === 229) return null;
  const { key, altKey, shiftKey, metaKey, ctrlKey } = event;
  const primary = context.platform === 'darwin' ? metaKey && !ctrlKey : ctrlKey && !metaKey;
  if (context.isEditingText && altKey) return null;
  if (altKey && !metaKey && !ctrlKey && !shiftKey) {
    if (key === 'ArrowLeft') return 'history_back';
    if (key === 'ArrowRight') return 'history_forward';
  }
  if (!primary || altKey) return null;
  if (shiftKey) return key.toLowerCase() === 'o' ? 'toggle_outline' : null;
  switch (key.toLowerCase()) {
    case 'w':
      return context.hasActiveTab ? 'close_tab' : null;
    case 'n':
      return 'new_note';
    case '\\':
      return 'toggle_tree';
    case '[':
      return 'history_back';
    case ']':
      return 'history_forward';
    default:
      return null;
  }
}
