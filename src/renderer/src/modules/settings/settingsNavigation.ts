export type SettingsSectionId =
  | 'general'
  | 'shortcuts'
  | 'samples'
  | 'asr'
  | 'ai'
  | 'kb'
  | 'connections'
  | 'system';

export interface SettingsNavGroupMeta {
  id: string;
  label: string;
  items: readonly SettingsSectionId[];
}

export interface SettingsSectionMeta {
  id: SettingsSectionId;
  groupId: string;
  groupLabel: string;
  label: string;
  subtitle: string;
  icon: 'palette' | 'keyboard' | 'database' | 'wave' | 'sparkles' | 'link' | 'pulse';
  keywords: readonly string[];
  entries: readonly { title: string; keywords?: readonly string[] }[];
}

export const SETTINGS_NAV_GROUPS: readonly SettingsNavGroupMeta[] = [
  { id: 'preferences', label: '偏好设置', items: ['general', 'shortcuts', 'samples'] },
  { id: 'ai-distill', label: 'AI 与蒸馏', items: ['asr', 'ai', 'kb'] },
  { id: 'connections-system', label: '连接与系统', items: ['connections', 'system'] }
];

export const SETTINGS_SECTIONS: readonly SettingsSectionMeta[] = [
  {
    id: 'general',
    groupId: 'preferences',
    groupLabel: '偏好设置',
    label: '外观与常规',
    subtitle: '品牌图标、工作台默认分栏、界面与媒体页缩放，以及侧栏可选模块显示。',
    icon: 'palette',
    keywords: ['外观', '常规', '主题', '图标', '品牌', '分栏', '缩放', '模块', '隐藏模块', '侧栏', '界面', '偏好', 'general', 'appearance', 'zoom', 'vault', 'obsidian'],
    entries: [
      { title: '品牌动物图标', keywords: ['狐狸', '猫头鹰', '熊', 'logo', '品牌'] },
      { title: '默认工作台分栏', keywords: ['左右分栏', '上下宽屏', '16:9', '布局'] },
      { title: '界面缩放', keywords: ['放大', '缩小', '比例', 'zoom'] },
      { title: '媒体页缩放', keywords: ['网页缩放', '课程缩放'] },
      { title: '可选模块显示', keywords: ['隐藏模块', '文档', '错题', '侧栏入口'] }
    ]
  },
  {
    id: 'shortcuts',
    groupId: 'preferences',
    groupLabel: '偏好设置',
    label: '快捷键',
    subtitle: '统一管理全局、学习台与蒸馏、笔记编辑、错题心流的快捷键，改键立即生效并写入本机配置。',
    icon: 'keyboard',
    keywords: ['快捷键', '快捷', '按键', '热键', '键位', '改键', '后台蒸馏', 'shortcut', 'hotkey', 'key', 'command', 'mod'],
    entries: [
      { title: '开始 / 停止后台蒸馏', keywords: ['蒸馏', '后台', 'Cmd+Shift+D', 'Mod+Shift+D'] },
      { title: '命令面板与全局搜索', keywords: ['搜索', 'Cmd+K', 'Mod+K'] },
      { title: '保存笔记与时间戳', keywords: ['保存', '时间戳', '时刻'] },
      { title: '错题心流热键', keywords: ['错题', '心流', '黑板', '刷题'] }
    ]
  },
  {
    id: 'samples',
    groupId: 'preferences',
    groupLabel: '偏好设置',
    label: '本机样本库',
    subtitle: '管理用于个人关键帧筛选的本机有用帧样本，完全离线存储，绝不上传。',
    icon: 'database',
    keywords: ['样本', '样本库', '帧样本', '有用帧', '反馈', '采集样本', '训练样本', 'frame', 'feedback', '样本上限'],
    entries: [
      { title: '收集有用帧样本', keywords: ['开关', '开启', '关闭'] },
      { title: '容量上限', keywords: ['容量', '空间', 'GB', 'MB'] }
    ]
  },
  {
    id: 'asr',
    groupId: 'ai-distill',
    groupLabel: 'AI 与蒸馏',
    label: 'ASR 与转写',
    subtitle: '选择实时或离线语音识别模式，配置本机 Whisper、系统 Speech 或 OpenAI 兼容转写接口。',
    icon: 'wave',
    keywords: ['asr', '转写', '语音', '语音识别', 'whisper', 'speech', 'openai', 'api', '术语', '实时', '离线'],
    entries: [
      { title: '转写模式', keywords: ['实时 ASR', '离线提交 ASR'] },
      { title: 'ASR 引擎', keywords: ['本机 whisper.cpp', 'macOS 原生 Speech', 'OpenAI 兼容 API', 'Base URL', 'API Key'] },
      { title: '专业术语提示词', keywords: ['术语', '词汇', '提示词'] }
    ]
  },
  {
    id: 'ai',
    groupId: 'ai-distill',
    groupLabel: 'AI 与蒸馏',
    label: 'AI 模型与蒸馏',
    subtitle: '配置后台自动抓帧蒸馏策略、本地视频托管方式，以及可选的大模型整理接口。',
    icon: 'sparkles',
    keywords: ['ai', '模型', '蒸馏', '后台', '抓帧', '灵敏度', '策略', 'llm', '大模型', '本地视频', '托管', '音频', 'vault', 'interval'],
    entries: [
      { title: '后台自动蒸馏默认策略', keywords: ['采集音频', '自动开启', '安全封口', '智能帧跳'] },
      { title: '本地视频托管方式', keywords: ['移动到 Vault', '复制到 Vault', 'gitignore'] },
      { title: '可选 OpenAI 兼容 AI 模型', keywords: ['LLM', '模型名称', 'Base URL', 'API Key'] }
    ]
  },
  {
    id: 'kb',
    groupId: 'ai-distill',
    groupLabel: 'AI 与蒸馏',
    label: '知识库与 Embedding',
    subtitle: '查看本地全文与向量索引状态，测试知识检索，并配置可选的向量模型接口。',
    icon: 'database',
    keywords: ['知识库', 'embedding', '向量', '检索', '搜索', '索引', '语义', 'fts', 'kb', '维度'],
    entries: [
      { title: '本地知识库状态', keywords: ['索引分块', '重建索引', '检索测试', 'FTS5'] },
      { title: 'Embedding 配置', keywords: ['向量语义检索', '维度', '模型', 'API Key'] }
    ]
  },
  {
    id: 'connections',
    groupId: 'connections-system',
    groupLabel: '连接与系统',
    label: '外部连接',
    subtitle: '连接 Codex / Claude / Cursor 等外部 Agent（MCP 核心工具集动态自检）与 Chrome 扩展联动。',
    icon: 'link',
    keywords: ['外部连接', 'mcp', 'agent', 'chrome', '扩展', 'cookie', '令牌', 'token', '46', '48', '52', '53', '54', '55', '工具', '联动', '连接'],
    entries: [
      { title: '本机 MCP · 核心工具与自检', keywords: ['Codex', 'Claude', 'Cursor', 'mcpServers', '自检', '46', '48', '52', '53', '54', '55'] },
      { title: 'Chrome 扩展联动', keywords: ['Cookie', '配对令牌', '同步登录态', '扩展目录'] }
    ]
  },
  {
    id: 'system',
    groupId: 'connections-system',
    groupLabel: '连接与系统',
    label: '诊断与系统',
    subtitle: '检查插件健康与本机 OCR 能力，管理 Vault 笔记目录、YAML 配置文件与登录态分区。',
    icon: 'pulse',
    keywords: ['诊断', '系统', '健康', '插件', 'ocr', 'vault', '目录', '更改目录', '配置', 'yaml', 'config', 'cookie', '登录态', '分区', '日志', 'backup', 'obsidian'],
    entries: [
      { title: '微内核插件健康状态', keywords: ['插件诊断', '运行中', '自检'] },
      { title: '本地 OCR 能力状态', keywords: ['Vision', '识别文字', 'OCR'] },
      { title: 'Obsidian Vault 目录', keywords: ['Vault', '更改目录', '重启生效', '笔记目录'] },
      { title: '用户配置文件', keywords: ['config.yaml', 'YAML', '升级保留'] },
      { title: '媒体页登录态分区', keywords: ['Cookie', '隔离分区', '登录状态'] }
    ]
  }
];

