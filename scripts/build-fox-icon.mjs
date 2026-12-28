#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { PNG } from 'pngjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SVG_PATH = path.join(ROOT, 'resources', 'icons', 'studydesk-fox.svg');
const ICNS_PATH = path.join(ROOT, 'resources', 'icons', 'StudyDesk.icns');
const TIMEOUT_MS = 45_000;
const ICON_SIZE = 1024;

const ICONSET_ENTRIES = [
  ['icon_16x16.png', 16],
  ['icon_16x16@2x.png', 32],
  ['icon_32x32.png', 32],
  ['icon_32x32@2x.png', 64],
  ['icon_128x128.png', 128],
  ['icon_128x128@2x.png', 256],
  ['icon_256x256.png', 256],
  ['icon_256x256@2x.png', 512],
  ['icon_512x512.png', 512],
  ['icon_512x512@2x.png', 1024]
];

function log(message) {
  console.log(`[icon:mac] ${message}`);
}

function run(command, args, { allowFailure = false } = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: TIMEOUT_MS,
    maxBuffer: 8 * 1024 * 1024
  });
  if (result.error) {
    if (allowFailure) return result;
    throw new Error(`${command} 无法执行：${result.error.message}`);
  }
  if (result.status !== 0) {
    if (allowFailure) return result;
    const detail = `${result.stdout ?? ''}${result.stderr ?? ''}`.trim().slice(0, 800);
    throw new Error(`${command} 退出码 ${result.status}${detail ? `：${detail}` : ''}`);
  }
  return result;
}

function closeTo(value, expected, tolerance = 10) {
  return Math.abs(value - expected) <= tolerance;
}

function verifyRaster(pngPath, { requireTransparentCorners }) {
  const png = PNG.sync.read(fs.readFileSync(pngPath));
  if (png.width !== ICON_SIZE || png.height !== ICON_SIZE) {
    throw new Error(`PNG 尺寸应为 ${ICON_SIZE}x${ICON_SIZE}，实际为 ${png.width}x${png.height}`);
  }
  let opaque = 0;
  let transparent = 0;
  let green = 0;
  let cream = 0;
  for (let offset = 0; offset < png.data.length; offset += 4) {
    const red = png.data[offset] ?? 0;
    const greenChannel = png.data[offset + 1] ?? 0;
    const blue = png.data[offset + 2] ?? 0;
    const alpha = png.data[offset + 3] ?? 0;
    if (alpha > 0) opaque += 1;
    else transparent += 1;
    if (alpha > 200 && closeTo(red, 31) && closeTo(greenChannel, 111) && closeTo(blue, 92)) {
      green += 1;
    }
    if (alpha > 200 && closeTo(red, 250) && closeTo(greenChannel, 246) && closeTo(blue, 239)) {
      cream += 1;
    }
  }
  const total = png.width * png.height;
  const centerOffset = ((png.height / 2) * png.width + png.width / 2) * 4;
  const centerAlpha = png.data[centerOffset + 3] ?? 0;
  if (opaque < total * 0.5) {
    throw new Error('PNG 内容为空或透明损坏（不透明像素不足）');
  }
  if (green < total * 0.2 || cream < total * 0.02 || centerAlpha < 200) {
    throw new Error('PNG 像素与 Origami Fox 配色不符（可能渲染失败）');
  }
  if (requireTransparentCorners && transparent < total * 0.005) {
    throw new Error('PNG 圆角外应保持透明，当前没有透明像素');
  }
  return { opaque, transparent, green, cream };
}

function rasterizeSvg(svgPath, pngPath) {
  if (!fs.existsSync('/usr/bin/sips')) return false;
  const result = run('/usr/bin/sips', ['-s', 'format', 'png', svgPath, '--out', pngPath], {
    allowFailure: true
  });
  if (result.status !== 0 || !fs.existsSync(pngPath)) return false;
  try {
    verifyRaster(pngPath, { requireTransparentCorners: true });
    return true;
  } catch (error) {
    log(`sips 渲染校验失败，尝试 qlmanage：${error instanceof Error ? error.message : error}`);
    return false;
  }
}

function rasterizeWithQuickLook(svgPath, pngPath) {
  if (!fs.existsSync('/usr/bin/qlmanage')) return false;
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-ql-'));
  try {
    const result = run(
      '/usr/bin/qlmanage',
      ['-t', '-s', String(ICON_SIZE), '-o', outDir, svgPath],
      {
        allowFailure: true
      }
    );
    const produced = path.join(outDir, `${path.basename(svgPath)}.png`);
    if (result.status !== 0 || !fs.existsSync(produced)) return false;
    fs.copyFileSync(produced, pngPath);
    verifyRaster(pngPath, { requireTransparentCorners: false });
    return true;
  } catch (error) {
    log(`qlmanage 渲染校验失败：${error instanceof Error ? error.message : error}`);
    return false;
  } finally {
    fs.rmSync(outDir, { recursive: true, force: true });
  }
}

function main() {
  if (process.platform !== 'darwin') {
    throw new Error('icon:mac 仅支持 macOS（需要本地 sips / iconutil）');
  }
  if (!fs.existsSync(SVG_PATH)) {
    throw new Error(`找不到图标源文件：${SVG_PATH}`);
  }
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-fox-'));
  try {
    const masterPng = path.join(tempDir, 'studydesk-fox-1024.png');
    const rendered =
      rasterizeSvg(SVG_PATH, masterPng) || rasterizeWithQuickLook(SVG_PATH, masterPng);
    if (!rendered) {
      throw new Error('无法把 SVG 渲染为 1024x1024 PNG（sips 与 qlmanage 均失败）');
    }
    const stats = verifyRaster(masterPng, { requireTransparentCorners: false });
    log(
      `rendered 1024x1024 PNG (opaque=${stats.opaque}, transparent=${stats.transparent}, green=${stats.green}, cream=${stats.cream})`
    );

    const iconsetDir = path.join(tempDir, 'StudyDesk.iconset');
    fs.mkdirSync(iconsetDir, { recursive: true });
    for (const [name, size] of ICONSET_ENTRIES) {
      const target = path.join(iconsetDir, name);
      if (size === ICON_SIZE) {
        fs.copyFileSync(masterPng, target);
      } else {
        run('/usr/bin/sips', ['-z', String(size), String(size), masterPng, '--out', target]);
      }
      if (!fs.existsSync(target) || fs.statSync(target).size === 0) {
        throw new Error(`iconset 生成失败：${name}`);
      }
    }
    log(`generated ${ICONSET_ENTRIES.length} iconset sizes`);

    fs.mkdirSync(path.dirname(ICNS_PATH), { recursive: true });
    run('/usr/bin/iconutil', ['-c', 'icns', iconsetDir, '-o', ICNS_PATH]);
    if (!fs.existsSync(ICNS_PATH)) throw new Error('iconutil 没有生成 StudyDesk.icns');
    const icns = fs.readFileSync(ICNS_PATH);
    if (icns.length < 1024 || icns.subarray(0, 4).toString('ascii') !== 'icns') {
      throw new Error('生成的 StudyDesk.icns 文件头无效');
    }
    log(`wrote ${path.relative(ROOT, ICNS_PATH)} (${(icns.length / 1024).toFixed(1)} KB)`);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(`[icon:mac] 失败：${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
