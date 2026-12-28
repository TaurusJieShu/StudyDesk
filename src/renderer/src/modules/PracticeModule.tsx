import '../styles/practice-polish.css';
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactElement } from 'react';
import type { ModuleSurfaceMode } from '../../../shared/modules';
import type {
  AttemptRecord,
  CreateQuestionInput,
  PracticeIntensity,
  PracticePaper,
  PracticeSummary,
  QuestionRecord,
  QuestionType,
  ReviewBucket
} from '../../../shared/practice';
import { CheckListIcon, PlayIcon, PopoutIcon, RefreshIcon, TrashIcon } from '../ui/Icons';

interface PracticeModuleProps {
  surfaceMode: ModuleSurfaceMode;
  onToast: (tone: 'info' | 'success' | 'error', text: string) => void;
  onRevealPath: (targetPath: string) => void;
  onDetachWindow?: () => void;
}

const QUESTION_TYPES: Array<{ id: QuestionType; label: string }> = [
  { id: 'single', label: '单选' },
  { id: 'multi', label: '多选' },
  { id: 'blank', label: '填空' },
  { id: 'essay', label: '解答' }
];

const INTENSITY_PRESETS: Array<{
  id: PracticeIntensity;
  title: string;
  sub: string;
  count: number;
}> = [
  { id: 'smart', title: '智能推荐', sub: '按到期与犹豫状态', count: 12 },
  { id: 'light', title: '轻松刷', sub: '5–10 题', count: 8 },
  { id: 'standard', title: '标准刷', sub: '15–25 题', count: 15 },
  { id: 'sprint', title: '冲刺刷', sub: '30–50 题', count: 30 }
];

const BUCKET_LABEL: Record<ReviewBucket, string> = {
  due: '已到期',
  upcoming: '未到期',
  unpracticed: '未练习',
  mastered: '已过关'
};

const TYPE_LABEL: Record<QuestionType, string> = {
  single: '单选',
  multi: '多选',
  blank: '填空',
  essay: '解答'
};

function optionCode(option: string): string {
  const match = option.trim().match(/^([A-Z])\s*[.、:：)\]]/i);
  return match?.[1] ? match[1].toUpperCase() : option.trim();
}

