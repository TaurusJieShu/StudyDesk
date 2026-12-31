import { describe, expect, it } from 'vitest';
import {
  cuesToTranscriptSegments,
  formatCaptionQuoteMarkdown,
  formatClockSeconds
} from '../../src/entities/transcript/segment';
import {
  AGENT_DRAFT_DISCLAIMER,
  SCENE_CANDIDATE_DISCLAIMER,
  buildCourseOutline,
  buildSceneCandidateOutline,
  parseAgentDraftSections,
  parseAuthorChapters,
  parseSceneCandidateChapters,
  parseTimestampSeconds,
  parseTimestampedDescription,
  renderOutlineMarkdownSkeleton
} from '../../src/entities/vpm/outline';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM MCP guide module has no TypeScript declarations.
import * as mcpGuide from '../../scripts/mcp-guide.mjs';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM MCP server is exercised through its tool factory.
import * as notesServer from '../../scripts/notes-mcp-server.mjs';
// eslint-disable-next-line @typescript-eslint/ban-ts-comment
// @ts-ignore -- plain ESM VPM tool module has no TypeScript declarations.
import * as vpmPackTools from '../../scripts/vpm-pack-tools.mjs';

const {
  STUDYDESK_GUIDE_URI,
  STUDYDESK_MCP_PROFILE,
  STUDYDESK_CORE_TOOL_NAMES,
  STUDYDESK_NOT_OFFERED_TOOLS,
  STUDYDESK_TOOL_NAMES,
  TOOL_ANNOTATIONS,
  buildCapabilitiesSnapshot,
  renderStudyDeskGuideMarkdown
} = mcpGuide;
const { createNoteTools } = notesServer;
const { KB_TOOL_NAMES, VPM_PACK_TOOL_NAMES, VPM_UNAVAILABLE_TOOLS } = vpmPackTools;

describe('v0.7.5 exact caption cues', () => {
  it('keeps the legacy { time, text } shape for minimal cues', () => {
    const segments = cuesToTranscriptSegments([
      { from: 40, text: '先遍历左子树。' },
      { from: 44, text: '再访问根节点。' }
    ]);
    expect(segments).toEqual([
      { time: 40, text: '先遍历左子树。' },
      { time: 44, text: '再访问根节点。' }
    ]);
    expect(segments[0]?.precision).toBe('estimated');
    expect(segments[0]?.to).toBeUndefined();
  });

  it('preserves a real sub-second end and marks exact precision', () => {
    const segments = cuesToTranscriptSegments([
      { from: 84.25, to: 91.75, text: '中序遍历先访问左子树', source: 'human' }
    ]);
    expect(segments[0]).toEqual({
      time: 84,
      text: '中序遍历先访问左子树',
      to: 91.75,
      precision: 'exact',
      source: 'human'
    });
  });

  it('floors time but preserves exact end for fractional cue starts', () => {
    const segments = cuesToTranscriptSegments([{ from: 59.9, to: 61.125, text: '跨分钟' }]);
    expect(segments[0]).toMatchObject({ time: 59, to: 61.125, precision: 'exact' });
  });

  it('falls back to estimated precision when to is missing, invalid, or non-finite', () => {
    const segments = cuesToTranscriptSegments([
      { from: 10, to: 10, text: '零时长', source: 'auto-asr' },
      { from: 12, to: Number.NaN, text: '非有限', source: 'auto-asr' },
      { from: 14, to: 13, text: '倒序', source: 'auto-asr' }
    ]);
    for (const segment of segments) {
      expect(segment.to).toBeUndefined();
      expect(segment.precision).toBe('estimated');
      expect(segment.source).toBe('auto-asr');
    }
  });

  it('respects an explicit estimated precision even when a real end is present', () => {
    const segments = cuesToTranscriptSegments([
      { from: 5, to: 7.5, text: '窗口估计', precision: 'estimated', source: 'local-whisper' }
    ]);
    expect(segments[0]).toMatchObject({
      to: 7.5,
      precision: 'estimated',
      source: 'local-whisper'
    });
  });

  it('preserves every declared source and maps unknown values to unknown', () => {
    const sources = ['human', 'auto-asr', 'translated', 'local-whisper', 'unknown'] as const;
    const segments = cuesToTranscriptSegments(
      sources.map((source, index) => ({ from: index, to: index + 1, text: source, source }))
    );
    expect(segments.map((segment) => segment.source)).toEqual([...sources]);
    const fallback = cuesToTranscriptSegments([
      { from: 0, to: 1, text: '未知来源', source: 'bogus' as 'human' }
    ]);
    expect(fallback[0]?.source).toBe('unknown');
  });

  it('normalizes text, skips empty cues, clamps negative starts, and preserves exact end', () => {
    const segments = cuesToTranscriptSegments([
      { from: -5, to: 2.5, text: '  第一句  ' },
      { from: 3, to: 4, text: '   ' },
      { from: 5, to: 6.25, text: '第二句\n换行' }
    ]);
    expect(segments).toHaveLength(2);
    expect(segments[0]).toEqual({ time: 0, text: '第一句', to: 2.5, precision: 'exact' });
    expect(segments[1]).toEqual({ time: 5, text: '第二句 换行', to: 6.25, precision: 'exact' });
  });
});

