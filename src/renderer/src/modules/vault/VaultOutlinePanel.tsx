import { CloseIcon, OutlineIcon } from './VaultIcons';

export type VaultHeading = { level: number; text: string; index: number; id?: string };
export function extractHeadingsFallback(body: string): VaultHeading[] {
  let fence = '';
  const result: VaultHeading[] = [];
  for (const line of body.split('\n')) {
    const marker = /^\s*(`{3,}|~{3,})/.exec(line)?.[1];
    if (marker) {
      if (!fence) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) fence = '';
      continue;
    }
    if (fence) continue;
    const match = /^\s{0,3}(#{1,4})(?:\s+|$)(.*)$/.exec(line);
    if (match)
      result.push({
        level: match[1]!.length,
        text: match[2]!.replace(/\s+#+\s*$/, ''),
        index: result.length
      });
  }
  return result;
}
export function VaultOutlinePanel({
  headings,
  onNavigate,
  onClose
}: {
  headings: VaultHeading[];
  onNavigate: (heading: VaultHeading) => void;
  onClose: () => void;
}) {
  return (
    <aside className="vault-outline" aria-label="大纲">
      <div className="vault-outline-header">
        <span className="vault-outline-title">
          <OutlineIcon size={14} />
          <span>大纲</span>
        </span>
        <button
          type="button"
          className="vault-icon-button"
          aria-label="关闭大纲"
          title="关闭大纲"
          onClick={onClose}
        >
          <CloseIcon size={14} />
        </button>
      </div>
      <nav>
        {headings.length === 0 ? (
          <p className="vault-outline-empty">暂无标题</p>
        ) : (
          headings.map((h) => (
            <button
              type="button"
              className={`vault-outline-item vault-outline-level-${h.level}`}
              key={h.index}
              title={h.text}
              onClick={() => onNavigate(h)}
            >
              {h.text || '无标题'}
            </button>
          ))
        )}
      </nav>
    </aside>
  );
}
