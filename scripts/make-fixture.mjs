#!/usr/bin/env node
/**
 * Builds the local course fixture used by e2e, screenshots and audio checks:
 *   tests/fixtures/course-fixture.mp4  (36s 1280x720 H.264 + AAC with Chinese narration)
 *
 * The generated files are committed so `npm test` / `npm run e2e` do not need
 * ffmpeg or macOS `say`; run this script only when you want to regenerate them.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUT_DIR = path.join(ROOT, 'tests', 'fixtures');
const OUT_MP4 = path.join(OUT_DIR, 'course-fixture.mp4');
const FONT = '/System/Library/Fonts/STHeiti Medium.ttc';
const DURATION = 36;

function run(command, args, timeout = 60_000) {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout });
  if (result.error || result.status !== 0) {
    throw new Error(
      `${command} failed (${result.error ? result.error.message : `exit ${result.status}`})\n${result.stderr ?? ''}`
    );
  }
  return result.stdout ?? '';
}

function hasCommand(command) {
  const probe = spawnSync('which', [command], { encoding: 'utf8', timeout: 5000 });
  return probe.status === 0;
}

const work = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-fixture-'));
fs.mkdirSync(OUT_DIR, { recursive: true });

const narrationText = `同学们好，今天我们学习二叉树的中序遍历。中序遍历的口诀是：先遍历左子树，再访问根节点，最后遍历右子树。为什么呢？因为中序遍历要求按照从左到右的顺序访问每一个节点。我们来看一个例子：假设根节点是 A，左子树包含 B 和 D，右子树包含 C 和 E。按照中序遍历，先访问左子树的 D 和 B，然后访问根节点 A，最后访问右子树的 C 和 E。所以结果是 D、B、A、C、E。递归实现非常简洁：先递归遍历左子树，再访问当前节点，最后递归遍历右子树。时间复杂度是 O(n)，每个节点恰好被访问一次。空间复杂度取决于树的高度，最坏情况下是 O(n)。`;

const narrationTxt = path.join(work, 'narration.txt');
const narrationAiff = path.join(work, 'narration.aiff');
const narrationWav = path.join(work, 'narration.wav');
fs.writeFileSync(narrationTxt, narrationText, 'utf8');

let speechReady = false;
if (process.platform === 'darwin' && hasCommand('say')) {
  try {
    run('say', ['-v', 'Tingting', '-r', '300', '-f', narrationTxt, '-o', narrationAiff]);
    speechReady = true;
  } catch (error) {
    console.warn('[fixture] say failed, falling back to a tone track:', error.message);
  }
}
if (!speechReady) {
  run('ffmpeg', [
    '-y',
    '-f',
    'lavfi',
    '-i',
    `sine=frequency=330:sample_rate=48000:duration=${DURATION}`,
    '-ac',
    '2',
    narrationWav
  ]);
} else {
  run('ffmpeg', [
    '-y',
    '-i',
    narrationAiff,
    '-af',
    `apad=pad_dur=${DURATION},atrim=0:${DURATION},aresample=48000`,
    '-ac',
    '2',
    narrationWav
  ]);
}

const slide1 = path.join(work, 'slide1.txt');
const slide2 = path.join(work, 'slide2.txt');
const slide3 = path.join(work, 'slide3.txt');
const tag = path.join(work, 'tag.txt');
const footer = path.join(work, 'footer.txt');
const chapter = path.join(work, 'chapter.txt');
const titles = path.join(work, 'titles.txt');

fs.writeFileSync(slide1, '二叉树的中序遍历\n\n先左子树 → 再根节点 → 再右子树', 'utf8');
fs.writeFileSync(
  slide2,
  '递归定义\n\ninorder(root):\n  inorder(root.left)\n  visit(root)\n  inorder(root.right)',
  'utf8'
);
fs.writeFileSync(
  slide3,
  '遍历示例\n\n        A\n      /   \\\n     B     C\n    / \\     \\\n   D   E     F\n\n中序：D → B → E → A → C → F',
  'utf8'
);
fs.writeFileSync(tag, '数据结构 · 第 12 讲', 'utf8');
fs.writeFileSync(footer, '学习台课程样片 · 二叉树的中序遍历', 'utf8');
fs.writeFileSync(titles, '12.2 二叉树的中序遍历', 'utf8');
fs.writeFileSync(
  chapter,
  '00:00 中序遍历的定义与口诀          00:12 递归定义与伪代码          00:24 遍历示例与复杂度',
  'utf8'
);

const q = (value) => `'${value.replace(/'/g, "\\'")}'`;
const filters = [
  `drawbox=x=90:y=82:w=210:h=36:color=0xE8B45C@0.95:t=fill`,
  `drawtext=fontfile=${q(FONT)}:textfile=${q(tag)}:expansion=none:fontsize=18:fontcolor=0x0D1014:x=104:y=91`,
  `drawbox=x=90:y=146:w=110:h=3:color=0xE8B45C:t=fill`,
  `drawtext=fontfile=${q(FONT)}:textfile=${q(slide1)}:expansion=none:fontsize=44:fontcolor=0xE9EDF3:x=90:y=196:line_spacing=18:enable='between(t,0,11.999)'`,
  `drawtext=fontfile=${q(FONT)}:textfile=${q(slide2)}:expansion=none:fontsize=40:fontcolor=0xE9EDF3:x=90:y=196:line_spacing=14:enable='between(t,12,23.999)'`,
  `drawtext=fontfile=${q(FONT)}:textfile=${q(slide3)}:expansion=none:fontsize=34:fontcolor=0xE9EDF3:x=90:y=180:line_spacing=10:enable='between(t,24,35.999)'`,
  `drawtext=fontfile=${q(FONT)}:textfile=${q(footer)}:expansion=none:fontsize=16:fontcolor=0x8B97A7:x=90:y=664`,
  `drawbox=x=0:y=706:w=1280:h=14:color=0x1D242E:t=fill`
].join(',');

run(
  'ffmpeg',
  [
    '-y',
    '-f',
    'lavfi',
    '-i',
    `color=c=0x101B24:s=1280x720:r=25:d=${DURATION}`,
    '-i',
    narrationWav,
    '-vf',
    filters,
    '-c:v',
    'libx264',
    '-preset',
    'medium',
    '-crf',
    '25',
    '-pix_fmt',
    'yuv420p',
    '-c:a',
    'aac',
    '-b:a',
    '96k',
    '-ar',
    '48000',
    '-ac',
    '2',
    '-movflags',
    '+faststart',
    '-t',
    String(DURATION),
    OUT_MP4
  ],
  60_000
);

fs.rmSync(work, { recursive: true, force: true });
const stats = fs.statSync(OUT_MP4);
console.log(
  `[fixture] wrote ${path.relative(ROOT, OUT_MP4)} (${(stats.size / 1024).toFixed(1)} KB)`
);
