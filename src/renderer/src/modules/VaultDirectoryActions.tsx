import type { ReactElement } from 'react';
import { FolderOpenIcon } from '../ui/Icons';
import { FolderIcon } from './vault/VaultIcons';

type PickResult = { ok: boolean; vaultDir?: string; canceled?: boolean; error?: string };

export async function pickVaultDirectory(
  pick: () => Promise<PickResult>,
  onSelected: (path: string) => void,
  onError: (message: string) => void
): Promise<void> {
  try {
    const result = await pick();
    if (result.ok && result.vaultDir) onSelected(result.vaultDir);
    else if (!result.canceled) onError(result.error || '保存目录失败');
  } catch (error) {
    onError(error instanceof Error ? error.message : '保存目录失败');
  }
}

export function VaultDirectoryActions({
  pending,
  revealLabel,
  onReveal,
  onPick,
  onRestart,
  disabled
}: {
  pending: string | null;
  revealLabel: string;
  onReveal?: () => void;
  onPick: () => void;
  onRestart: () => void;
  disabled: boolean;
}): ReactElement {
  return (
    <>
      <div className="settings-inline-actions">
        {onReveal ? (
          <button type="button" className="paper-button settings-inline-action" onClick={onReveal}>
            <FolderOpenIcon size={14} />
            {revealLabel}
          </button>
        ) : null}
        <button
          type="button"
          className="paper-button settings-inline-action"
          disabled={disabled}
          onClick={onPick}
        >
          <FolderIcon size={14} />
          更改目录
        </button>
      </div>
      {pending ? (
        <div className="settings-vault-pending" role="status">
          <p className="settings-hint">
            新目录已保存（{pending}），重启应用后生效。若设置了 STUDYDESK_VAULT
            环境变量，它将优先生效。
          </p>
          <button type="button" className="paper-button compact" onClick={onRestart}>
            立即重启生效
          </button>
        </div>
      ) : null}
    </>
  );
}