describe('formatCaptionQuoteMarkdown', () => {
  it('formats a single cue as a clean Obsidian blockquote with an en-dash range', () => {
    const markdown = formatCaptionQuoteMarkdown([
      { from: 84, to: 91, text: '原话内容', source: 'human' }
    ]);
    expect(markdown).toBe('> [01:24–01:31] 原话内容');
  });

  it('formats up to three cues as consecutive blockquote lines', () => {
    const markdown = formatCaptionQuoteMarkdown([
      { from: 84, to: 91, text: '第一句' },
      { from: 91, to: 95.5, text: '第二句' },
      { from: 96, to: 101, text: '第三句' }
    ]);
    expect(markdown).toBe(
      ['> [01:24–01:31] 第一句', '> [01:31–01:35] 第二句', '> [01:36–01:41] 第三句'].join('\n')
    );
  });

  it('caps selection at three cues and honors maxCues', () => {
    const cues = Array.from({ length: 5 }, (_, index) => ({
      from: index * 10,
      to: index * 10 + 5,
      text: `第${index + 1}句`
    }));
    const capped = formatCaptionQuoteMarkdown(cues);
    expect(capped.split('\n')).toHaveLength(3);
    expect(capped).not.toContain('第4句');
    const two = formatCaptionQuoteMarkdown(cues, { maxCues: 2 });
    expect(two.split('\n')).toHaveLength(2);
    expect(two).not.toContain('第3句');
  });

  it('omits the hidden provenance comment by default and adds it on request', () => {
    const cues = [
      { from: 84, to: 91, text: '原话内容', source: 'auto-asr' as const },
      { from: 91, to: 97.5, text: '下一句', source: 'auto-asr' as const }
    ];
    const plain = formatCaptionQuoteMarkdown(cues);
    expect(plain).not.toContain('<!--');
    const withComment = formatCaptionQuoteMarkdown(cues, { includeSourceComment: true });
    expect(withComment).toContain('> [01:24–01:31] 原话内容');
    expect(withComment).toContain('> [01:31–01:37] 下一句');
    expect(withComment).toContain('<!-- studydesk-quote:');
    expect(withComment).toContain('source=auto-asr');
    expect(withComment).toContain('precision=exact');
    expect(withComment).toContain('cues=2');
    expect(withComment).toContain('range=84.000-97.500s');
    expect(withComment.trimEnd().endsWith('-->')).toBe(true);
  });

  it('marks estimated ranges in the comment and sanitizes the source label', () => {
    const markdown = formatCaptionQuoteMarkdown([{ from: 10, text: '没有结束时间' }], {
      includeSource: true,
      sourceLabel: 'pack abc --> injected\nline'
    });
    expect(markdown).toContain('precision=estimated');
    expect(markdown).toContain('source=unknown');
    expect(markdown).toContain('label=pack abc - -> injected line');
    expect(markdown.trimEnd().endsWith('-->')).toBe(true);
    expect(markdown.match(/-->/g)).toHaveLength(1);
  });

  it('estimates a missing end from the next cue start', () => {
    const markdown = formatCaptionQuoteMarkdown([
      { from: 84, text: '第一句' },
      { from: 91, to: 95, text: '第二句' }
    ]);
    expect(markdown).toBe('> [01:24–01:31] 第一句\n> [01:31–01:35] 第二句');
  });

  it('estimates the final missing end with a bounded reading speed', () => {
    expect(formatCaptionQuoteMarkdown([{ from: 60, text: '短句' }])).toBe('> [01:00–01:01] 短句');
    const longText = '字'.repeat(200);
    expect(formatCaptionQuoteMarkdown([{ from: 0, text: longText }])).toBe(
      `> [00:00–00:08] ${longText}`
    );
  });

  it('returns an empty string for empty input and skips blank cues', () => {
    expect(formatCaptionQuoteMarkdown([])).toBe('');
    expect(
      formatCaptionQuoteMarkdown([
        { from: 0, text: '   ' },
        { from: 2, text: '\n' }
      ])
    ).toBe('');
    expect(
      formatCaptionQuoteMarkdown([
        { from: 0, to: 2, text: '  ' },
        { from: 5, to: 7, text: '有效' }
      ])
    ).toBe('> [00:05–00:07] 有效');
  });

  it('formats hour-long timestamps and handles fractional/NaN starts', () => {
    expect(formatClockSeconds(0)).toBe('00:00');
    expect(formatClockSeconds(84.9)).toBe('01:24');
    expect(formatClockSeconds(3661)).toBe('01:01:01');
    expect(formatClockSeconds(Number.NaN)).toBe('00:00');
    expect(formatCaptionQuoteMarkdown([{ from: 3725.9, to: 3729.2, text: '长时间' }])).toBe(
      '> [01:02:05–01:02:09] 长时间'
    );
  });
});

