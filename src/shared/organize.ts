import type { TranscriptSegment } from '../entities/transcript/segment';

/**
 * 「整理」层（机器）——三声分离：
 *   1. 视频说的 / 老师原话：TranscriptSegment[]，原文照实保留，不改写（证据层）
 *   2. 我的一句话：card.note（用户主体）
 *   3. 整理归纳：本层输出，机器生成、明确标注，未证实内容保留 [待证]
 * v0.1 只留接口与占位，不调用任何需要密钥的服务。
 */
export interface OrganizeInput {
  transcript: TranscriptSegment[];
  note: string;
  course: string;
}

export interface OrganizeCorrection {
  from: string;
  to: string;
  count: number;
  /** Terms guessed from context are never presented as verified facts. */
  verified: false;
}

export type OrganizeResult =
  | { status: 'placeholder'; source: 'machine'; disclaimer: string }
  | {
      status: 'ready';
      source: 'machine';
      text: string;
      corrections: OrganizeCorrection[];
      disclaimer: string;
    };

export const ORGANIZE_DISCLAIMER =
  '整理（机器）· 本地术语词表 + 补标点，不调用任何云端或需要密钥的服务；「老师原话」原文不改写，推测性术语均标 [待证]。';
