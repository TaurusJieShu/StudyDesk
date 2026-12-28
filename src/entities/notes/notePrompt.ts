export interface NotePromptContext {
  day: string;
  subject: string;
  course: string;
  lesson: string;
  cardCount: number;
  packDir: string;
  notePath: string;
  packId?: string | null;
}

/** User-copyable prompt distributed with a material export. */
export function buildNotePrompt(ctx: NotePromptContext): string {
  return `请把这节课整理成一篇可以直接学习的 Markdown 蒸馏笔记。结构随课走，例子、图、公式、表和回看位置按需使用。

- 学科：${ctx.subject}
- 课程：${ctx.course}
- 讲次：${ctx.lesson}
- 日期：${ctx.day}（${ctx.cardCount} 张素材卡）
${ctx.packId ? `- Pack ID：${ctx.packId}\n` : ''}- 素材目录：${ctx.packDir}（session.json、transcript.md、assets/）
- 建议写回路径（相对 Vault）：${ctx.notePath}

连接 StudyDesk MCP 后，用 resources/read 加载 studydesk://skills/video-notes/SKILL.md 及其 references。客户端可以直接读取 StudyDesk 随附的 resources/skills/video-notes/。离线阅读这个导出时，通读 session.json 和 transcript.md 并打开原始截图。

先核对素材范围。通过 MCP 读取 manifest，按 next_offset 分页读完转录，再按内容直接查看原图。纳入关键知识、条件与实际例子；核对不能解决的冲突、缺口与不确定性在有关内容旁讲清楚。用 record_evidence 和 report_issue 在后台留证，保留台账与证据编号供审阅。

写回前核对已有笔记，需引用的本地图先用 write_note_asset 保存。如果对应待蒸馏任务，用 list_distill_tasks 确认 taskId 和 packId，把 taskId 和 packId 连同 subject、course、lesson、body 传给 write_note，写回成功后再调用 mark_task_distilled 并传入同一 taskId 和 packId。同一任务重试使用同一正文；冲突时查看已有笔记。交付实际笔记路径及影响学习的未决范围。`;
}