describe('parseAuthorChapters', () => {
  it('parses YouTube-style chapter objects and keeps real ends', () => {
    const chapters = parseAuthorChapters([
      { title: 'Intro', start_time: 0, end_time: 42 },
      { title: '二叉树定义', start_time: 42, end_time: 84 },
      { title: '中序遍历', start_time: 84, end_time: 130 }
    ]);
    expect(chapters).toEqual([
      { start: 0, end: 42, title: 'Intro', source: 'author_chapters' },
      { start: 42, end: 84, title: '二叉树定义', source: 'author_chapters' },
      { start: 84, end: 130, title: '中序遍历', source: 'author_chapters' }
    ]);
  });

  it('parses Bilibili-style content/from/to arrays inside nested view_points', () => {
    const chapters = parseAuthorChapters({
      data: {
        view_points: [
          { content: '开场', from: 0, to: 30 },
          { content: '遍历', from: 30, to: 75 }
        ]
      }
    });
    expect(chapters.map((chapter) => [chapter.start, chapter.end, chapter.title])).toEqual([
      [0, 30, '开场'],
      [30, 75, '遍历']
    ]);
    expect(chapters.every((chapter) => chapter.source === 'author_chapters')).toBe(true);
  });

  it('parses timestamped descriptions, including multiple chapters on one line', () => {
    const chapters = parseAuthorChapters(
      ['00:00 Intro', '[01:24] - 二叉树的定义', '02:10：中序遍历 03:05 例子'].join('\n')
    );
    expect(chapters.map((chapter) => [chapter.start, chapter.title])).toEqual([
      [0, 'Intro'],
      [84, '二叉树的定义'],
      [130, '中序遍历'],
      [185, '例子']
    ]);
  });

  it('parses tuple chapter entries', () => {
    const chapters = parseAuthorChapters([
      [0, '开场'],
      ['01:24', '定义'],
      [130, 180, '例子']
    ]);
    expect(chapters.map((chapter) => [chapter.start, chapter.end, chapter.title])).toEqual([
      [0, undefined, '开场'],
      [84, undefined, '定义'],
      [130, 180, '例子']
    ]);
  });

  it('rejects bogus UI labels while keeping legitimate titles', () => {
    const chapters = parseAuthorChapters([
      { title: '', start: 0 },
      { title: 'Transcript', start: 1 },
      { title: '评论', start: 2 },
      { title: '评论 123', start: 3 },
      { title: '推荐', start: 4 },
      { title: '推荐系统', start: 0 },
      { title: '   ', start: 6 }
    ]);
    expect(chapters).toEqual([{ start: 0, title: '推荐系统', source: 'author_chapters' }]);
  });

  it('drops bogus labels from descriptions before ensuring a clean first chapter', () => {
    const chapters = parseAuthorChapters(
      ['00:00 Transcript', '00:10 Intro', '01:24 评论', '02:00 推荐', '02:30 正文'].join('\n')
    );
    expect(chapters.map((chapter) => [chapter.start, chapter.title])).toEqual([
      [0, '开场'],
      [10, 'Intro'],
      [150, '正文']
    ]);
    expect(chapters[0]?.derived).toBe(true);
    expect(chapters.some((chapter) => chapter.title === 'Transcript')).toBe(false);
  });

  it('rejects non-monotonic or duplicate chapter timestamps', () => {
    expect(
      parseAuthorChapters([
        { title: 'A', start: 0 },
        { title: 'B', start: 20 },
        { title: 'C', start: 10 }
      ])
    ).toEqual([]);
    expect(
      parseAuthorChapters([
        { title: 'A', start: 0 },
        { title: 'B', start: 0 }
      ])
    ).toEqual([]);
  });

  it('ensures the first chapter starts cleanly at 00:00', () => {
    const prepended = parseAuthorChapters([
      { title: '正文', start: 12 },
      { title: '例子', start: 40 }
    ]);
    expect(prepended[0]).toMatchObject({
      start: 0,
      end: 12,
      title: '开场',
      derived: true,
      source: 'author_chapters'
    });
    expect(prepended.map((chapter) => chapter.start)).toEqual([0, 12, 40]);
    const snapped = parseAuthorChapters([{ title: 'Intro', start: 0.4 }]);
    expect(snapped).toEqual([{ start: 0, title: 'Intro', source: 'author_chapters' }]);
  });

  it('handles malformed timestamps and unsupported inputs without inventing chapters', () => {
    expect(parseTimestampSeconds('00:75')).toBeNull();
    expect(parseTimestampSeconds('1:00:75')).toBeNull();
    expect(parseTimestampSeconds('not-a-time')).toBeNull();
    expect(parseTimestampSeconds('01:02:03.5')).toBe(3723.5);
    expect(parseAuthorChapters([{ title: '坏时间', start: 'oops' }])).toEqual([]);
    expect(parseAuthorChapters(null)).toEqual([]);
    expect(parseAuthorChapters({ nope: true })).toEqual([]);
    const description = parseTimestampedDescription('00:00 Intro\n01:24 定义\n02:10 例子');
    expect(description.map((chapter) => chapter.title)).toEqual(['Intro', '定义', '例子']);
  });
});

