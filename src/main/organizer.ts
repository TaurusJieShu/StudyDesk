import {
  ORGANIZE_DISCLAIMER,
  type OrganizeCorrection,
  type OrganizeInput,
  type OrganizeResult
} from '../shared/organize';
import { transcriptPlainText } from '../entities/transcript/segment';

export interface Organizer {
  readonly name: string;
  organize(input: OrganizeInput): Promise<OrganizeResult>;
}

interface GlossaryRule {
  pattern: RegExp;
  to: string;
  label: string;
}

// Require CS-specific vocabulary before applying the computer-science
// homophone glossary. Bare 「树」「节点」「图」 appear in math / politics /
// everyday speech and used to turn 「便利」 into 「遍历」 for non-CS courses.
const CS_CONTEXT =
  /数据结构|算法|遍历|二叉树|二叉数|子树|左子数|右子数|根节点|根结点|递归|地规|排序|复杂度|链表|哈希|栈|队列|中序|前序|后序|树结构|平衡树|红黑树|图论|拓扑排序|动态规划/;

// Deterministic, local homophone glossary for common CS/study terms. These are
// guesses from context, so every replacement is surfaced as [待证] in the UI.
const GLOSSARY: GlossaryRule[] = [
  { pattern: /二叉数/g, to: '二叉树', label: '二叉数→二叉树' },
  { pattern: /左指数/g, to: '左子树', label: '左指数→左子树' },
  { pattern: /右指数/g, to: '右子树', label: '右指数→右子树' },
  { pattern: /左子数/g, to: '左子树', label: '左子数→左子树' },
  { pattern: /右子数/g, to: '右子树', label: '右子数→右子树' },
  { pattern: /柚子数|柚子树/g, to: '右子树', label: '柚子数→右子树' },
  { pattern: /便利/g, to: '遍历', label: '便利→遍历' },
  { pattern: /变例|便例|遍利|便立|遍例/g, to: '遍历', label: '变例/便例/便立→遍历' },
  { pattern: /地规|地龟|地归|底规|比规/g, to: '递归', label: '地规/地龟/地归/比规→递归' },
  { pattern: /跟节点/g, to: '根节点', label: '跟节点→根节点' },
  { pattern: /跟结点/g, to: '根节点', label: '跟结点→根节点' },
  { pattern: /中续/g, to: '中序', label: '中续→中序' },
  { pattern: /复杂度[是:：\s]*On\b/g, to: '复杂度 O(n)', label: 'On→O(n)' }
];

function applyGlossary(
  text: string,
  enabled: boolean
): { text: string; corrections: OrganizeCorrection[] } {
  if (!enabled) return { text, corrections: [] };
  let output = text;
  const corrections: OrganizeCorrection[] = [];
  for (const rule of GLOSSARY) {
    let count = 0;
    output = output.replace(rule.pattern, () => {
      count += 1;
      return rule.to;
    });
    if (count > 0) {
      corrections.push({
        from: rule.label.split('→')[0] ?? rule.label,
        to: rule.to,
        count,
        verified: false
      });
    }
  }
  return { text: output, corrections };
}

function closingPunctuation(line: string): string {
  const trimmed = line.trim();
  if (!trimmed) return trimmed;
  const last = trimmed.slice(-1);
  const question = /^(为什么|为何|是不是|怎么|如何)|(呢|吗)$/.test(trimmed);
  if ('。！？!?…'.includes(last)) return trimmed;
  if ('，,、；;：:'.includes(last)) {
    return `${trimmed.slice(0, -1)}${question ? '？' : '。'}`;
  }
  return question ? `${trimmed}？` : `${trimmed}。`;
}

/**
 * Local, key-free organize pass. It never touches the evidence layer: the
 * transcript stays verbatim in `card.transcript`; this returns a separate,
 * clearly-labelled machine reading with punctuation and tentative term fixes.
 */
export class GlossaryOrganizer implements Organizer {
  readonly name = 'glossary-local';

  async organize(input: OrganizeInput): Promise<OrganizeResult> {
    if (input.transcript.length === 0) {
      return {
        status: 'ready',
        source: 'machine',
        text: '',
        corrections: [],
        disclaimer: ORGANIZE_DISCLAIMER
      };
    }
    const rawText = transcriptPlainText(input.transcript);
    const context = `${input.course} ${rawText}`;
    const useGlossary = CS_CONTEXT.test(context);
    const printed: string[] = [];
    const corrections = new Map<string, OrganizeCorrection>();
    for (const segment of input.transcript) {
      const fixed = applyGlossary(segment.text, useGlossary);
      printed.push(closingPunctuation(fixed.text));
      for (const correction of fixed.corrections) {
        const key = `${correction.from}→${correction.to}`;
        const existing = corrections.get(key);
        if (existing) existing.count += correction.count;
        else corrections.set(key, correction);
      }
    }
    return {
      status: 'ready',
      source: 'machine',
      text: printed.join('\n'),
      corrections: [...corrections.values()],
      disclaimer: ORGANIZE_DISCLAIMER
    };
  }
}

/** Kept for future organize providers that need user-supplied configuration. */
export class PlaceholderOrganizer implements Organizer {
  readonly name = 'placeholder';

  async organize(): Promise<OrganizeResult> {
    return { status: 'placeholder', source: 'machine', disclaimer: ORGANIZE_DISCLAIMER };
  }
}
