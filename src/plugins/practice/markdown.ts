import type {
  PracticeIntensity,
  PracticePaper,
  QuestionRecord,
  QuestionSourceAnchor,
  QuestionType
} from '../../shared/practice';

const TYPE_LABELS: Record<QuestionType, string> = {
  single: '单选题',
  multi: '多选题',
  blank: '填空题',
  essay: '简答题'
};

const INTENSITY_LABELS: Record<PracticeIntensity, string> = {
  smart: '智能组卷',
  light: '轻量练习',
  standard: '标准组卷',
  sprint: '冲刺模考'
};

const ANCHOR_LABELS: Record<QuestionSourceAnchor['kind'], string> = {
  video_card: '视频卡',
  pdf_excerpt: 'PDF 摘录',
  vault_note: 'Vault 笔记',
  manual: '手动录入'
};

export function intensityLabel(intensity: PracticeIntensity): string {
  return INTENSITY_LABELS[intensity] ?? '练习';
}

export function safePaperFileName(paperId: string): string {
  const cleaned = paperId
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 120);
  return `${cleaned || 'paper'}.md`;
}

function formatSeconds(seconds: number): string {
  const total = Math.max(0, Math.floor(seconds));
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(rest).padStart(2, '0')}`;
}

function formatDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function describeAnchor(anchor: QuestionSourceAnchor | null): string | null {
  if (!anchor) return null;
  const parts: string[] = [ANCHOR_LABELS[anchor.kind] ?? anchor.kind];
  if (anchor.label) parts.push(anchor.label);
  if (anchor.refId) parts.push(`#${anchor.refId}`);
  if (typeof anchor.seconds === 'number') parts.push(`t=${formatSeconds(anchor.seconds)}`);
  if (typeof anchor.page === 'number') parts.push(`p.${anchor.page}`);
  if (anchor.url) parts.push(anchor.url);
  return parts.join(' · ');
}

function formatOptions(options: string[]): string[] {
  return options.map((raw, index) => {
    const letter = String.fromCharCode(65 + index);
    const text = raw.trim();
    if (/^[A-Za-z][.、．)）]\s*/.test(text)) return `- ${text}`;
    return `- ${letter}. ${text}`;
  });
}

function describeChoices(question: QuestionRecord): string | null {
  const compact = question.answer.replace(/[\s,，、;；]/g, '').toUpperCase();
  if (!/^[A-Z]+$/.test(compact)) return null;
  const mapped: string[] = [];
  for (const letter of compact) {
    const index = letter.charCodeAt(0) - 65;
    const option = question.options[index];
    if (option === undefined) return null;
    mapped.push(`${letter}. ${option.trim()}`);
  }
  return `${compact}（${mapped.join('；')}）`;
}

function describeAnswer(question: QuestionRecord): string {
  const answer = question.answer.trim();
  if (!answer) return '（未填写答案）';
  if (question.type === 'single' || question.type === 'multi') {
    const described = describeChoices(question);
    if (described) return described;
  }
  return answer;
}

function contextParts(question: QuestionRecord): string[] {
  return [question.subject, question.module, question.chapter, question.topic]
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
}

/**
 * Renders a paper as a clean drill sheet: question stems + writing space first,
 * then a single folded `<details>` block with answers and analyses at the end.
 * Always renders frozen snapshots so later question edits never leak in.
 */
export function renderPaperMarkdown(paper: PracticePaper): string {
  const questions = paper.frozenQuestions;
  const lines: string[] = [];
  lines.push(`# ${paper.title.trim() || '错题复练'}`);
  lines.push('');
  lines.push(
    `> ${intensityLabel(paper.intensity)} · 共 ${questions.length} 题 · 生成于 ${formatDateTime(paper.createdAt)} · 犹豫阈值 ${Math.round(paper.hesitateThresholdSeconds)} 秒`
  );
  lines.push('>');
  lines.push('> 先独立作答，全部写完后展开文末「答案与解析」自评。');
  lines.push('');
  lines.push('## 作答区');
  lines.push('');

  if (questions.length === 0) {
    lines.push('_本卷没有冻结题面。_');
    lines.push('');
  }

  questions.forEach((question, index) => {
    lines.push(`### ${index + 1}. ${question.stem.trim() || '（未填写题面）'}`);
    lines.push('');
    const metaParts = [TYPE_LABELS[question.type] ?? question.type, ...contextParts(question)];
    lines.push(`_${metaParts.join(' · ')}_`);
    const anchor = describeAnchor(question.sourceAnchor);
    if (anchor) lines.push(`_来源：${anchor}_`);
    lines.push('');
    if (question.imageRelPath) {
      lines.push(`![题图](${question.imageRelPath})`);
      lines.push('');
    }
    if (question.options.length > 0) {
      lines.push(...formatOptions(question.options));
      lines.push('');
    }
    if (question.type === 'essay') {
      lines.push('**作答：**');
      lines.push('');
      lines.push('____________________________________________________________');
      lines.push('');
      lines.push('____________________________________________________________');
      lines.push('');
      lines.push('____________________________________________________________');
    } else if (question.type === 'blank') {
      lines.push('**作答：** ______________________________');
    } else {
      lines.push('**作答：** ______');
    }
    lines.push('');
    lines.push('---');
    lines.push('');
  });

  lines.push('## 答案与解析');
  lines.push('');
  lines.push('<details>');
  lines.push('<summary>做完再展开：答案与解析</summary>');
  lines.push('');
  questions.forEach((question, index) => {
    lines.push(`### ${index + 1}. ${question.stem.trim() || '（未填写题面）'}`);
    lines.push('');
    lines.push(`**答案：** ${describeAnswer(question)}`);
    lines.push('');
    lines.push(`**解析：** ${question.analysis.trim() || '（未填写解析）'}`);
    lines.push('');
    lines.push('**自评：** □ 对　□ 错');
    lines.push('');
  });
  lines.push('</details>');
  lines.push('');
  return lines.join('\n');
}
