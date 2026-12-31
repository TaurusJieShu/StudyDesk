import type { ReactElement } from 'react';
import type { EndpointTestKind, TestEndpointResult } from '../../../shared/ipc';
import { StableActionButton } from './StableActionButton';

export interface EndpointSettingsFormProps {
  kind: EndpointTestKind;
  baseUrl: string;
  model: string;
  apiKey: string;
  modelLabel?: string;
  baseUrlPlaceholder?: string;
  modelPlaceholder?: string;
  hasSavedKey: boolean;
  savedKeyPreview?: string;
  keyPlaceholderWhenSaved?: string;
  apiKeyDisabled?: boolean;
  originWarning: boolean;
  testing: boolean;
  feedback?: TestEndpointResult;
  /** Optional embedding vector dimensions field (rendered only when provided). */
  dimensions?: number;
  onChangeDimensions?: (dims: number) => void;
  /** Optional OpenAI-compatible ASR per-request timeout in seconds (rendered only on ASR endpoints). */
  requestTimeoutSeconds?: string;
  onChangeRequestTimeoutSeconds?: (value: string) => void;
  /** Render the test button inline (false when parent places test action in footer bar). */
  showInlineTestBar?: boolean;
  onChangeBaseUrl: (value: string) => void;
  onChangeModel: (value: string) => void;
  onChangeApiKey: (value: string) => void;
  onClearKey: () => void;
  onTest: () => void;
}

/**
 * Shared OpenAI-compatible endpoint settings fields (ASR / LLM / Embedding).
 * Unifies origin-change credential isolation warnings (N01), per-endpoint busy state,
 * and draft-preserving key clearance in one place.
 */
export function EndpointSettingsForm({
  kind,
  baseUrl,
  model,
  apiKey,
  modelLabel = '模型名称',
  baseUrlPlaceholder = 'https://api.openai.com/v1',
  modelPlaceholder,
  hasSavedKey,
  savedKeyPreview,
  keyPlaceholderWhenSaved = '留空保持已保存密钥',
  apiKeyDisabled = false,
  originWarning,
  testing,
  feedback,
  dimensions,
  onChangeDimensions,
  requestTimeoutSeconds,
  onChangeRequestTimeoutSeconds,
  showInlineTestBar = true,
  onChangeBaseUrl,
  onChangeModel,
  onChangeApiKey,
  onClearKey,
  onTest
}: EndpointSettingsFormProps): ReactElement {
  return (
    <>
      <div className="settings-form-grid">
        <label className="settings-field">
          <span>Base URL</span>
          <input
            className="paper-input mono"
            type="url"
            value={baseUrl}
            onChange={(e) => onChangeBaseUrl(e.target.value)}
            placeholder={baseUrlPlaceholder}
          />
        </label>
        <label className="settings-field">
          <span>{modelLabel}</span>
          <input
            className="paper-input mono"
            type="text"
            value={model}
            onChange={(e) => onChangeModel(e.target.value)}
            placeholder={modelPlaceholder}
          />
        </label>
        {typeof dimensions === 'number' && onChangeDimensions ? (
          <label className="settings-field">
            <span>向量维度</span>
            <input
              className="paper-input mono"
              type="number"
              min={64}
              max={4096}
              value={dimensions}
              onChange={(e) => onChangeDimensions(Number(e.target.value) || 1536)}
            />
          </label>
        ) : null}
        {kind === 'asr' && onChangeRequestTimeoutSeconds ? (
          <label className="settings-field">
            <span>单次请求超时（秒）</span>
            <input
              className="paper-input mono"
              type="number"
              min={15}
              max={300}
              step={1}
              value={requestTimeoutSeconds ?? ''}
              onChange={(e) => onChangeRequestTimeoutSeconds(e.target.value)}
              placeholder="默认 45（15–300，留空回默认）"
              data-testid="asr-request-timeout"
            />
          </label>
        ) : null}
        <label className={`settings-field${typeof dimensions === 'number' ? '' : ' is-wide'}`}>
          <span>
            API Key{' '}
            {hasSavedKey ? <em className="key-saved-tag mono">已保存 {savedKeyPreview}</em> : null}
          </span>
          <div className="field-row">
            <input
              className="paper-input mono"
              type="password"
              value={apiKey}
              disabled={apiKeyDisabled}
              onChange={(e) => onChangeApiKey(e.target.value)}
              placeholder={
                apiKeyDisabled
                  ? '请先输入合法的 http(s) Base URL'
                  : hasSavedKey
                    ? keyPlaceholderWhenSaved
                    : kind === 'asr'
                      ? '本地/局域网自建 ASR 可留空，公网服务填 sk-...'
                      : 'sk-...'
              }
              autoComplete="off"
            />
            {hasSavedKey ? (
              <StableActionButton
                className="ghost-button compact"
                idleLabel="清除"
                onClick={onClearKey}
              />
            ) : null}
          </div>
        </label>
      </div>
      {originWarning ? (
        <div className="sa-floating-notice" role="alert" data-testid={`origin-key-warning-${kind}`}>
          接口来源已变更：为防止旧服务的 API Key 发给新地址，请重新输入新地址的 API
          Key（或先点击「清除」旧密钥）。
        </div>
      ) : null}
      {showInlineTestBar ? (
        <>
          <div className="settings-inline-actions">
            <StableActionButton
              className="paper-button compact"
              idleLabel="测试连接"
              busyLabel="测试中…"
              reserveLabels={['测试连接', '测试连通性', '测试中…']}
              phase={testing ? 'busy' : 'idle'}
              disabled={testing || originWarning}
              spinner
              onClick={onTest}
              data-testid={`endpoint-test-button-${kind}`}
            />
          </div>
          <div className="settings-test-feedback-slot" aria-live="polite">
            {feedback ? (
              <span className={`test-feedback${feedback.ok ? ' is-ok' : ' is-err'}`}>
                {feedback.ok
                  ? `连通正常（${feedback.latencyMs ?? 0}ms）${feedback.testedBaseUrl ? ` · ${feedback.testedBaseUrl}` : ''}${feedback.detail ? ` · ${feedback.detail}` : ''}${feedback.usedUnsavedDraft ? '（当前草稿）' : ''}`
                  : feedback.error}
              </span>
            ) : null}
          </div>
        </>
      ) : null}
    </>
  );
}