describe('agent drafts, scene candidates and outline priority', () => {
  it('accepts only explicitly marked agent draft sections', () => {
    const sections = parseAgentDraftSections([
      { title: '未标记', start: 0 },
      { title: '草稿 A', start: 10, draft: true },
      { title: '草稿 B', start: 30, requiresUserConfirm: true }
    ]);
    expect(sections.map((section) => section.title)).toEqual(['草稿 A', '草稿 B']);
    expect(sections.every((section) => section.source === 'agent_semantic_draft')).toBe(true);
    expect(sections.every((section) => section.draft === true)).toBe(true);
    expect(sections.every((section) => section.requiresUserConfirm === true)).toBe(true);
  });

  it('supports nested agent draft children with inherited timing', () => {
    const outline = buildCourseOutline({
      agentDraft: [
        {
          title: '二叉树遍历',
          start: 60,
          draft: true,
          children: [{ title: '中序遍历', start: 84 }, { title: '后序遍历' }]
        }
      ]
    });
    expect(outline.source).toBe('agent_semantic_draft');
    const chapter = outline.chapters[0];
    expect(chapter?.start).toBe(60);
    expect(chapter?.children?.map((child) => [child.start, child.title])).toEqual([
      [84, '中序遍历'],
      [60, '后序遍历']
    ]);
  });

  it('prioritizes author chapters over agent drafts and scene candidates', () => {
    const outline = buildCourseOutline({
      authorChapters: [
        { title: '作者一', start: 0 },
        { title: '作者二', start: 60 }
      ],
      agentDraft: [{ title: 'Agent 草稿', start: 0, draft: true }],
      scenes: [{ t0: 0, t1: 40 }]
    });
    expect(outline.source).toBe('author_chapters');
    expect(outline.requiresUserConfirm).toBe(false);
    expect(outline.chapters.map((chapter) => chapter.title)).toEqual(['作者一', '作者二']);
  });

  it('uses agent draft over scenes, and scenes only as the last resort', () => {
    const withDraft = buildCourseOutline({
      authorChapters: [{ title: 'Transcript', start: 0 }],
      agentDraft: [{ title: '待确认提纲', start: 0, requiresUserConfirm: true }],
      scenes: [{ t0: 0, t1: 40 }]
    });
    expect(withDraft.source).toBe('agent_semantic_draft');
    expect(withDraft.requiresUserConfirm).toBe(true);
    expect(withDraft.disclaimer).toBe(AGENT_DRAFT_DISCLAIMER);

    const withScenes = buildCourseOutline({
      authorChapters: [],
      agentDraft: [{ title: '没有标记的草稿', start: 0 }],
      scenes: [{ t0: 0, t1: 40, title: '这绝不能被当成知识点', note: '语义章节' }]
    });
    expect(withScenes.source).toBe('scene_candidates');
    expect(withScenes.requiresUserConfirm).toBe(true);
    expect(withScenes.disclaimer).toBe(SCENE_CANDIDATE_DISCLAIMER);
    expect(withScenes.chapters).toEqual([
      {
        start: 0,
        end: 40,
        title: '画面候选 00:00–00:40',
        source: 'scene_candidates',
        draft: true,
        requiresUserConfirm: true
      }
    ]);
  });

  it('builds purely descriptive scene labels and never reuses semantic scene text', () => {
    const chapters = parseSceneCandidateChapters([
      { t0: 80, t1: 125, note: '中序遍历知识点', title: '中序遍历' },
      { t0: 0, t1: 40, note: '开场', title: 'Intro' },
      { t0: 40, t1: 40 },
      { t0: 125 }
    ]);
    expect(chapters.map((chapter) => chapter.title)).toEqual([
      '画面候选 00:00–00:40',
      '画面候选 01:20–02:05'
    ]);
    for (const chapter of chapters) {
      expect(chapter.title).not.toContain('遍历');
      expect(chapter.title).not.toContain('Intro');
      expect(chapter.source).toBe('scene_candidates');
      expect(chapter.draft).toBe(true);
      expect(chapter.requiresUserConfirm).toBe(true);
    }
  });

  it('sorts and deduplicates scene spans while skipping invalid spans', () => {
    expect(
      parseSceneCandidateChapters([
        { start: 40, end: 80 },
        { start: 0, end: 40 },
        { start: 0, end: 40 },
        { start: 80, end: 70 },
        { start: 90 }
      ])
    ).toEqual([
      {
        start: 0,
        end: 40,
        title: '画面候选 00:00–00:40',
        source: 'scene_candidates',
        draft: true,
        requiresUserConfirm: true
      },
      {
        start: 40,
        end: 80,
        title: '画面候选 00:40–01:20',
        source: 'scene_candidates',
        draft: true,
        requiresUserConfirm: true
      }
    ]);
  });

  it('returns an empty outline when no honest source exists', () => {
    const outline = buildCourseOutline({});
    expect(outline).toEqual({ source: null, chapters: [], requiresUserConfirm: true });
    expect(renderOutlineMarkdownSkeleton(outline)).toBe('');
    expect(buildSceneCandidateOutline([])).toBeNull();
  });
});

