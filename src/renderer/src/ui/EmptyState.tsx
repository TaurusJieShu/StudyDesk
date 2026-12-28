import type { ReactElement } from 'react';
import { FrameIcon } from './Icons';

export function EmptyState(): ReactElement {
  return (
    <section className="empty-state" data-testid="empty-state" aria-label="还没有速记">
      <div className="empty-visual" aria-hidden="true">
        <FrameIcon size={44} />
      </div>
      <h2 className="empty-title">
        按 <kbd>S</kbd> 框住这一帧
      </h2>
      <p className="empty-copy">
        在左侧媒体画面拖一个框，松开就落成一张卡。写一句话按 Enter 存下，不写也行。
      </p>
      <ul className="shortcut-list">
        <li>
          <kbd>S</kbd>
          <span>框选画面</span>
        </li>
        <li>
          <kbd>Enter</kbd>
          <span>记一句</span>
        </li>
        <li>
          <kbd>A</kbd>
          <span>抓取最近 30 秒语音转写</span>
        </li>
      </ul>
    </section>
  );
}
