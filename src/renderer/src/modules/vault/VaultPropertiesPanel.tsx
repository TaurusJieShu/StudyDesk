import { useId, useRef, useState } from 'react';
import type { VaultPropertyEntry } from '../../../../shared/vaultWorkspace';
import { ChevronRightIcon, CloseIcon, LockIcon, PlusIcon } from './VaultIcons';

export type VaultPropertyPatchOp =
  | { op: 'set_scalar'; key: string; value: string | number | boolean | null }
  | { op: 'set_list'; key: string; items: string[] }
  | { op: 'add_property'; key: string; valueType: 'string' | 'list'; value: string | string[] }
  | { op: 'delete_property'; key: string };

const reservedKeys = new Set([
  'studydesk',
  'distill_task_id',
  'distill_pack_id',
  'distill_task_ids',
  'distill_pack_ids',
  'distill_source_urls',
  'type'
]);
const standardKeys = new Set(['subject', 'course', 'lesson', 'kind', 'tags', 'aliases']);
export function isReservedSystemPropertyKey(key: string): boolean {
  return reservedKeys.has(key.trim().toLowerCase());
}
export function validateNewPropertyInput(key: string, value: string): string | null {
  if (!key.trim()) return '请输入属性名';
  if (isReservedSystemPropertyKey(key)) return '该属性名由系统保留';
  if (key !== key.trim() || !/^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u.test(key))
    return '属性名只能包含文字、数字、下划线、点或连字符';
  if ([...value].some((char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
    return '属性值不能包含控制字符';
  return null;
}
export function deduplicatePropertyItems(items: string[]): string[] {
  return [...new Set(items.map((item) => item.trim()).filter(Boolean))];
}

export function isPropertyCompositionEvent(event: {
  nativeEvent?: { isComposing?: boolean; keyCode?: number };
  isComposing?: boolean;
  keyCode?: number;
}): boolean {
  return Boolean(event.isComposing || event.nativeEvent?.isComposing || event.keyCode === 229);
}

type Props = {
  properties: VaultPropertyEntry[];
  editable?: boolean;
  busy?: boolean;
  readOnly?: boolean;
  initialOpen?: boolean;
  document?: { readOnly: boolean };
  onPatchProperties?: (
    ops: VaultPropertyPatchOp[]
  ) => Promise<{ ok: boolean; error?: string }> | void;
};

/**
 * V10: while an IME composition is active, a blur must defer the scalar commit
 * until compositionend so the final value is submitted exactly once.
 */
export function createPropertyScalarCompositionGate<T>(commit: (value: T) => void) {
  let composing = false;
  let deferred: T | null = null;
  return {
    start(): void {
      composing = true;
    },
    end(): void {
      composing = false;
      const value = deferred;
      deferred = null;
      if (value !== null) commit(value);
    },
    blur(value: T): 'defer' | 'commit' {
      if (composing) {
        deferred = value;
        return 'defer';
      }
      commit(value);
      return 'commit';
    },
    get composing(): boolean {
      return composing;
    },
    get deferred(): T | null {
      return deferred;
    }
  };
}

export function VaultPropertiesPanel({
  properties,
  editable = false,
  busy = false,
  readOnly = false,
  initialOpen = false,
  document,
  onPatchProperties
}: Props) {
  const [open, setOpen] = useState(initialOpen);
  const [editing, setEditing] = useState<string | null>(null);
  const [draft, setDraft] = useState('');
  const [listDrafts, setListDrafts] = useState<Record<string, string>>({});
  const [adding, setAdding] = useState(false);
  const [newKey, setNewKey] = useState('');
  const [newType, setNewType] = useState<'string' | 'list'>('string');
  const [newValue, setNewValue] = useState('');
  const [error, setError] = useState('');
  const [pending, setPending] = useState(false);
  const gridId = useId();
  const inFlight = useRef(false);
  const cancelBlur = useRef(false);
  const compositionRef = useRef(false);
  const saveScalarRef = useRef<(p: VaultPropertyEntry) => Promise<void>>(async () => {});
  const compositionGateRef = useRef<ReturnType<
    typeof createPropertyScalarCompositionGate<VaultPropertyEntry>
  > | null>(null);
  if (!compositionGateRef.current) {
    compositionGateRef.current = createPropertyScalarCompositionGate<VaultPropertyEntry>((entry) => {
      void saveScalarRef.current(entry);
    });
  }
  const canEdit = editable && !readOnly && !document?.readOnly && !!onPatchProperties;
  const disabled = busy || pending;

  async function patch(op: VaultPropertyPatchOp): Promise<boolean> {
    if (!canEdit || busy || inFlight.current || !onPatchProperties) return false;
    inFlight.current = true;
    setPending(true);
    setError('');
    try {
      const result = await onPatchProperties([op]);
      if (result && !result.ok) {
        setError(result.error || '属性保存失败，请重试');
        return false;
      }
      return true;
    } catch (err) {
      setError(err instanceof Error ? err.message : '属性保存失败，请重试');
      return false;
    } finally {
      inFlight.current = false;
      setPending(false);
    }
  }
  async function saveScalar(p: VaultPropertyEntry) {
    if (cancelBlur.current) {
      cancelBlur.current = false;
      return;
    }
    let value: string | number | boolean | null = draft;
    if (p.valueType === 'number') {
      if (!draft.trim() || !Number.isFinite(Number(draft))) {
        setError('请输入有效数字');
        return;
      }
      value = Number(draft);
    } else if (p.valueType === 'boolean') {
      if (!/^(true|false)$/i.test(draft.trim())) {
        setError('请输入 true 或 false');
        return;
      }
      value = draft.trim().toLowerCase() === 'true';
    } else if (p.valueType === 'null' && !draft.trim()) value = null;
    if (draft === p.displayValue) {
      setEditing(null);
      return;
    }
    if (await patch({ op: 'set_scalar', key: p.key, value })) setEditing(null);
  }
  saveScalarRef.current = saveScalar;
  const handleScalarBlur = (p: VaultPropertyEntry): void => {
    compositionGateRef.current?.blur(p);
  };
  const handleCompositionStart = (): void => {
    compositionRef.current = true;
    compositionGateRef.current?.start();
  };
  const handleCompositionEnd = (): void => {
    compositionRef.current = false;
    compositionGateRef.current?.end();
  };
  async function addListItem(p: VaultPropertyEntry) {
    const item = (listDrafts[p.key] ?? '').trim();
    if (!item) return;
    const items = p.items ?? [];
    if (items.includes(item)) {
      setListDrafts((prev) => ({ ...prev, [p.key]: '' }));
      return;
    }
    if (await patch({ op: 'set_list', key: p.key, items: [...items, item] }))
      setListDrafts((prev) => ({ ...prev, [p.key]: '' }));
  }
  async function addProperty() {
    const validation = validateNewPropertyInput(newKey, newValue);
    if (validation) {
      setError(validation);
      return;
    }
    if (properties.some((p) => p.key === newKey)) {
      setError('属性名已存在');
      return;
    }
    const value = newType === 'list' ? deduplicatePropertyItems(newValue.split(/[,，]/)) : newValue;
    if (await patch({ op: 'add_property', key: newKey, valueType: newType, value })) {
      setAdding(false);
      setNewKey('');
      setNewValue('');
      setNewType('string');
    }
  }
  return (
    <section
      className={`vault-properties${open ? ' is-open' : ''}`}
      data-testid="vault-properties-panel"
    >
      <button
        type="button"
        className="vault-properties-toggle"
        aria-expanded={open}
        aria-controls={open ? gridId : undefined}
        onClick={() => setOpen(!open)}
      >
        <span>属性</span>
        <span className="vault-properties-count">({properties.length})</span>
        <ChevronRightIcon
          className={`vault-properties-chevron${open ? ' is-open' : ''}`}
          size={14}
        />
      </button>
      {open && (
        <>
          <dl className="vault-properties-grid" id={gridId}>
            {properties.map((p, i) => {
              const locked =
                !!p.isSystemBinding ||
                [
                  'studydesk',
                  'distill_task_id',
                  'distill_pack_id',
                  'distill_task_ids',
                  'distill_pack_ids',
                  'distill_source_urls'
                ].includes(p.key.trim().toLowerCase()) ||
                (p.key.trim().toLowerCase() === 'type' &&
                  p.displayValue.trim().toLowerCase() === 'course_moc') ||
                (p.valueType === 'list' && !p.items) ||
                p.readonly ||
                p.valueType === 'block_scalar' ||
                p.valueType === 'opaque';
              const reason = p.isSystemBinding
                ? '系统关联字段，只读保护'
                : p.readonlyReason || '只读属性，无法编辑';
              const rowEditable = canEdit && !locked;
              return (
                <div className="vault-property" key={`${p.key}-${i}`}>
                  <dt>
                    <span className="vault-property-key" title={p.key}>
                      {p.key}
                    </span>
                    {locked && (
                      <span
                        className="vault-property-lock"
                        role="img"
                        title={reason}
                        aria-label={reason}
                      >
                        <LockIcon size={12} />
                      </span>
                    )}
                    {rowEditable && !standardKeys.has(p.key.trim().toLowerCase()) && (
                      <button
                        type="button"
                        className="vault-property-delete"
                        aria-label={`删除属性 ${p.key}`}
                        title="删除属性"
                        disabled={disabled}
                        onClick={() => void patch({ op: 'delete_property', key: p.key })}
                      >
                        <CloseIcon size={12} />
                      </button>
                    )}
                  </dt>
                  <dd>
                    {p.valueType === 'list' && p.items ? (
                      <>
                        {p.items.map((item, index) => (
                          <span className="vault-property-pill" key={`${item}-${index}`}>
                            {item}
                            {rowEditable && (
                              <button
                                type="button"
                                className="vault-property-pill-remove"
                                aria-label={`移除 ${item}`}
                                title={`移除 ${item}`}
                                disabled={disabled}
                                onClick={() =>
                                  void patch({
                                    op: 'set_list',
                                    key: p.key,
                                    items: p.items!.filter((_, j) => j !== index)
                                  })
                                }
                              >
                                <CloseIcon size={11} />
                              </button>
                            )}
                          </span>
                        ))}
                        {rowEditable && (
                          <input
                            className="vault-property-input vault-property-list-input"
                            aria-label={`添加 ${p.key} 标签`}
                            placeholder="+ 标签"
                            disabled={disabled}
                            value={listDrafts[p.key] ?? ''}
                            onChange={(e) =>
                              setListDrafts((prev) => ({ ...prev, [p.key]: e.target.value }))
                            }
                            onKeyDown={(e) => {
                              if (isPropertyCompositionEvent(e)) return;
                              if (e.key === 'Enter') {
                                e.preventDefault();
                                void addListItem(p);
                              }
                            }}
                          />
                        )}
                      </>
                    ) : rowEditable && editing === p.key ? (
                      p.key.toLowerCase() === 'kind' && p.valueType === 'string' ? (
                        <select
                          className="vault-property-input"
                          aria-label={`编辑 ${p.key}`}
                          autoFocus
                          disabled={disabled}
                          value={draft}
                          onChange={(e) => setDraft(e.target.value)}
                          onBlur={() => handleScalarBlur(p)}
                          onCompositionStart={handleCompositionStart}
                          onCompositionEnd={handleCompositionEnd}
                          onKeyDown={(e) => {
                            if (isPropertyCompositionEvent(e)) return;
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void saveScalar(p);
                            } else if (e.key === 'Escape') {
                              cancelBlur.current = true;
                              setEditing(null);
                            }
                          }}
                        >
                          {!['笔记', '预习', '复习'].includes(draft) && (
                            <option value={draft}>{draft}</option>
                          )}
                          <option value="笔记">笔记</option>
                          <option value="预习">预习</option>
                          <option value="复习">复习</option>
                        </select>
                      ) : (
                        <input
                          className="vault-property-input"
                          aria-label={`编辑 ${p.key}`}
                          autoFocus
                          disabled={disabled}
                          value={draft}
                          onChange={(e) => setDraft(e.target.value)}
                          onBlur={() => handleScalarBlur(p)}
                          onCompositionStart={handleCompositionStart}
                          onCompositionEnd={handleCompositionEnd}
                          onKeyDown={(e) => {
                            if (isPropertyCompositionEvent(e)) return;
                            if (e.key === 'Enter') {
                              e.preventDefault();
                              void saveScalar(p);
                            } else if (e.key === 'Escape') {
                              cancelBlur.current = true;
                              setEditing(null);
                            }
                          }}
                        />
                      )
                    ) : rowEditable ? (
                      <button
                        type="button"
                        className="vault-property-value"
                        aria-label={`编辑 ${p.key}`}
                        title={`编辑 ${p.key}`}
                        disabled={disabled}
                        onClick={() => {
                          cancelBlur.current = false;
                          setError('');
                          setDraft(p.displayValue);
                          setEditing(p.key);
                        }}
                      >
                        {p.displayValue || '空'}
                      </button>
                    ) : (
                      p.displayValue
                    )}
                  </dd>
                </div>
              );
            })}
          </dl>
          {canEdit ? (
            <>
              {adding ? (
                <div className="vault-property-add-form">
                  <input
                    className="vault-property-input"
                    aria-label="属性名"
                    placeholder="属性名"
                    value={newKey}
                    disabled={disabled}
                    onChange={(e) => setNewKey(e.target.value)}
                  />
                  <select
                    className="vault-property-input"
                    aria-label="属性类型"
                    value={newType}
                    disabled={disabled}
                    onChange={(e) => setNewType(e.target.value as 'string' | 'list')}
                  >
                    <option value="string">文本</option>
                    <option value="list">列表</option>
                  </select>
                  <input
                    className="vault-property-input"
                    aria-label="属性值"
                    placeholder={newType === 'list' ? '值（逗号分隔）' : '值'}
                    value={newValue}
                    disabled={disabled}
                    onChange={(e) => setNewValue(e.target.value)}
                    onKeyDown={(e) => {
                      if (isPropertyCompositionEvent(e)) return;
                      if (e.key === 'Enter') {
                        e.preventDefault();
                        void addProperty();
                      }
                    }}
                  />
                  <button type="button" disabled={disabled} onClick={() => void addProperty()}>
                    确认
                  </button>
                  <button
                    type="button"
                    disabled={disabled}
                    onClick={() => {
                      setAdding(false);
                      setError('');
                    }}
                  >
                    取消
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="vault-property-add"
                  disabled={disabled}
                  onClick={() => {
                    setError('');
                    setAdding(true);
                  }}
                >
                  <PlusIcon size={13} />
                  <span>添加笔记属性</span>
                </button>
              )}
              {error && (
                <p className="vault-property-error" role="alert">
                  {error}
                </p>
              )}
            </>
          ) : (
            <p className="vault-properties-note">
              属性暂为只读展示，保存正文时原样保留所有 YAML 字段与注释
            </p>
          )}
        </>
      )}
    </section>
  );
}