describe('renderOutlineMarkdownSkeleton', () => {
  it('renders author chapters as ## headings with [mm:ss] anchors and blank bullet slots', () => {
    const outline = buildCourseOutline({
      authorChapters: [
        { title: 'Intro', start: 0, end: 40 },
        { title: '中序遍历', start: 84, end: 130 }
      ]
    });
    const markdown = renderOutlineMarkdownSkeleton(outline);
    expect(markdown).toBe(['## [00:00] Intro', '- ', '', '## [01:24] 中序遍历', '- '].join('\n'));
    expect(markdown).not.toContain('studydesk-outline');
  });

  it('renders agent draft children as ### sections and includes a disclosure comment', () => {
    const outline = buildCourseOutline({
      agentDraft: [
        {
          title: '二叉树',
          start: 0,
          draft: true,
          children: [{ title: '中序遍历', start: 84 }]
        }
      ]
    });
    const markdown = renderOutlineMarkdownSkeleton(outline);
    expect(markdown).toContain('<!-- studydesk-outline: source=agent_semantic_draft;');
    expect(markdown).toContain('## [00:00] 二叉树\n- ');
    expect(markdown).toContain('### [01:24] 中序遍历\n- ');
    expect(renderOutlineMarkdownSkeleton(outline, { includeSourceComment: false })).not.toContain(
      '<!--'
    );
  });

  it('keeps scene candidate rendering explicitly non-semantic', () => {
    const outline = buildCourseOutline({ scenes: [{ t0: 0, t1: 40 }] });
    const markdown = renderOutlineMarkdownSkeleton(outline);
    expect(markdown).toContain('source=scene_candidates');
    expect(markdown).toContain('不代表语义章节或知识点');
    expect(markdown).toContain('## [00:00] 画面候选 00:00–00:40');
    expect(markdown).toContain('- ');
  });

  it('uses hour-aware anchors when chapters extend beyond one hour', () => {
    const outline = buildCourseOutline({
      authorChapters: [{ title: 'Long lecture', start: 3661 }]
    });
    expect(renderOutlineMarkdownSkeleton(outline)).toContain('## [01:01:01] Long lecture');
  });
});

