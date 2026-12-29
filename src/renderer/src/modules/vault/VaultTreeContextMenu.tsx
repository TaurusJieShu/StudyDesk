import { desktopSystemLabels } from '../../../../shared/shortcutLabels';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactElement } from 'react';
import type { VaultTreeNode } from '../../../../shared/vaultWorkspace';
import {
  EditIcon,
  FileTextIcon,
  FileManagerIcon,
  NewFolderIcon,
  NewNoteIcon,
  ObsidianIcon,
  PlusIcon,
  TrashIcon
} from './VaultIcons';

type Props = {
  node: VaultTreeNode;
  x: number;
  y: number;
  onClose: () => void;
  onOpen: (newTab?: boolean) => void;
  onCreateNote: () => void;
  onCreateFolder: () => void;
  onRename: () => void;
  onReveal: () => void;
  onOpenInObsidian?: (relPath: string) => void;
  onTrash: () => void;
};
export function VaultTreeContextMenu({
  node,
  x,
  y,
  onClose,
  onOpen,
  onCreateNote,
  onCreateFolder,
  onRename,
  onReveal,
  onOpenInObsidian,
  onTrash
}: Props) {
  const ref = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState({ x, y });
  const protectedItem = node.isGeneratedMoc || node.name === '_MOC.md' || node.relPath === 'notes';
  useLayoutEffect(() => {
    const rect = ref.current?.getBoundingClientRect();
    if (rect)
      setPosition({
        x: Math.max(0, Math.min(x, window.innerWidth - rect.width)),
        y: Math.max(0, Math.min(y, window.innerHeight - rect.height))
      });
    ref.current?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  }, [x, y]);
  useEffect(() => {
    const click = (event: PointerEvent) => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose();
    };
    document.addEventListener('pointerdown', click);
    document.addEventListener('keydown', key);
    return () => {
      document.removeEventListener('pointerdown', click);
      document.removeEventListener('keydown', key);
    };
  }, [onClose]);
  const item = (
    label: string,
    action: () => void,
    icon: ReactElement,
    options?: { disabled?: boolean; danger?: boolean }
  ) => (
    <button
      role="menuitem"
      type="button"
      className={options?.danger ? 'is-danger' : undefined}
      disabled={options?.disabled}
      title={options?.disabled ? '此项目受保护，无法修改' : undefined}
      onClick={() => {
        action();
        onClose();
      }}
    >
      <span className="vault-tree-menu-icon" aria-hidden="true">
        {icon}
      </span>
      <span>{label}</span>
    </button>
  );
  return (
    <div
      ref={ref}
      className="vault-tree-menu"
      role="menu"
      style={{ left: position.x, top: position.y }}
    >
      {node.kind === 'file' ? (
        <>
          {item('打开', () => onOpen(), <FileTextIcon size={15} />)}
          {item('在新标签打开', () => onOpen(true), <PlusIcon size={15} />)}
        </>
      ) : (
        <>
          {item('新建子笔记', onCreateNote, <NewNoteIcon size={15} />)}
          {item('新建子文件夹', onCreateFolder, <NewFolderIcon size={15} />)}
        </>
      )}
      {item('重命名', onRename, <EditIcon size={15} />, { disabled: protectedItem })}
      {item(desktopSystemLabels().revealIn, onReveal, <FileManagerIcon size={15} />)}
      {node.kind === 'file' &&
        onOpenInObsidian &&
        item(
          '在 Obsidian 中打开',
          () => onOpenInObsidian(node.relPath),
          <ObsidianIcon size={15} />
        )}
      <div className="vault-tree-menu-separator" role="separator" />
      {item(`移入${desktopSystemLabels().trash}`, onTrash, <TrashIcon size={15} />, {
        disabled: protectedItem,
        danger: true
      })}
    </div>
  );
}