export function PracticeModule({
  surfaceMode,
  onToast,
  onRevealPath,
  onDetachWindow
}: PracticeModuleProps): ReactElement {
  const [tab, setTab] = useState<'setup' | 'drill' | 'bank'>('setup');
  const [summary, setSummary] = useState<PracticeSummary | null>(null);
  const [questions, setQuestions] = useState<QuestionRecord[]>([]);
  const [loading, setLoading] = useState(false);

  // Setup filters (mirroring the Paper reference design)
  const [selectedBucket, setSelectedBucket] = useState<ReviewBucket | 'all'>('all');
  const [selectedSubject, setSelectedSubject] = useState<string>('');
  const [selectedTypes, setSelectedTypes] = useState<QuestionType[]>([
    'single',
    'multi',
    'blank',
    'essay'
  ]);
  const [avoidCorrect, setAvoidCorrect] = useState(false);
  const [intensity, setIntensity] = useState<PracticeIntensity>('smart');
  const [questionCount, setQuestionCount] = useState(12);
  const [hesitateSec, setHesitateSec] = useState(45);
  const [examDate, setExamDate] = useState('');

  // Active drill state
  const [activePaper, setActivePaper] = useState<PracticePaper | null>(null);
  const [drillIndex, setDrillIndex] = useState(0);
  const [selectedOptions, setSelectedOptions] = useState<string[]>([]);
  const [userAnswer, setUserAnswer] = useState('');
  const [userNote, setUserNote] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [dwellSeconds, setDwellSeconds] = useState(0);
  const [lastAttempt, setLastAttempt] = useState<AttemptRecord | null>(null);
  const [correctReason, setCorrectReason] = useState('');
  const [showCorrection, setShowCorrection] = useState(false);
  const dwellRef = useRef<number | null>(null);

  // Quick-add question form
  const [newSubject, setNewSubject] = useState('');
  const [newChapter, setNewChapter] = useState('');
  const [newType, setNewType] = useState<QuestionType>('single');
  const [newStem, setNewStem] = useState('');
  const [newOptionsRaw, setNewOptionsRaw] = useState('');
  const [newAnswer, setNewAnswer] = useState('');
  const [newAnalysis, setNewAnalysis] = useState('');

  const loadData = useCallback(async () => {
    if (!window.studydesk?.practice) return;
    setLoading(true);
    try {
      const [sum, list] = await Promise.all([
        window.studydesk.practice.getSummary(),
        window.studydesk.practice.listQuestions()
      ]);
      setSummary(sum);
      setQuestions(list);
      if (sum.hesitateThresholdSeconds > 0) setHesitateSec(sum.hesitateThresholdSeconds);
    } catch {
      // Plugin may not be mounted yet.
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  // Dwell timer while drilling an unanswered question
  useEffect(() => {
    if (tab !== 'drill' || !activePaper || revealed) {
      if (dwellRef.current !== null) {
        window.clearInterval(dwellRef.current);
        dwellRef.current = null;
      }
      return;
    }
    dwellRef.current = window.setInterval(() => {
      setDwellSeconds((s) => s + 1);
    }, 1000);
    return () => {
      if (dwellRef.current !== null) {
        window.clearInterval(dwellRef.current);
        dwellRef.current = null;
      }
    };
  }, [tab, activePaper, revealed, drillIndex]);

  const toggleType = (type: QuestionType): void => {
    setSelectedTypes((prev) => {
      if (prev.includes(type)) {
        return prev.length > 1 ? prev.filter((t) => t !== type) : prev;
      }
      return [...prev, type];
    });
  };

  const handleStartPaper = async (): Promise<void> => {
    if (!window.studydesk?.practice) {
      onToast('error', '错题复练插件尚未就绪');
      return;
    }
    const res = await window.studydesk.practice.generatePaper({
      intensity,
      count: questionCount,
      buckets: selectedBucket === 'all' ? undefined : [selectedBucket],
      types: selectedTypes,
      subject: selectedSubject || undefined,
      avoidRecentlyCorrect: avoidCorrect,
      examDate: examDate || null,
      hesitateThresholdSeconds: hesitateSec
    });
    if (res.ok && res.paper && res.paper.frozenQuestions.length > 0) {
      setActivePaper(res.paper);
      setDrillIndex(0);
      setSelectedOptions([]);
      setUserAnswer('');
      setUserNote('');
      setRevealed(false);
      setDwellSeconds(0);
      setLastAttempt(null);
      setShowCorrection(false);
      setTab('drill');
      onToast('success', `已生成冻结练习卷（${res.paper.frozenQuestions.length} 题）`);
    } else {
      onToast('error', res.error ?? '当前筛选条件下没有可练题目，请先录入错题');
    }
  };

  const currentQuestion = activePaper?.frozenQuestions[drillIndex] ?? null;

  const handleSubmitJudgment = async (isCorrect: boolean): Promise<void> => {
    if (!activePaper || !currentQuestion || !window.studydesk?.practice) return;
    const autoHesitant = dwellSeconds >= (activePaper.hesitateThresholdSeconds || hesitateSec);
    const res = await window.studydesk.practice.submitAttempt({
      questionId: currentQuestion.id,
      paperId: activePaper.id,
      userAnswer: userAnswer.trim(),
      isCorrect,
      activeSeconds: dwellSeconds,
      confidence: autoHesitant ? 'hesitant' : 'sure',
      hesitateThresholdSeconds: activePaper.hesitateThresholdSeconds || hesitateSec,
      userNote: userNote.trim()
    });
    if (res.ok && res.attempt) {
      setLastAttempt(res.attempt);
      setRevealed(true);
      onToast(
        isCorrect ? 'success' : 'info',
        res.attempt.hesitant
          ? `已记录作答（停留 ${dwellSeconds}s，已自动标记「犹豫」）`
          : isCorrect
            ? '已判对并更新复习排期'
            : '已记错，进入近期复习池'
      );
      void loadData();
    } else if (res.error) {
      onToast('error', res.error);
    }
  };

  const handleApplyCorrection = async (newCorrect: boolean): Promise<void> => {
    if (!lastAttempt || !window.studydesk?.practice) return;
    const res = await window.studydesk.practice.correctAttempt({
      attemptId: lastAttempt.id,
      newCorrect,
      reason: correctReason.trim() || '复核后手动纠正判分'
    });
    if (res.ok) {
      onToast('success', '已追加判分纠正记录（原判分保留不可篡改）');
      setLastAttempt((prev) => (prev ? { ...prev, effectiveCorrect: newCorrect } : prev));
      setShowCorrection(false);
      setCorrectReason('');
      void loadData();
    } else if (res.error) {
      onToast('error', res.error);
    }
  };

  const handleNextQuestion = async (): Promise<void> => {
    if (!activePaper) return;
    if (drillIndex + 1 < activePaper.frozenQuestions.length) {
      setDrillIndex((i) => i + 1);
      setSelectedOptions([]);
      setUserAnswer('');
      setUserNote('');
      setRevealed(false);
      setDwellSeconds(0);
      setLastAttempt(null);
      setShowCorrection(false);
    } else {
      await window.studydesk?.practice.completePaper(activePaper.id);
      onToast('success', '本套练习已完成并更新复习桶');
      setTab('setup');
      void loadData();
    }
  };

  const handleExportMarkdown = async (): Promise<void> => {
    if (!activePaper || !window.studydesk?.practice) return;
    const res = await window.studydesk.practice.exportPaperMarkdown(activePaper.id);
    if (res.ok && res.path) {
      onToast('success', '已导出做题版 Markdown（不污染 Vault）');
      onRevealPath(res.path);
    } else {
      onToast('error', res.error ?? '导出失败');
    }
  };

  const handleCreateQuestion = async (event: FormEvent): Promise<void> => {
    event.preventDefault();
    if (!window.studydesk?.practice) return;
    if (!newSubject.trim() || !newStem.trim() || !newAnswer.trim()) {
      onToast('error', '请填写科目、题干和参考答案');
      return;
    }
    const payload: CreateQuestionInput = {
      subject: newSubject.trim(),
      chapter: newChapter.trim(),
      type: newType,
      stem: newStem.trim(),
      options: newOptionsRaw
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean),
      answer: newAnswer.trim(),
      analysis: newAnalysis.trim(),
      sourceAnchor: { kind: 'manual', label: '手动录入' }
    };
    const res = await window.studydesk.practice.createQuestion(payload);
    if (res.ok) {
      onToast('success', '错题已录入，等待复练');
      setNewStem('');
      setNewOptionsRaw('');
      setNewAnswer('');
      setNewAnalysis('');
      await loadData();
    } else {
      onToast('error', res.error ?? '录入失败');
    }
  };

  const handleSelectOption = (option: string): void => {
    if (!currentQuestion || revealed) return;
    if (currentQuestion.type === 'multi') {
      const exists = selectedOptions.includes(option);
      const toggled = exists
        ? selectedOptions.filter((item) => item !== option)
        : [...selectedOptions, option];
      const ordered = currentQuestion.options.filter((item) => toggled.includes(item));
      setSelectedOptions(ordered);
      setUserAnswer(ordered.map(optionCode).join(','));
      return;
    }
    setSelectedOptions([option]);
    setUserAnswer(optionCode(option));
  };

  const total = summary?.total ?? 0;
  const pct = (n: number): string => (total > 0 ? `${(n / total) * 100}%` : '0%');
  const matchingCount = questions.filter((q) => {
    if (selectedBucket !== 'all' && q.bucket !== selectedBucket) return false;
    if (selectedSubject && q.subject !== selectedSubject) return false;
    if (selectedTypes.length > 0 && !selectedTypes.includes(q.type)) return false;
    if (avoidCorrect && q.bucket === 'mastered') return false;
    return true;
  }).length;
  const plannedCount = Math.min(matchingCount, questionCount);

  return (
    <section
      className={`page-module practice-module is-${surfaceMode}`}
      aria-label="错题整理与复练"
      data-testid="practice-module"
    >
      <header className="page-header">
        <div>
          <h1 className="page-title">错题整理与复练</h1>
          <p className="page-subtitle">
            四桶互斥排期 · 停留超阈值自动标「犹豫」 · 冻结卷面与不可篡改判分纠正。
          </p>
        </div>
        <div className="header-actions">
          <div className="pill-tabs" role="tablist">
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'setup'}
              className={`pill-tab${tab === 'setup' ? ' is-active' : ''}`}
              onClick={() => setTab('setup')}
            >
              开始练习
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'drill'}
              disabled={!activePaper}
              className={`pill-tab${tab === 'drill' ? ' is-active' : ''}`}
              onClick={() => setTab('drill')}
            >
              正在做题
              {activePaper ? ` (${drillIndex + 1}/${activePaper.frozenQuestions.length})` : ''}
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={tab === 'bank'}
              className={`pill-tab${tab === 'bank' ? ' is-active' : ''}`}
              onClick={() => setTab('bank')}
              data-testid="practice-tab-bank"
            >
              题库与录入 ({total})
            </button>
          </div>
          <button
            className="paper-button compact"
            type="button"
            disabled={loading}
            onClick={() => void loadData()}
          >
            <RefreshIcon size={13} />
            刷新题量
          </button>
          {onDetachWindow && surfaceMode !== 'detached' ? (
            <button className="icon-button" type="button" onClick={onDetachWindow} title="独立窗口">
              <PopoutIcon size={13} />
            </button>
          ) : null}
        </div>
      </header>

      {tab === 'setup' ? (
        <>
          <div className="paper-card has-top-rule practice-overview">
            <div className="overview-top">
              <div>
                <div className="stat-label">总题库</div>
                <strong className="stat-value mono">{total}</strong>
              </div>
              <div className="overview-bar-wrap">
                <div className="bucket-bar" aria-label="题库四区分布">
                  <span className="bar-seg is-due" style={{ width: pct(summary?.due ?? 0) }} />
                  <span
                    className="bar-seg is-upcoming"
                    style={{ width: pct(summary?.upcoming ?? 0) }}
                  />
                  <span
                    className="bar-seg is-unpracticed"
                    style={{ width: pct(summary?.unpracticed ?? 0) }}
                  />
                  <span
                    className="bar-seg is-mastered"
                    style={{ width: pct(summary?.mastered ?? 0) }}
                  />
                </div>
                <div className="bucket-legend">
                  <span>
                    <i className="dot is-due" /> 已到期 {summary?.due ?? 0}
                  </span>
                  <span>
                    <i className="dot is-upcoming" /> 未到期 {summary?.upcoming ?? 0}
                  </span>
                  <span>
                    <i className="dot is-unpracticed" /> 未练习 {summary?.unpracticed ?? 0}
                  </span>
                  <span>
                    <i className="dot is-mastered" /> 已过关 {summary?.mastered ?? 0}
                  </span>
                  <span className="legend-hint">四区互斥相加即总题库</span>
                </div>
              </div>
            </div>

            <div className="section-subhead">
              <strong>练习范围</strong>
              <span>点击选择要刷的复习桶</span>
            </div>
            <div className="bucket-cards">
              {(
                [
                  ['due', '已到期', summary?.due ?? 0, '排期今天或更早'],
                  ['upcoming', '未到期', summary?.upcoming ?? 0, '排期在未来'],
                  ['unpracticed', '未练习', summary?.unpracticed ?? 0, '录入后还没做过'],
                  ['mastered', '已过关', summary?.mastered ?? 0, '已移出近期池'],
                  ['all', '全部', total, '四区合计']
                ] as const
              ).map(([key, title, count, hint]) => (
                <button
                  key={key}
                  type="button"
                  className={`bucket-card${selectedBucket === key ? ' is-selected' : ''}`}
                  onClick={() => setSelectedBucket(key)}
                >
                  <span className="bucket-title">{title}</span>
                  <strong className="bucket-count mono">{count}</strong>
                  <span className="bucket-hint">{hint}</span>
                </button>
              ))}
            </div>

            <div className="practice-filter-row">
              <label className="inline-label">
                科目
                <select
                  className="paper-select"
                  value={selectedSubject}
                  onChange={(e) => setSelectedSubject(e.target.value)}
                >
                  <option value="">全部科目</option>
                  {(summary?.subjects ?? []).map((subj) => (
                    <option key={subj} value={subj}>
                      {subj}
                    </option>
                  ))}
                </select>
              </label>

              <div className="type-pills" role="group" aria-label="题型筛选">
                {QUESTION_TYPES.map((item) => {
                  const active = selectedTypes.includes(item.id);
                  return (
                    <button
                      key={item.id}
                      type="button"
                      aria-pressed={active}
                      className={`pill-tab${active ? ' is-active' : ''}`}
                      onClick={() => toggleType(item.id)}
                    >
                      {item.label}
                    </button>
                  );
                })}
              </div>

              <label className="checkbox-label">
                <input
                  type="checkbox"
                  checked={avoidCorrect}
                  onChange={(e) => setAvoidCorrect(e.target.checked)}
                />
                避开最近已答对题
              </label>
            </div>

            <div className="practice-bottom-grid">
              <div>
                <div className="section-subhead">
                  <strong>练习强度</strong>
                  <span>按题数与调度权重组卷</span>
                </div>
                <div className="intensity-grid">
                  {INTENSITY_PRESETS.map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      className={`intensity-card${intensity === preset.id ? ' is-selected' : ''}`}
                      onClick={() => {
                        setIntensity(preset.id);
                        setQuestionCount(preset.count);
                      }}
                    >
                      <strong>{preset.title}</strong>
                      <span>{preset.sub}</span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="practice-params">
                <div className="section-subhead">
                  <strong>题量与犹豫判定</strong>
                  <span>停留超时自动标记犹豫</span>
                </div>
                <div className="field-inline">
                  <label className="inline-label">
                    本次题数
                    <input
                      className="paper-input narrow mono"
                      type="number"
                      min={1}
                      max={100}
                      value={questionCount}
                      onChange={(e) => setQuestionCount(Math.max(1, Number(e.target.value) || 10))}
                    />
                  </label>
                  <label className="inline-label">
                    犹豫阈值(秒)
                    <input
                      className="paper-input narrow mono"
                      type="number"
                      min={10}
                      max={600}
                      value={hesitateSec}
                      onChange={(e) => setHesitateSec(Math.max(10, Number(e.target.value) || 45))}
                    />
                  </label>
                </div>
                <label className="inline-label">
                  冲刺考试日期（可选）
                  <input
                    className="paper-input"
                    type="date"
                    value={examDate}
                    onChange={(e) => setExamDate(e.target.value)}
                  />
                </label>
              </div>
            </div>

            <div className="practice-cta-bar">
              <div className="cta-summary">
                <strong>
                  {selectedBucket === 'all' ? '全部范围' : BUCKET_LABEL[selectedBucket]} ·{' '}
                  {selectedSubject || '全部科目'} · 可练 {matchingCount} 题 · 本次生成{' '}
                  {plannedCount} 题
                </strong>
                <span>
                  {matchingCount > 0
                    ? '组卷后会冻结题面快照，不影响历史成绩与纠正审计。'
                    : '当前筛选下没有可练题目，请调整复习桶、科目或先在「题库与录入」添加错题。'}
                </span>
              </div>
              <button
                className="paper-button primary"
                type="button"
                disabled={matchingCount === 0}
                onClick={() => void handleStartPaper()}
                data-testid="practice-start-btn"
              >
                <PlayIcon size={13} />
                开始本次练习
              </button>
            </div>
          </div>
        </>
      ) : null}

      {tab === 'drill' && activePaper && currentQuestion ? (
        <div className="paper-card has-top-rule drill-card">
          <div className="drill-head">
            <div className="task-title-line">
              <span className="kind-badge">
                第 {drillIndex + 1} / {activePaper.frozenQuestions.length} 题
              </span>
              <span className="kind-badge">{TYPE_LABEL[currentQuestion.type]}</span>
              <span className="kind-badge">{currentQuestion.subject}</span>
              <span className="status-badge is-ready_for_agent">
                {BUCKET_LABEL[currentQuestion.bucket]}
              </span>
              {currentQuestion.sourceAnchor?.label ? (
                <span className="cookie-pill is-synced">{currentQuestion.sourceAnchor.label}</span>
              ) : null}
            </div>
            <div className="drill-timer-row">
              <span
                className={`dwell-chip mono${dwellSeconds >= activePaper.hesitateThresholdSeconds ? ' is-hesitant' : ''}`}
              >
                停留 {dwellSeconds}s
                {dwellSeconds >= activePaper.hesitateThresholdSeconds ? ' · 自动标犹豫' : ''}
              </span>
              <button
                className="ghost-button compact"
                type="button"
                onClick={() => void handleExportMarkdown()}
              >
                导出做题版 MD
              </button>
            </div>
          </div>

          <div className="drill-stem">{currentQuestion.stem}</div>

          {currentQuestion.imageUrl ? (
            <div className="drill-image">
              <img src={currentQuestion.imageUrl} alt="错题配图" />
            </div>
          ) : null}

          {currentQuestion.options.length > 0 ? (
            <ul className="drill-options" data-question-type={currentQuestion.type}>
              {currentQuestion.options.map((opt, idx) => {
                const isSelected = selectedOptions.includes(opt);
                const isMulti = currentQuestion.type === 'multi';
                return (
                  <li key={`${idx}-${opt.slice(0, 8)}`}>
                    <button
                      type="button"
                      className={`option-btn${isSelected ? ' is-selected' : ''}`}
                      aria-pressed={isSelected}
                      data-multi={isMulti ? 'true' : 'false'}
                      onClick={() => handleSelectOption(opt)}
                      disabled={revealed}
                    >
                      <span
                        className={`option-marker${isMulti ? ' is-checkbox' : ' is-radio'}${isSelected ? ' is-checked' : ''}`}
                        aria-hidden="true"
                      >
                        {isSelected ? (isMulti ? '✓' : '●') : ''}
                      </span>
                      <span className="option-text">{opt}</span>
                    </button>
                  </li>
                );
              })}
            </ul>
          ) : null}

          <textarea
            className="paper-textarea"
            rows={2}
            placeholder="写下你的作答或思路（复盘更有用）"
            value={userAnswer}
            disabled={revealed}
            onChange={(e) => setUserAnswer(e.target.value)}
          />

          {!revealed ? (
            <div className="card-actions">
              <button
                className="paper-button primary"
                type="button"
                onClick={() => setRevealed(true)}
              >
                显示答案与自评
              </button>
            </div>
          ) : (
            <div className="drill-answer-box">
              <div className="answer-row">
                <strong>参考答案：</strong>
                <span>{currentQuestion.answer}</span>
              </div>
              {currentQuestion.analysis ? (
                <p className="answer-analysis">{currentQuestion.analysis}</p>
              ) : null}

              {!lastAttempt ? (
                <div className="judge-area">
                  <input
                    className="paper-input"
                    type="text"
                    placeholder="记一句本次复盘/错因（可选）"
                    value={userNote}
                    onChange={(e) => setUserNote(e.target.value)}
                  />
                  <div className="card-actions">
                    <button
                      className="paper-button primary"
                      type="button"
                      onClick={() => void handleSubmitJudgment(true)}
                    >
                      我答对了
                    </button>
                    <button
                      className="paper-button is-recording"
                      type="button"
                      onClick={() => void handleSubmitJudgment(false)}
                    >
                      我答错了
                    </button>
                  </div>
                </div>
              ) : (
                <div className="post-judge-bar">
                  <span>
                    本次判分：
                    <strong>{lastAttempt.effectiveCorrect ? '正确' : '错误'}</strong>
                    {lastAttempt.hesitant ? '（含犹豫标记）' : ''}
                  </span>
                  <div className="card-actions">
                    <button
                      className="ghost-button compact"
                      type="button"
                      onClick={() => setShowCorrection((v) => !v)}
                    >
                      纠正判分（追加审计）
                    </button>
                    <button
                      className="paper-button primary"
                      type="button"
                      onClick={() => void handleNextQuestion()}
                    >
                      {drillIndex + 1 < activePaper.frozenQuestions.length ? '下一题' : '完成本卷'}
                    </button>
                  </div>
                </div>
              )}

              {showCorrection && lastAttempt ? (
                <div className="correction-drawer">
                  <input
                    className="paper-input"
                    type="text"
                    placeholder="纠正原因（原判分不会被覆盖，仅追加审计记录）"
                    value={correctReason}
                    onChange={(e) => setCorrectReason(e.target.value)}
                  />
                  <button
                    className="paper-button compact"
                    type="button"
                    onClick={() => void handleApplyCorrection(!lastAttempt.effectiveCorrect)}
                  >
                    改判为「{lastAttempt.effectiveCorrect ? '错误' : '正确'}」
                  </button>
                </div>
              ) : null}
            </div>
          )}
        </div>
      ) : null}

      {tab === 'bank' ? (
        <div className="bank-layout">
          <form
            className="paper-card has-top-rule ingest-card"
            onSubmit={(e) => void handleCreateQuestion(e)}
          >
            <div className="ingest-head">
              <CheckListIcon size={15} />
              <h2>快速录入错题</h2>
            </div>
            <div className="field-grid-2">
              <input
                className="paper-input"
                type="text"
                placeholder="分类标签（可选）"
                value={newSubject}
                onChange={(e) => setNewSubject(e.target.value)}
                data-testid="q-subject"
              />
              <input
                className="paper-input"
                type="text"
                placeholder="章节/专题（可选）"
                value={newChapter}
                onChange={(e) => setNewChapter(e.target.value)}
              />
            </div>
            <label className="inline-label">
              题型
              <select
                className="paper-select"
                value={newType}
                onChange={(e) => setNewType(e.target.value as QuestionType)}
              >
                {QUESTION_TYPES.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.label}
                  </option>
                ))}
              </select>
            </label>
            <textarea
              className="paper-textarea"
              rows={3}
              placeholder="题干内容"
              value={newStem}
              onChange={(e) => setNewStem(e.target.value)}
              data-testid="q-stem"
            />
            {newType === 'single' || newType === 'multi' ? (
              <textarea
                className="paper-textarea"
                rows={3}
                placeholder="选项（每行一个，如 A. ...）"
                value={newOptionsRaw}
                onChange={(e) => setNewOptionsRaw(e.target.value)}
              />
            ) : null}
            <input
              className="paper-input"
              type="text"
              placeholder="参考答案"
              value={newAnswer}
              onChange={(e) => setNewAnswer(e.target.value)}
              data-testid="q-answer"
            />
            <textarea
              className="paper-textarea"
              rows={2}
              placeholder="错因或解析（可选）"
              value={newAnalysis}
              onChange={(e) => setNewAnalysis(e.target.value)}
            />
            <div className="card-actions">
              <button className="paper-button primary" type="submit" data-testid="q-submit">
                录入错题
              </button>
            </div>
          </form>

          <div className="paper-card queue-card">
            <div className="queue-head">
              <h2>题库列表 ({questions.length})</h2>
            </div>
            {questions.length === 0 ? (
              <div className="queue-empty">题库还是空的，左侧录入一道或从 PDF 摘录一键转入。</div>
            ) : (
              <ul className="task-list">
                {questions.map((q) => (
                  <li key={q.id} className="task-row">
                    <div className="task-main">
                      <div className="task-title-line">
                        <span className="kind-badge">{q.subject}</span>
                        <span className="status-badge is-ready_for_agent">
                          {BUCKET_LABEL[q.bucket]}
                        </span>
                        <strong className="task-title">{q.stem.slice(0, 90)}</strong>
                      </div>
                      <div className="task-meta mono">
                        <span>box {q.box}</span>
                        <span>· 作答 {q.attemptCount} 次</span>
                        <span>· 错 {q.wrongCount} 次</span>
                        {q.nextReviewAt ? <span>· 下次 {q.nextReviewAt.slice(0, 10)}</span> : null}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="icon-button danger"
                      onClick={() =>
                        void window.studydesk?.practice.deleteQuestion(q.id).then(() => loadData())
                      }
                      aria-label="删除错题"
                    >
                      <TrashIcon size={13} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      ) : null}
    </section>
  );
}