describe('MCP capability profile, ToolAnnotations and studydesk://guide', () => {
  const noteTools = createNoteTools({
    apiUrl: 'http://127.0.0.1:1',
    token: 'test-token'
  }) as { tools: Array<{ name: string }> };
  const registeredNames = noteTools.tools.map((tool) => tool.name);

  it('exports the captured profile and guide URI constants', () => {
    expect(STUDYDESK_MCP_PROFILE).toBe('studydesk-captured-v1');
    expect(STUDYDESK_GUIDE_URI).toBe('studydesk://guide');
  });

  it('covers the 56 default core tools plus 2 opt-in frame-feedback tools', () => {
    expect(registeredNames).toHaveLength(56);
    expect(new Set(registeredNames).size).toBe(56);
    expect([...registeredNames].sort()).toEqual([...STUDYDESK_CORE_TOOL_NAMES].sort());
    expect(STUDYDESK_TOOL_NAMES).toHaveLength(58);
    expect(Object.keys(TOOL_ANNOTATIONS).sort()).toEqual([...STUDYDESK_TOOL_NAMES].sort());
    expect(VPM_PACK_TOOL_NAMES.length + KB_TOOL_NAMES.length).toBe(17);
    expect(
      [...VPM_PACK_TOOL_NAMES, ...KB_TOOL_NAMES].every((name) =>
        STUDYDESK_TOOL_NAMES.includes(name)
      )
    ).toBe(true);
    expect(registeredNames).not.toContain('mark_frame_feedback');
    expect(registeredNames).not.toContain('get_frame_feedback');
    for (const name of [
      'practice_overview',
      'practice_save_questions',
      'practice_manage_issue',
      'practice_manage_blackboard'
    ]) {
      expect(registeredNames).toContain(name);
    }
    for (const unavailable of VPM_UNAVAILABLE_TOOLS) {
      expect(registeredNames).not.toContain(unavailable);
      expect(STUDYDESK_NOT_OFFERED_TOOLS).toContain(unavailable);
      expect(Object.keys(TOOL_ANNOTATIONS)).not.toContain(unavailable);
      expect(STUDYDESK_TOOL_NAMES).not.toContain(unavailable);
    }
    expect(STUDYDESK_NOT_OFFERED_TOOLS).toContain('list_videos');
  });

  it('gives every tool all four boolean hints with consistent invariants', () => {
    for (const name of Object.keys(TOOL_ANNOTATIONS)) {
      const annotations = (TOOL_ANNOTATIONS as Record<string, Record<string, unknown>>)[name];
      expect(annotations, name).toBeTruthy();
      expect(Object.keys(annotations ?? {}).sort(), name).toEqual([
        'destructiveHint',
        'idempotentHint',
        'openWorldHint',
        'readOnlyHint'
      ]);
      for (const [field, value] of Object.entries(annotations ?? {})) {
        expect(typeof value, `${name}.${field}`).toBe('boolean');
      }
      expect(annotations?.openWorldHint, name).toBe(
        name === 'start_video_distill' ||
          name === 'retry_task' ||
          name === 'control_video_distill' ||
          name === 'control_study_player'
      );
      if (annotations?.readOnlyHint === true) {
        expect(annotations.destructiveHint, `${name} read-only cannot be destructive`).toBe(false);
      }
    }
  });

  it('keeps annotations accurate for read, write, idempotent and destructive tools', () => {
    expect(TOOL_ANNOTATIONS.list_packs).toEqual({
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false
    });
    expect(TOOL_ANNOTATIONS.get_transcript).toMatchObject({
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false
    });
    expect(TOOL_ANNOTATIONS.get_frame_at).toMatchObject({ readOnlyHint: true });
    expect(TOOL_ANNOTATIONS.ocr_frame).toMatchObject({ readOnlyHint: true });
    expect(TOOL_ANNOTATIONS.get_frame_feedback).toEqual({
      readOnlyHint: true,
      idempotentHint: true,
      destructiveHint: false,
      openWorldHint: false
    });
    expect(TOOL_ANNOTATIONS.search_knowledge_base).toMatchObject({ readOnlyHint: true });
    expect(TOOL_ANNOTATIONS.write_note).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: true
    });
    expect(TOOL_ANNOTATIONS.write_note_asset).toMatchObject({
      readOnlyHint: false,
      destructiveHint: true
    });
    expect(TOOL_ANNOTATIONS.record_evidence).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: false
    });
    expect(TOOL_ANNOTATIONS.report_issue).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: false
    });
    expect(TOOL_ANNOTATIONS.mark_task_distilled).toMatchObject({
      readOnlyHint: false,
      idempotentHint: true,
      destructiveHint: false
    });
    expect(TOOL_ANNOTATIONS.update_issue).toMatchObject({
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: false
    });
    expect(TOOL_ANNOTATIONS.export_material_pack).toMatchObject({
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: false
    });
    expect(TOOL_ANNOTATIONS.export_review_bundle).toMatchObject({
      readOnlyHint: false,
      idempotentHint: false,
      destructiveHint: true
    });
  });

  it('buildCapabilitiesSnapshot returns complete default metadata', () => {
    const snapshot = buildCapabilitiesSnapshot();
    expect(snapshot.profile).toBe('studydesk-captured-v1');
    expect(snapshot.serverVersion).toBe('0.7.11');
    expect(snapshot.toolCount).toBe(56);
    expect(snapshot.availableTools).toEqual([...STUDYDESK_CORE_TOOL_NAMES]);
    const enabled = buildCapabilitiesSnapshot({ frameFeedbackEnabled: true });
    expect(enabled.toolCount).toBe(58);
    expect(enabled.availableTools).toEqual([...STUDYDESK_TOOL_NAMES]);
    expect(snapshot.notOfferedTools).toEqual(
      expect.arrayContaining(['prepare_video', 'analyze_pages', 'list_videos'])
    );
    expect(snapshot.ocrStatus).toMatchObject({
      configured: false,
      provider: 'none',
      advisoryOnly: true,
      directImageInspectionRequired: true
    });
    expect(snapshot.ocrStatus.note).toContain('configured:false');
    expect(snapshot.kbStatus).toMatchObject({
      available: true,
      mode: 'fts5',
      ftsEnabled: true,
      embeddingConfigured: false
    });
    expect(snapshot.kbStatus.note).toContain('search_knowledge_base');
    expect(snapshot.hints.length).toBeGreaterThanOrEqual(8);
    expect(snapshot.hints.join('\n')).toContain('next_offset=null');
    expect(snapshot.hints.join('\n')).toContain('taskId');
    expect(snapshot.hints.join('\n')).toContain('existingRelPath');
  });

  it('buildCapabilitiesSnapshot merges overrides without mutating input', () => {
    const options = {
      serverVersion: '0.8.0',
      availableTools: [
        'list_packs',
        'get_transcript',
        { name: 'search_knowledge_base' },
        'list_packs'
      ],
      notOfferedTools: ['prepare_video', 'list_packs'],
      ocrStatus: { configured: true, provider: 'local', engine: 'macos-vision' },
      kbStatus: {
        ftsEnabled: false,
        chunkCount: 12,
        embeddingConfigured: true,
        embeddingModel: 'embed-1'
      },
      hints: ['Custom hint']
    };
    const snapshot = buildCapabilitiesSnapshot(options);
    expect(snapshot.serverVersion).toBe('0.8.0');
    expect(snapshot.toolCount).toBe(3);
    expect(snapshot.availableTools).toEqual([
      'list_packs',
      'get_transcript',
      'search_knowledge_base'
    ]);
    expect(snapshot.notOfferedTools).toEqual(['prepare_video']);
    expect(snapshot.ocrStatus).toMatchObject({
      configured: true,
      provider: 'local',
      advisoryOnly: true,
      engine: 'macos-vision'
    });
    expect(snapshot.kbStatus).toMatchObject({
      mode: 'hybrid',
      ftsEnabled: false,
      embeddingConfigured: true,
      chunkCount: 12,
      embeddingModel: 'embed-1'
    });
    expect(snapshot.hints.at(-1)).toBe('Custom hint');
    expect(options.availableTools).toHaveLength(4);
    expect(options.hints).toEqual(['Custom hint']);
  });

  it('renders an actionable studydesk://guide for external agents', () => {
    const guide = renderStudyDeskGuideMarkdown();
    expect(guide).toContain('`studydesk://guide`');
    expect(guide).toContain('`studydesk-captured-v1`');
    expect(guide).toContain('Tools currently exposed: 56');
    const lowered = guide.toLowerCase();
    for (const needle of [
      'tools/list',
      'inputschema',
      'hardcoded count',
      'get_transcript',
      'next_offset=null',
      'stale_cursor=true',
      'get_frame_at',
      'get_frames',
      'get_frame_region',
      'ocr',
      'advisory',
      'configured:false',
      'taskid',
      'one markdown note',
      'idempotency_key',
      'expectedhash',
      'existinghash',
      'vault purity',
      'm01',
      'foreground_note',
      'include_foreground_note=true',
      'partial vs full'
    ]) {
      expect(lowered, needle).toContain(needle);
    }
    expect(guide).toContain('`prepare_video`');
    expect(guide).toContain('`analyze_pages`');
    expect(guide).not.toContain('`list_videos` is available');
  });

  it('renders guide capability counts from an injected snapshot', () => {
    const snapshot = buildCapabilitiesSnapshot({
      serverVersion: '0.8.1',
      availableTools: ['list_packs']
    });
    const guide = renderStudyDeskGuideMarkdown({ capabilities: snapshot });
    expect(guide).toContain('Server: `0.8.1`');
    expect(guide).toContain('Tools currently exposed: 1');
  });
});
