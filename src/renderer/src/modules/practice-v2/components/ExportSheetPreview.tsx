import type { ReactElement } from 'react';
import {
  ROOT_CAUSE_LABELS_V2,
  type ExportSheetPreviewModelV2,
  type ExportSheetPreviewQuestionV2,
  type ExportSheetTemplateV2,
  type ExportWhitespaceV2
} from '../../../../../shared/practiceV2';

const TEMPLATE_LABELS: Readonly<Record<ExportSheetTemplateV2, string>> = {
  blank: '空白复练',
  split: '题干与答案分页',
  review: '完整复盘'
};

const TEMPLATE_NOTES: Readonly<Record<ExportSheetTemplateV2, string>> = {
  blank: '先独立作答，本页不包含答案、解析、错因与暗示性来源脚注。',
  split: '题干在前，参考答案集中在独立分页。',
  review: '完整收录题干、答案、解析、错因与复盘历史。'
};

const WHITESPACE_LABELS: Readonly<Record<ExportWhitespaceV2, string>> = {
  compact: '紧凑',
  medium: '适中',
  generous: '充裕'
};

const QUESTION_TYPE_LABELS: Readonly<Record<string, string>> = {
  single: '单选',
  multi: '多选',
  blank: '填空',
  essay: '解答'
};

export interface ExportSheetPreviewPaperProps {
  model: ExportSheetPreviewModelV2;
}

export function exportPreviewWritingLineCount(
  question: ExportSheetPreviewQuestionV2,
  whitespace: ExportWhitespaceV2
): number {
  if (whitespace === 'compact') return 1;
  if (question.type === 'essay') return whitespace === 'generous' ? 4 : 2;
  return whitespace === 'generous' ? 2 : 1;
}

function formatPreviewDateTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours()
  )}:${pad(date.getMinutes())}`;
}

function optionLabel(index: number): string {
  return String.fromCharCode(65 + (index % 26));
}

function previewOptionText(option: string, index: number): string {
  return /^[A-Za-z][.、):：]\s*/.test(option) ? option : `${optionLabel(index)}. ${option}`;
}

function QuestionWritingSpace({
  question,
  whitespace
}: {
  question: ExportSheetPreviewQuestionV2;
  whitespace: ExportWhitespaceV2;
}): ReactElement {
  const lineCount = exportPreviewWritingLineCount(question, whitespace);
  return (
    <div
      className={`practice-v2__export-paper-space is-${whitespace}`}
      data-testid="practice-v2-export-paper-space"
      data-whitespace={whitespace}
      data-writing-lines={lineCount}
      aria-label={`答题留白（${WHITESPACE_LABELS[whitespace]}）`}
    >
      {Array.from({ length: lineCount }, (_, index) => (
        <span key={index} className="practice-v2__export-paper-rule" />
      ))}
    </div>
  );
}

function QuestionStemBlock({ question }: { question: ExportSheetPreviewQuestionV2 }): ReactElement {
  return (
    <div className="practice-v2__export-paper-qhead">
      <span className="practice-v2__export-paper-number" aria-hidden="true">
        {question.number}
      </span>
      <div className="practice-v2__export-paper-qbody">
        <div className="practice-v2__export-paper-stem">
          {question.stem.trim() ? question.stem : '（题干为空）'}
        </div>
        <div className="practice-v2__export-paper-tags">
          <span>{QUESTION_TYPE_LABELS[question.type] ?? question.type}</span>
          {question.promptImageCount > 0 ? (
            <span>含题图 {question.promptImageCount} 张</span>
          ) : null}
          {question.answerImageCount > 0 ? (
            <span>含答案图 {question.answerImageCount} 张</span>
          ) : null}
        </div>
      </div>
    </div>
  );
}

function QuestionFootnote({
  question,
  template,
  includeSourceFootnotes
}: {
  question: ExportSheetPreviewQuestionV2;
  template: ExportSheetTemplateV2;
  includeSourceFootnotes: boolean;
}): ReactElement | null {
  if (template === 'blank' || !includeSourceFootnotes) return null;
  const footnote = question.sourceFootnote?.trim();
  if (!footnote) return null;
  return (
    <div
      className="practice-v2__export-paper-source"
      data-testid="practice-v2-export-paper-footnote"
    >
      来源：{footnote}
    </div>
  );
}

function QuestionReviewDetails({
  question
}: {
  question: ExportSheetPreviewQuestionV2;
}): ReactElement {
  const answer = question.answer?.trim() ?? '';
  const analysis = question.analysis?.trim() ?? '';
  return (
    <div className="practice-v2__export-paper-answer" data-testid="practice-v2-export-paper-answer">
      <div className="practice-v2__export-paper-answer-line">
        <strong>答案：</strong>
        {answer || '（未填写）'}
      </div>
      <div className="practice-v2__export-paper-answer-line">
        <strong>解析：</strong>
        {analysis || '（未填写解析）'}
      </div>
      {question.rootCauses.length > 0 ? (
        <div
          className="practice-v2__export-paper-answer-line"
          data-testid="practice-v2-export-paper-root-causes"
        >
          <strong>错因：</strong>
          {question.rootCauses.map((cause) => ROOT_CAUSE_LABELS_V2[cause]).join('、')}
        </div>
      ) : null}
      {question.attemptLines.length > 0 ? (
        <div
          className="practice-v2__export-paper-history"
          data-testid="practice-v2-export-paper-history"
        >
          <strong>作答历史</strong>
          <ul>
            {question.attemptLines.map((line, index) => (
              <li key={index}>{line}</li>
            ))}
          </ul>
        </div>
      ) : null}
      {question.reflectionLines.length > 0 ? (
        <div
          className="practice-v2__export-paper-history"
          data-testid="practice-v2-export-paper-reflection"
        >
          {question.reflectionLines.map((line, index) => (
            <p key={index}>{line}</p>
          ))}
        </div>
      ) : null}
    </div>
  );
}

function SplitAnswersSection({ model }: { model: ExportSheetPreviewModelV2 }): ReactElement {
  return (
    <section
      className="practice-v2__export-paper-answers"
      data-testid="practice-v2-export-paper-answers"
      aria-label="答案分页"
    >
      <div className="practice-v2__export-paper-page-break" aria-hidden="true" />
      <div className="practice-v2__export-paper-section-label">答案分页</div>
      {model.questions.map((question) => (
        <section key={question.number} className="practice-v2__export-paper-answer">
          <h2>
            {question.number}. {question.stem.trim() ? question.stem : '（题干为空）'}
          </h2>
          <div className="practice-v2__export-paper-answer-line">
            <strong>答案：</strong>
            {question.answer?.trim() || '（未填写）'}
          </div>
          <div className="practice-v2__export-paper-answer-line">
            <strong>解析：</strong>
            {question.analysis?.trim() || '（未填写解析）'}
          </div>
          {question.answerImageCount > 0 ? (
            <div className="practice-v2__export-paper-answer-line">
              含答案图 {question.answerImageCount} 张
            </div>
          ) : null}
        </section>
      ))}
    </section>
  );
}

export function ExportSheetPreviewPaper({ model }: ExportSheetPreviewPaperProps): ReactElement {
  const isBlank = model.template === 'blank';
  const isSplit = model.template === 'split';
  const isReview = model.template === 'review';
  const questionCount = model.questions.length;
  return (
    <article
      className={`practice-v2__export-paper is-${model.template}`}
      data-testid="practice-v2-export-paper"
      data-template={model.template}
      data-whitespace={model.whitespace}
      aria-label={`${model.title} 版式预览`}
    >
      <header className="practice-v2__export-paper-head">
        <h1 className="practice-v2__export-paper-title">{model.title}</h1>
        <p className="practice-v2__export-paper-meta">
          共 {questionCount} 题 · {formatPreviewDateTime(model.createdAt)} ·{' '}
          {TEMPLATE_LABELS[model.template]}
        </p>
        <p className="practice-v2__export-paper-note">{TEMPLATE_NOTES[model.template]}</p>
      </header>

      <section className="practice-v2__export-paper-questions" aria-label="题目">
        {isSplit ? <div className="practice-v2__export-paper-section-label">题目</div> : null}
        {model.questions.map((question) => (
          <section
            key={question.number}
            className="practice-v2__export-paper-question"
            data-testid="practice-v2-export-paper-question"
            data-question-number={question.number}
            data-question-type={question.type}
          >
            <QuestionStemBlock question={question} />
            <QuestionFootnote
              question={question}
              template={model.template}
              includeSourceFootnotes={model.includeSourceFootnotes}
            />
            {question.options.length > 0 ? (
              <ul className="practice-v2__export-paper-options">
                {question.options.map((option, index) => (
                  <li key={index}>{previewOptionText(option, index)}</li>
                ))}
              </ul>
            ) : null}
            {isBlank || isSplit ? (
              <QuestionWritingSpace question={question} whitespace={model.whitespace} />
            ) : null}
            {isReview ? <QuestionReviewDetails question={question} /> : null}
          </section>
        ))}
      </section>

      {isSplit ? <SplitAnswersSection model={model} /> : null}

      {isBlank ? (
        <footer className="practice-v2__export-paper-foot">A4 空白复练纸 · 仅题干与答题留白</footer>
      ) : null}
    </article>
  );
}
