import { useEffect, useRef, useState } from 'react';
import type { StudyDeskApi } from '../../../shared/api';
import {
  FRAME_FEEDBACK_MAX_MB_OPTIONS,
  type FrameFeedbackStats
} from '../../../shared/frameFeedback';
import type { PublicStudyDeskSettings, UpdateSettingsInput } from '../../../shared/settings';
import { FolderOpenIcon, OpenExternalIcon, TrashIcon } from '../ui/Icons';
import { StableActionButton } from '../ui/StableActionButton';

interface Props {
  bridge: NonNullable<StudyDeskApi['frameFeedback']>;
  settings: PublicStudyDeskSettings;
  saving: boolean;
  onSave: (patch: UpdateSettingsInput) => Promise<boolean>;
  onToast: (kind: 'success' | 'error' | 'info', text: string) => void;
}

export function formatAgentLabelSummary(
  stats: Pick<FrameFeedbackStats, 'agentUsefulCount' | 'agentUnnecessaryCount'>
): string {
  return `Agent 标正 ${stats.agentUsefulCount} / 标废 ${stats.agentUnnecessaryCount}`;
}

export function FrameFeedbackSettings({ bridge, settings, saving, onSave, onToast }: Props) {
  const [stats, setStats] = useState<FrameFeedbackStats | null>(null);
  const [action, setAction] = useState<'open' | 'export' | 'clear' | null>(null);
  const confirmation = useRef<HTMLDialogElement>(null);
  const enabled = settings.frameFeedbackEnabled;
  const maxMb = settings.frameFeedbackMaxMb;

  useEffect(() => {
    let current = true;
    bridge.getStats().then(
      (next) => {
        if (current) setStats(next);
      },
      (error: unknown) => {
        if (current) onToast('error', error instanceof Error ? error.message : String(error));
      }
    );
    return () => {
      current = false;
    };
  }, [bridge, enabled, maxMb, onToast]);

  async function run(next: NonNullable<typeof action>): Promise<void> {
    setAction(next);
    try {
      if (next === 'open') {
        const error = await bridge.openDir();
        if (error) throw new Error(error);
      } else if (next === 'export') {
        const result = await bridge.exportDataset();
        if (result.error) throw new Error(result.error);
        if (!result.canceled) onToast('success', `已导出 ${result.count ?? 0} 条样本`);
      } else {
        await bridge.clear();
        onToast('success', '样本库已清空');
      }
      setStats(await bridge.getStats());
    } catch (error) {
      onToast('error', error instanceof Error ? error.message : String(error));
    } finally {
      setAction(null);
    }
  }

  return (
    <section className="paper-card settings-section" aria-labelledby="frame-feedback-title">
      <h2 className="settings-h2" id="frame-feedback-title">
        本机有用帧样本库
      </h2>
      <div className="settings-row-item">
        <div>
          <strong>收集有用帧样本</strong>
          <p className="settings-hint">
            仅保存于本机应用目录，绝不上传网络或写入笔记库，用于后续训练个人关键帧筛选器
          </p>
        </div>
        <div className="pill-tabs" role="group" aria-label="收集有用帧样本">
          {[true, false].map((value) => (
            <button
              key={String(value)}
              type="button"
              className={`pill-tab${enabled === value ? ' is-active' : ''}`}
              aria-pressed={enabled === value}
              disabled={saving || action !== null}
              onClick={() => {
                if (enabled !== value)
                  void onSave({
                    frameFeedbackEnabled: value,
                    expectedBase: { frameFeedbackEnabled: enabled }
                  });
              }}
            >
              {value ? '已开启' : '已关闭'}
            </button>
          ))}
        </div>
      </div>
      <div className="settings-row-item">
        <strong>容量上限</strong>
        <div className="pill-tabs" role="group" aria-label="容量上限">
          {FRAME_FEEDBACK_MAX_MB_OPTIONS.map((mb) => (
            <button
              key={mb}
              type="button"
              className={`pill-tab${maxMb === mb ? ' is-active' : ''}`}
              aria-pressed={maxMb === mb}
              disabled={saving || action !== null}
              onClick={() => {
                if (maxMb !== mb)
                  void onSave({
                    frameFeedbackMaxMb: mb,
                    expectedBase: { frameFeedbackMaxMb: maxMb }
                  });
              }}
            >
              {mb >= 1000 ? `${mb / 1000} GB` : `${mb} MB`}
            </button>
          ))}
        </div>
      </div>
      <div className="settings-frame-feedback-footer">
        <p className="settings-hint" role="status">
          {stats ? (
            <>
              {stats.total} 条 · 强正 {stats.strongPositive} / 弱正 {stats.weakPositive} / 强负{' '}
              {stats.strongNegative} / 未审 {stats.unreviewed} · 覆盖 {stats.videos} 个视频 ·{' '}
              {(stats.imageBytes / 1024 ** 2).toFixed(1)} MB ·{' '}
              <span className="settings-agent-label-summary">{formatAgentLabelSummary(stats)}</span>
              {stats.skippedCount > 0 ? ` · 漏采 ${stats.skippedCount} 条` : ''}
            </>
          ) : (
            '样本统计暂不可用'
          )}
        </p>
        <div className="settings-inline-actions">
          <StableActionButton
            className="paper-button settings-inline-action"
            icon={<FolderOpenIcon size={14} />}
            spinner
            idleLabel="打开目录"
            busyLabel="打开中…"
            phase={action === 'open' ? 'busy' : 'idle'}
            disabled={action !== null || saving}
            onClick={() => void run('open')}
          />
          <StableActionButton
            className="paper-button settings-inline-action"
            icon={<OpenExternalIcon size={14} />}
            spinner
            idleLabel="导出数据集"
            busyLabel="导出中…"
            phase={action === 'export' ? 'busy' : 'idle'}
            disabled={action !== null || saving}
            onClick={() => void run('export')}
          />
          <StableActionButton
            className="paper-button settings-inline-action settings-inline-action--danger"
            icon={<TrashIcon size={14} />}
            spinner
            idleLabel="一键清空"
            busyLabel="清空中…"
            phase={action === 'clear' ? 'busy' : 'idle'}
            disabled={action !== null || saving}
            onClick={() => confirmation.current?.showModal()}
          />
        </div>
      </div>
      <dialog
        ref={confirmation}
        className="sa-overlay-card sa-overlay-card--narrow"
        aria-labelledby="frame-feedback-clear-title"
      >
        <div className="sa-overlay-head">
          <h2 className="sa-overlay-title" id="frame-feedback-clear-title">
            清空本机有用帧样本库？
          </h2>
          <p className="sa-overlay-subtitle">将删除库内全部样本、图片和漏采记录，无法恢复。</p>
        </div>
        <form method="dialog" className="sa-overlay-actions">
          <button className="ghost-button compact" autoFocus>
            取消
          </button>
          <button
            type="button"
            className="paper-button danger compact"
            onClick={() => {
              confirmation.current?.close();
              void run('clear');
            }}
          >
            确认清空
          </button>
        </form>
      </dialog>
    </section>
  );
}