export interface SettingsSearchMatch {
  section: SettingsSectionMeta;
  matchedEntryTitles: string[];
  score: number;
}

export function filterSettingsSections(query: string): SettingsSearchMatch[] {
  const normalized = query.trim().toLowerCase();
  const tokens = normalized.split(/\s+/).filter(Boolean);
  const results: SettingsSearchMatch[] = [];

  for (const section of SETTINGS_SECTIONS) {
    if (tokens.length === 0) {
      results.push({ section, matchedEntryTitles: [], score: 1 });
      continue;
    }
    const sectionHaystack = [
      section.label,
      section.groupLabel,
      section.subtitle,
      section.id,
      ...section.keywords
    ]
      .join(' ')
      .toLowerCase();

    let score = 0;
    let allTokensMatch = true;
    const matchedEntries = new Map<string, number>();

    for (const token of tokens) {
      let tokenMatched = false;
      if (section.label.toLowerCase().includes(token)) {
        score += 30;
        tokenMatched = true;
      }
      if (section.keywords.some((kw) => kw.toLowerCase().includes(token))) {
        score += 20;
        tokenMatched = true;
      }
      if (sectionHaystack.includes(token)) {
        score += 5;
        tokenMatched = true;
      }
      for (const entry of section.entries) {
        const entryHay = [entry.title, ...(entry.keywords ?? [])].join(' ').toLowerCase();
        if (entryHay.includes(token)) {
          tokenMatched = true;
          score += entry.title.toLowerCase().includes(token) ? 12 : 8;
          matchedEntries.set(entry.title, (matchedEntries.get(entry.title) ?? 0) + 1);
        }
      }
      if (!tokenMatched) allTokensMatch = false;
    }

    if (allTokensMatch) {
      const sortedEntries = [...matchedEntries.entries()]
        .sort((a, b) => b[1] - a[1])
        .map(([title]) => title)
        .slice(0, 2);
      results.push({ section, matchedEntryTitles: sortedEntries, score });
    }
  }

  if (tokens.length > 0) {
    results.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      return SETTINGS_SECTIONS.indexOf(a.section) - SETTINGS_SECTIONS.indexOf(b.section);
    });
  }
  return results;
}
