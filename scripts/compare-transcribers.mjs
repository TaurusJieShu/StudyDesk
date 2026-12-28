#!/usr/bin/env node
/**
 * Runs every available transcriber on the same WAV and writes a side-by-side
 * quality / latency comparison:
 *   dist/transcriber-compare/transcriber-compare.json
 *   dist/transcriber-compare/transcriber-compare.md
 *
 * By default it runs on the synthetic fixture WAV bundled with the tests. Pass
 * `--wav <path>` to compare your own (authorized) recording instead.
 *
 * Usage: npm run build:main && node scripts/compare-transcribers.mjs [--wav <path>] [--out <dir>]
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const requireFromRoot = createRequire(path.join(ROOT, 'package.json'));
const { WhisperCliTranscriber, MacSpeechTranscriber, isMacSpeechHelperAvailable } = requireFromRoot(
  './dist/main/transcriber.js'
);
const { whisperModelSize } = requireFromRoot(
  './dist/plugins/transcriber/whisperModelValidation.js'
);
const { GlossaryOrganizer } = requireFromRoot('./dist/main/organizer.js');
const { transcriptPlainText } = requireFromRoot('./dist/entities/transcript/segment.js');

const args = process.argv.slice(2);
const argValue = (name, fallback) => {
  const index = args.indexOf(name);
  return index >= 0 && args[index + 1] ? args[index + 1] : fallback;
};

const DEFAULT_WAV = path.join(
  'tests',
  'fixtures',
  'vault-sample',
  'audio',
  '2026-12-24',
  '20261224-224421-092f.wav'
);
const WAV = path.resolve(ROOT, argValue('--wav', DEFAULT_WAV));
const OUT_DIR = path.resolve(ROOT, argValue('--out', 'dist/transcriber-compare'));
const COURSE = '数据结构 · 第 12 讲 · 二叉树的中序遍历';
const HELPER = path.join(ROOT, 'resources', 'transcribe-macos');

function defaultModelDir() {
  const explicit = process.env.STUDYDESK_USER_DATA?.trim();
  if (explicit) return path.join(path.resolve(explicit), 'models');
  const home = os.homedir();
  if (process.platform === 'darwin') {
    return path.join(home, 'Library', 'Application Support', 'StudyDesk', 'models');
  }
  if (process.platform === 'win32') {
    return path.join(
      process.env.APPDATA || path.join(home, 'AppData', 'Roaming'),
      'StudyDesk',
      'models'
    );
  }
  return path.join(
    process.env.XDG_CONFIG_HOME || path.join(home, '.config'),
    'StudyDesk',
    'models'
  );
}

const MODEL_DIR = defaultModelDir();

const CORRECT_TERMS = ['中序遍历', '遍历', '左子树', '右子树', '根节点', '递归', '时间复杂度'];
const MISHEARD_TERMS = [
  '便利',
  '变例',
  '辨例',
  '便立',
  '子数',
  '指数',
  '地规',
  '地龟',
  '地归',
  '比规',
  '跟节点',
  '中续',
  '柚子数',
  '二叉数'
];

function countOccurrences(text, needle) {
  if (!needle) return 0;
  let count = 0;
  let index = text.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = text.indexOf(needle, index + needle.length);
  }
  return count;
}

function countTerms(text) {
  const correct = {};
  for (const term of CORRECT_TERMS) correct[term] = countOccurrences(text, term);
  const misheard = {};
  for (const term of MISHEARD_TERMS) misheard[term] = countOccurrences(text, term);
  return { correct, misheard };
}

function findWhisperCli() {
  const candidates = [
    process.env.STUDYDESK_WHISPER_CLI,
    ...(process.platform === 'darwin'
      ? ['/opt/homebrew/bin/whisper-cli', '/usr/local/bin/whisper-cli']
      : [])
  ].filter(Boolean);
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  const names = process.platform === 'win32' ? ['whisper-cli.exe', 'whisper-cli'] : ['whisper-cli'];
  for (const name of names) {
    const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', [name], {
      encoding: 'utf8',
      timeout: 5000,
      windowsHide: true
    });
    if (probe.status === 0) {
      const found = probe.stdout
        .split(/\r?\n/)
        .map((line) => line.trim())
        .find(Boolean);
      if (found) return found;
    }
  }
  return null;
}

function listModels() {
  let names = [];
  try {
    names = fs
      .readdirSync(MODEL_DIR)
      .filter((name) => /\.gguf$/i.test(name) || /ggml.*\.bin$/i.test(name));
  } catch {
    return [];
  }
  const preferred = ['ggml-large-v3-q5_0.bin', 'ggml-large-v3-turbo-q5_0.bin', 'ggml-medium.bin'];
  names.sort((a, b) => {
    const ai = preferred.indexOf(a);
    const bi = preferred.indexOf(b);
    if (ai >= 0 || bi >= 0) return (ai < 0 ? 99 : ai) - (bi < 0 ? 99 : bi);
    return a.localeCompare(b);
  });
  return names
    .map((name) => path.join(MODEL_DIR, name))
    .filter((modelPath) => whisperModelSize(modelPath) !== null);
}

async function main() {
  if (!fs.existsSync(WAV)) {
    console.error(`missing WAV: ${WAV}`);
    process.exit(1);
  }
  const cli = findWhisperCli();
  const engines = [];
  const models = listModels();
  if (cli) {
    for (const modelPath of models.slice(0, 3)) {
      const name = path.basename(modelPath);
      const label =
        name === 'ggml-large-v3-q5_0.bin'
          ? 'whisper large-v3-q5_0（默认基线 · 带课程 prompt）'
          : name === 'ggml-large-v3-turbo-q5_0.bin'
            ? 'whisper large-v3-turbo-q5_0（带课程 prompt）'
            : `whisper ${name}`;
      engines.push({ label, transcriber: new WhisperCliTranscriber(cli, modelPath, 'zh') });
      if (name === 'ggml-large-v3-q5_0.bin') {
        engines.push({
          label: 'whisper large-v3-q5_0（无 prompt 对照）',
          transcriber: new WhisperCliTranscriber(cli, modelPath, 'zh', { promptEnabled: false })
        });
      }
    }
  }
  if (isMacSpeechHelperAvailable(HELPER)) {
    engines.push({
      label: 'macOS SpeechAnalyzer（可选加速）',
      transcriber: new MacSpeechTranscriber(HELPER, 'zh-CN')
    });
  }
  if (engines.length === 0) {
    console.error('no transcriber available');
    process.exit(1);
  }

  const organizer = new GlossaryOrganizer();
  const results = [];
  for (const { label, transcriber } of engines) {
    const startedAt = performance.now();
    const outcome = await transcriber.transcribe(WAV, { course: COURSE });
    const elapsedMs = Math.round((performance.now() - startedAt) * 10) / 10;
    if (!outcome.ok) {
      results.push({
        label,
        engine: transcriber.name,
        detail: transcriber.detail,
        ok: false,
        error: outcome.error,
        elapsedMs
      });
      continue;
    }
    const transcript = transcriptPlainText(outcome.segments);
    const organized = await organizer.organize({
      transcript: outcome.segments,
      note: '',
      course: COURSE
    });
    results.push({
      label,
      engine: transcriber.name,
      detail: transcriber.detail,
      ok: true,
      elapsedMs,
      unitCount: outcome.rawUnits.length,
      segmentCount: outcome.segments.length,
      segments: outcome.segments,
      transcript,
      terms: countTerms(transcript),
      organized:
        organized.status === 'ready'
          ? {
              text: organized.text,
              corrections: organized.corrections,
              termsAfter: countTerms(organized.text)
            }
          : null
    });
    console.log(
      `[compare] ${label}: ${elapsedMs}ms · ${outcome.segments.length} lines · ${transcript.slice(0, 42)}…`
    );
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const jsonPath = path.join(OUT_DIR, 'transcriber-compare.json');
  fs.writeFileSync(
    jsonPath,
    `${JSON.stringify(
      {
        wav: path.relative(ROOT, WAV),
        course: COURSE,
        generatedAt: new Date().toISOString(),
        correctTerms: CORRECT_TERMS,
        misheardTerms: MISHEARD_TERMS,
        results
      },
      null,
      2
    )}\n`,
    'utf8'
  );

  const lines = [];
  lines.push('# 同一段音频的转写对比（本地、无密钥）');
  lines.push('');
  lines.push(
    `- 音频：\`${path.relative(ROOT, WAV)}\`（默认使用随仓库分发的合成夹具 WAV；可用 \`--wav <path>\` 替换）`
  );
  lines.push(`- 课程上下文：${COURSE}`);
  lines.push(
    '- 默认基线：whisper.cpp `large-v3-q5_0`；macOS SpeechAnalyzer 仅作可选加速开关（`STUDYDESK_TRANSCRIBER=macos-speech`）。'
  );
  lines.push('');
  lines.push('| 引擎 | 耗时 | 行数 | 原文术语命中 | 原文同音错字 | 整理后术语命中 |');
  lines.push('|---|---|---|---|---|---|');
  for (const result of results) {
    if (!result.ok) {
      lines.push(
        `| ${result.label} | ${result.elapsedMs} ms | — | 失败：${result.error} | — | — |`
      );
      continue;
    }
    const hit = CORRECT_TERMS.map((term) => `${term}×${result.terms.correct[term]}`).join(' ');
    const miss =
      MISHEARD_TERMS.filter((term) => result.terms.misheard[term] > 0)
        .map((term) => `${term}×${result.terms.misheard[term]}`)
        .join(' ') || '无';
    const after = result.organized
      ? CORRECT_TERMS.map((term) => `${term}×${result.organized.termsAfter.correct[term]}`).join(
          ' '
        )
      : '—';
    lines.push(
      `| ${result.label} | ${(result.elapsedMs / 1000).toFixed(1)} s | ${result.segmentCount} | ${hit} | ${miss} | ${after} |`
    );
  }
  for (const result of results) {
    lines.push('', `## ${result.label}`, '');
    if (!result.ok) {
      lines.push(`失败：${result.error}`);
      continue;
    }
    lines.push('原文（老师原话 · 证据层，未改写）：', '');
    for (const segment of result.segments) {
      const mm = Math.floor(segment.time / 60);
      const ss = String(segment.time % 60).padStart(2, '0');
      lines.push(`> [${mm}:${ss}] ${segment.text}`);
    }
    lines.push('', '整段原文：', '', result.transcript, '');
    if (result.organized) {
      lines.push('整理（机器）层（本地词表 + 补标点，术语改动均标 [待证]）：', '');
      for (const line of result.organized.text.split('\n')) lines.push(`- ${line}`);
      lines.push('');
      if (result.organized.corrections.length > 0) {
        lines.push(
          `机器推测：${result.organized.corrections
            .map((correction) => `[待证] ${correction.from}→${correction.to} ×${correction.count}`)
            .join('；')}`,
          ''
        );
      }
    }
  }
  const mdPath = path.join(OUT_DIR, 'transcriber-compare.md');
  fs.writeFileSync(mdPath, `${lines.join('\n')}\n`, 'utf8');
  console.log(
    `[compare] wrote ${path.relative(ROOT, jsonPath)} and ${path.relative(ROOT, mdPath)}`
  );
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
