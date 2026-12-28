#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..');
const require = createRequire(import.meta.url);

function defaultUserDataDir() {
  if (process.env.STUDYDESK_USER_DATA) return path.resolve(process.env.STUDYDESK_USER_DATA);
  const home = os.homedir();
  if (process.platform === 'darwin')
    return path.join(home, 'Library', 'Application Support', 'StudyDesk');
  if (process.platform === 'win32')
    return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), 'StudyDesk');
  return path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'StudyDesk');
}

function resolveDemoDir() {
  if (process.env.STUDYDESK_DEMO_DIR) return path.resolve(process.env.STUDYDESK_DEMO_DIR);
  const packaged =
    /\.app[/\\]contents[/\\]resources(?:[/\\]|$)/i.test(repoRoot) ||
    /(?:^|[/\\])resources[/\\]app(?:\.asar)?(?:[/\\]|$)/i.test(path.resolve(repoRoot));
  if (packaged) {
    // Never write inside the read-only app bundle (macOS .app or Windows/Linux resources/app).
    return path.join(defaultUserDataDir(), 'demo', 'studydesk');
  }
  return path.join(repoRoot, '.demo', 'studydesk');
}

let demoPack;
try {
  demoPack = require(path.join(repoRoot, 'dist', 'entities', 'vpm', 'demoPack.js'));
} catch {
  console.error(
    '[demo:pack] 找不到编译后的 dist/entities/vpm/demoPack.js；先运行 npm run build:main'
  );
  process.exit(1);
}

const demoDir = resolveDemoDir();
const storeRoot = path.join(demoDir, 'store');
const sampleCandidates = [
  path.join(repoRoot, 'tests', 'fixtures', 'vault-sample'),
  path.join(repoRoot, 'docs', 'evidence', 'vault-sample')
];
const sampleDir = sampleCandidates.find((candidate) =>
  fs.existsSync(path.join(candidate, 'cards', '2026-12-24'))
);

try {
  const result = demoPack.seedDemoPack({
    storeRoot,
    ...(sampleDir ? { sampleDir } : {})
  });
  fs.mkdirSync(demoDir, { recursive: true });
  fs.writeFileSync(
    path.join(demoDir, 'demo-meta.json'),
    `${JSON.stringify(
      {
        pack: result.packId,
        cards: result.cards,
        store: result.storeRoot,
        demo: true,
        synthetic: !sampleDir,
        notice: result.notice,
        createdAt: new Date().toISOString()
      },
      null,
      2
    )}\n`,
    'utf8'
  );
  console.log(
    sampleDir
      ? 'StudyDesk 演示素材已就绪（独立演示 store，不触碰真实用户数据）'
      : 'StudyDesk 内置合成演示素材已就绪（打包版不依赖源码目录，独立 store，不触碰真实用户数据）'
  );
  console.log(`store: ${result.storeRoot}`);
  console.log(`pack: ${result.packId}（${result.cards} 张采样帧）`);
  console.log(`注意：${result.notice}`);
  console.log('');
  console.log('连接方式（不需要启动 StudyDesk 应用）：');
  console.log('  · MCP 客户端（stdio）：');
  console.log('      command: "node"');
  console.log(`      args: ["${path.join(repoRoot, 'scripts', 'mcp.mjs')}", "--demo"]`);
  console.log('  · 终端自检：');
  console.log('      node scripts/mcp.mjs --demo --check');
  console.log(
    '  · 外部 Agent：先加载 StudyDesk 随附的 video-notes 技能，再按 docs/连接Agent.md 的流程调用。'
  );
} catch (error) {
  console.error(`[demo:pack] 失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
