import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  clampOcrTimeoutMs,
  createLocalOcrProvider,
  DEFAULT_OCR_TIMEOUT_MS,
  MAX_OCR_STDOUT_BYTES,
  MAX_OCR_TIMEOUT_MS,
  MIN_OCR_TIMEOUT_MS,
  OCR_ADVISORY
} from '../../src/entities/vpm/localOcr';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BUILD_SCRIPT = path.join(REPO_ROOT, 'scripts', 'build-ocr-helper.mjs');
const RESOURCES_HELPER = path.join(REPO_ROOT, 'resources', 'ocr-macos');
const HAS_MACOS_VISION = process.platform === 'darwin' && fs.existsSync('/usr/bin/swiftc');

const TINY_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64'
);

const IMAGE_GENERATOR_SWIFT = `import Foundation
import CoreGraphics
import CoreText
import ImageIO

let args = CommandLine.arguments
guard args.count >= 3 else { exit(2) }
let outputPath = args[1]
let text = args[2]
let width = 1000
let height = 360

guard let colorSpace = CGColorSpace(name: CGColorSpace.sRGB),
      let context = CGContext(
        data: nil,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: 0,
        space: colorSpace,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
      ) else { exit(3) }
context.setFillColor(CGColor(red: 1, green: 1, blue: 1, alpha: 1))
context.fill(CGRect(x: 0, y: 0, width: width, height: height))
if !text.isEmpty {
    let font = CTFontCreateWithName("Helvetica-Bold" as CFString, 96, nil)
    let attributes: [NSAttributedString.Key: Any] = [
        NSAttributedString.Key(kCTFontAttributeName as String): font,
        NSAttributedString.Key(kCTForegroundColorAttributeName as String): CGColor(red: 0, green: 0, blue: 0, alpha: 1)
    ]
    let attributed = NSAttributedString(string: text, attributes: attributes)
    let line = CTLineCreateWithAttributedString(attributed)
    let bounds = CTLineGetBoundsWithOptions(line, .useGlyphPathBounds)
    let x = (CGFloat(width) - bounds.width) / 2 - bounds.origin.x
    let y = (CGFloat(height) - bounds.height) / 2 - bounds.origin.y
    context.textPosition = CGPoint(x: x, y: y)
    CTLineDraw(line, context)
}
guard let image = context.makeImage() else { exit(4) }
let url = URL(fileURLWithPath: outputPath) as CFURL
guard let destination = CGImageDestinationCreateWithURL(url, "public.png" as CFString, 1, nil) else { exit(5) }
CGImageDestinationAddImage(destination, image, nil)
guard CGImageDestinationFinalize(destination) else { exit(6) }
`;

let tmp: string;

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-local-ocr-'));
});

afterEach(() => {
  fs.rmSync(tmp, { recursive: true, force: true });
});

function makeImage(name: string): string {
  const file = path.join(tmp, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, TINY_PNG);
  return file;
}

function makeExecutable(file: string, contents: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents, 'utf8');
  fs.chmodSync(file, 0o755);
  return file;
}

function makeFakeCli(name: string, scriptBody: string): string {
  const scriptPath = path.join(tmp, `${name}.mjs`);
  fs.writeFileSync(scriptPath, scriptBody, 'utf8');
  const wrapperPath = path.join(tmp, name);
  fs.writeFileSync(
    wrapperPath,
    `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(scriptPath)} "$@"\n`,
    'utf8'
  );
  fs.chmodSync(wrapperPath, 0o755);
  return wrapperPath;
}

function successJson(
  payload: Record<string, unknown>,
  prefix = '',
  suffix = '',
  exitCode = 0
): string {
  return [
    `const payload = ${JSON.stringify(payload)};`,
    prefix ? `process.stdout.write(${JSON.stringify(prefix)});` : '',
    'process.stdout.write(JSON.stringify(payload));',
    suffix ? `process.stdout.write(${JSON.stringify(suffix)});` : '',
    `process.exit(${exitCode});`
  ]
    .filter((line) => line.length > 0)
    .join('\n');
}

describe('LocalOcrProvider discovery and validation', () => {
  it('returns configured:false with advisory and a clear reason when no local binary exists', async () => {
    const missing = path.join(tmp, 'missing-ocr');
    const provider = createLocalOcrProvider({
      appRoot: tmp,
      resourcesPath: path.join(tmp, 'no-resources'),
      binaryPath: missing,
      env: {},
      platform: 'linux'
    });

    const status = provider.status();
    expect(status.available).toBe(false);
    expect(status.configured).toBe(false);
    expect(status.provider).toBe('none');
    expect(status.engine).toBe('none');
    expect(status.binaryPath).toBeNull();
    expect(status.reason).toBeTruthy();
    expect(status.reason).toContain(missing);

    const result = await provider.recognizeFile(makeImage('page.png'));
    expect(result.configured).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.provider).toBe('none');
    expect(result.engine).toBe('none');
    expect(result.model).toBeNull();
    expect(result.text).toBe('');
    expect(result.lines).toEqual([]);
    expect(result.size).toBeNull();
    expect(result.elapsed_ms).toBe(0);
    expect(result.advisory).toBe(OCR_ADVISORY);
    expect(result.reason).toBeTruthy();
    expect(result.reason).toContain(missing);
  });

  it('reports unconfigured when no resources candidate exists', async () => {
    const provider = createLocalOcrProvider({
      appRoot: path.join(tmp, 'app'),
      resourcesPath: path.join(tmp, 'no-resources'),
      env: {},
      platform: 'darwin'
    });

    const status = provider.status();
    expect(status.configured).toBe(false);
    expect(status.available).toBe(false);
    expect(status.reason).toContain('未找到本地 OCR');

    const result = await provider.recognizeFile(makeImage('page.png'));
    expect(result.configured).toBe(false);
    expect(result.ok).toBe(false);
    expect(result.provider).toBe('none');
    expect(result.advisory).toBe(OCR_ADVISORY);
  });

  it('reports unconfigured when STUDYDESK_OCR_BIN points to a missing executable', async () => {
    const missing = path.join(tmp, 'env-missing-ocr');
    const provider = createLocalOcrProvider({
      appRoot: path.join(tmp, 'app'),
      resourcesPath: path.join(tmp, 'no-resources'),
      env: { STUDYDESK_OCR_BIN: missing },
      platform: 'darwin'
    });

    const status = provider.status();
    expect(status.configured).toBe(false);
    expect(status.engine).toBe('none');
    expect(status.reason).toContain('STUDYDESK_OCR_BIN');

    const result = await provider.recognizeFile(makeImage('page.png'));
    expect(result.configured).toBe(false);
    expect(result.provider).toBe('none');
    expect(result.reason).toContain('STUDYDESK_OCR_BIN');
  });

  it('fails on a missing image path without spawning the helper', async () => {
    const marker = path.join(tmp, 'spawned.marker');
    const fake = makeFakeCli(
      'marker-ocr',
      `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(marker)}, 'spawned');
process.stdout.write(JSON.stringify({ ok: true, text: 'should not run', lines: [] }));
`
    );
    const provider = createLocalOcrProvider({ binaryPath: fake, env: {} });

    const result = await provider.recognizeFile(path.join(tmp, 'missing.png'));
    expect(result.configured).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.provider).toBe('local');
    expect(result.engine).toBe('custom-cli');
    expect(result.reason).toContain('不存在');
    expect(result.advisory).toBe(OCR_ADVISORY);
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('rejects a directory image path without spawning the helper', async () => {
    const marker = path.join(tmp, 'spawned-dir.marker');
    const fake = makeFakeCli(
      'marker-dir-ocr',
      `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(marker)}, 'spawned');
process.stdout.write(JSON.stringify({ ok: true, text: 'should not run', lines: [] }));
`
    );
    const directory = path.join(tmp, 'frames');
    fs.mkdirSync(directory);
    const provider = createLocalOcrProvider({ binaryPath: fake, env: {} });

    const result = await provider.recognizeFile(directory);
    expect(result.configured).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('不是常规文件');
    expect(fs.existsSync(marker)).toBe(false);
  });

  it('discovers resources/ocr-macos under appRoot and classifies it as macos-vision', () => {
    const appRoot = path.join(tmp, 'app');
    const helper = path.join(appRoot, 'resources', 'ocr-macos');
    makeExecutable(helper, '#!/bin/sh\nexit 0\n');
    const provider = createLocalOcrProvider({ appRoot, env: {}, platform: 'darwin' });

    expect(provider.status()).toEqual({
      available: true,
      configured: true,
      provider: 'local',
      engine: 'macos-vision',
      binaryPath: path.resolve(helper)
    });
  });

  it('discovers a packaged helper under process.resourcesPath', () => {
    const resourcesPath = path.join(tmp, 'Contents', 'Resources');
    const helper = path.join(resourcesPath, 'app', 'resources', 'ocr-macos');
    makeExecutable(helper, '#!/bin/sh\nexit 0\n');
    const provider = createLocalOcrProvider({
      appRoot: path.join(tmp, 'no-app-payload'),
      resourcesPath,
      env: {},
      platform: 'darwin'
    });

    const status = provider.status();
    expect(status.configured).toBe(true);
    expect(status.engine).toBe('macos-vision');
    expect(status.binaryPath).toBe(path.resolve(helper));
  });

  it('honors STUDYDESK_OCR_BIN as a custom CLI when no explicit binaryPath is given', async () => {
    const fake = makeFakeCli(
      'custom-ocr',
      successJson({
        ok: true,
        engine: 'custom-cli',
        model: 'fake-v1',
        text: 'hello world',
        lines: [{ text: 'hello world', confidence: 0.91, box: [0.1, 0.2, 0.3, 0.05] }],
        width: 64,
        height: 32,
        elapsed_ms: 7
      })
    );
    const provider = createLocalOcrProvider({
      appRoot: path.join(tmp, 'empty-app'),
      resourcesPath: path.join(tmp, 'no-resources'),
      env: { STUDYDESK_OCR_BIN: fake },
      platform: 'darwin'
    });

    const status = provider.status();
    expect(status.configured).toBe(true);
    expect(status.provider).toBe('local');
    expect(status.engine).toBe('custom-cli');
    expect(status.binaryPath).toBe(path.resolve(fake));

    const result = await provider.recognizeFile(makeImage('page.png'));
    expect(result.configured).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.engine).toBe('custom-cli');
    expect(result.model).toBe('fake-v1');
    expect(result.text).toBe('hello world');
    expect(result.size).toEqual({ width: 64, height: 32 });
  });

  it('prefers an explicit binaryPath over STUDYDESK_OCR_BIN', () => {
    const explicit = makeFakeCli('explicit-ocr', 'process.exit(0);');
    const fromEnv = makeFakeCli('env-ocr', 'process.exit(0);');
    const provider = createLocalOcrProvider({
      binaryPath: explicit,
      env: { STUDYDESK_OCR_BIN: fromEnv }
    });

    expect(provider.status().binaryPath).toBe(path.resolve(explicit));
  });

  it('clamps OCR timeout to [1s, 60s] with a 20s default', () => {
    expect(DEFAULT_OCR_TIMEOUT_MS).toBe(20_000);
    expect(MIN_OCR_TIMEOUT_MS).toBe(1_000);
    expect(MAX_OCR_TIMEOUT_MS).toBe(60_000);
    expect(clampOcrTimeoutMs(undefined)).toBe(DEFAULT_OCR_TIMEOUT_MS);
    expect(clampOcrTimeoutMs(Number.NaN)).toBe(DEFAULT_OCR_TIMEOUT_MS);
    expect(clampOcrTimeoutMs(10)).toBe(MIN_OCR_TIMEOUT_MS);
    expect(clampOcrTimeoutMs(99_999)).toBe(MAX_OCR_TIMEOUT_MS);
    expect(clampOcrTimeoutMs(5_432.9)).toBe(5_432);
  });
});

describe('LocalOcrProvider process handling with a fake CLI', () => {
  it('parses noisy stdout into a normalized OcrFrameResult', async () => {
    const fake = makeFakeCli(
      'noisy-ocr',
      successJson(
        {
          ok: true,
          engine: 'macos-vision',
          model: 'VNRecognizeTextRequest-accurate',
          text: 'line1\nline2',
          lines: [
            { text: 'line1', confidence: 0.98, box: [0.1, 0.2, 0.5, 0.08] },
            { text: 'line2', confidence: 0.87, box: [0.12, 0.31, 0.4, 0.07] }
          ],
          width: 1280,
          height: 720,
          elapsed_ms: 142
        },
        'noise before json\n',
        '\ntrailing log line {"not":"the result"}\n'
      )
    );
    const provider = createLocalOcrProvider({ binaryPath: fake, env: {} });

    const result = await provider.recognizeFile(makeImage('frame.png'));
    expect(result).toEqual({
      configured: true,
      ok: true,
      provider: 'local',
      engine: 'macos-vision',
      model: 'VNRecognizeTextRequest-accurate',
      text: 'line1\nline2',
      lines: [
        { text: 'line1', confidence: 0.98, box: [0.1, 0.2, 0.5, 0.08] },
        { text: 'line2', confidence: 0.87, box: [0.12, 0.31, 0.4, 0.07] }
      ],
      size: { width: 1280, height: 720 },
      elapsed_ms: 142,
      advisory: OCR_ADVISORY
    });
  });

  it('filters malformed lines and clamps boxes and confidence to [0, 1]', async () => {
    const fake = makeFakeCli(
      'sanitize-ocr',
      successJson({
        ok: true,
        lines: [
          { text: 'keep', confidence: 1.5, box: [1.2, -0.1, 0.5, 0.25] },
          { text: 'bad box', confidence: 0.9, box: [0.1, 0.2, 0.3] },
          { text: 'bad confidence', confidence: 'high', box: [0.1, 0.2, 0.3, 0.4] },
          { text: 42, confidence: 0.9, box: [0.1, 0.2, 0.3, 0.4] },
          null
        ],
        width: -4,
        height: 10
      })
    );
    const provider = createLocalOcrProvider({ binaryPath: fake, env: {} });

    const result = await provider.recognizeFile(makeImage('frame.png'));
    expect(result.ok).toBe(true);
    expect(result.lines).toEqual([{ text: 'keep', confidence: 1, box: [1, 0, 0.5, 0.25] }]);
    expect(result.text).toBe('keep');
    expect(result.size).toBeNull();
    expect(result.engine).toBe('custom-cli');
    expect(result.model).toBeNull();
    expect(result.elapsed_ms).toBeGreaterThanOrEqual(0);
  });

  it('forwards --fast and --langs to the helper CLI', async () => {
    const argsFile = path.join(tmp, 'args.json');
    const fake = makeFakeCli(
      'args-ocr',
      `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));
process.stdout.write(JSON.stringify({ ok: true, text: 'ok', lines: [] }));
`
    );
    const provider = createLocalOcrProvider({ binaryPath: fake, env: {} });
    const image = makeImage('frame.png');

    await provider.recognizeFile(image, { fast: true, langs: ['zh-Hans', 'en-US'] });
    expect(JSON.parse(fs.readFileSync(argsFile, 'utf8'))).toEqual([
      image,
      '--fast',
      '--langs',
      'zh-Hans,en-US'
    ]);

    await provider.recognizeFile(image);
    expect(JSON.parse(fs.readFileSync(argsFile, 'utf8'))).toEqual([image]);
  });

  it('serializes concurrent recognizeFile calls FIFO without overlapping execution', async () => {
    const logFile = path.join(tmp, 'queue.log');
    const fake = makeFakeCli(
      'queue-ocr',
      `import fs from 'node:fs';
import path from 'node:path';
const logFile = process.env.FAKE_OCR_LOG;
const id = path.basename(process.argv[2]);
fs.appendFileSync(logFile, 'START ' + id + ' ' + Date.now() + '\\n');
setTimeout(() => {
  fs.appendFileSync(logFile, 'END ' + id + ' ' + Date.now() + '\\n');
  process.stdout.write(JSON.stringify({ ok: true, text: id, lines: [], width: 2, height: 2, elapsed_ms: 1 }));
}, 120);
`
    );
    const provider = createLocalOcrProvider({
      binaryPath: fake,
      env: { ...process.env, FAKE_OCR_LOG: logFile }
    });
    const first = makeImage('a.png');
    const second = makeImage('b.png');

    const [firstResult, secondResult] = await Promise.all([
      provider.recognizeFile(first),
      provider.recognizeFile(second)
    ]);
    expect(firstResult.ok).toBe(true);
    expect(secondResult.ok).toBe(true);
    expect(firstResult.text).toBe('a.png');
    expect(secondResult.text).toBe('b.png');

    const events = fs
      .readFileSync(logFile, 'utf8')
      .trim()
      .split('\n')
      .map((line) => {
        const [event, id, stamp] = line.split(' ');
        return { event, id, stamp: Number(stamp) };
      });
    expect(events.map((entry) => `${entry.event}:${entry.id}`)).toEqual([
      'START:a.png',
      'END:a.png',
      'START:b.png',
      'END:b.png'
    ]);
    const [startA, endA, startB, endB] = events;
    if (!startA || !endA || !startB || !endB) throw new Error('missing queue log events');
    expect(endA.stamp).toBeLessThanOrEqual(startB.stamp);
    expect(endB.stamp).toBeGreaterThanOrEqual(startB.stamp);
  });

  it('enforces the hard timeout, escalates to SIGKILL, and resolves cleanly', async () => {
    const pidFile = path.join(tmp, 'stuck.pid');
    const fake = makeFakeCli(
      'stuck-ocr',
      `import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
process.on('SIGTERM', () => {});
setInterval(() => {}, 1000);
`
    );
    const provider = createLocalOcrProvider({
      binaryPath: fake,
      env: { ...process.env, FAKE_OCR_PID_FILE: pidFile }
    });

    const started = Date.now();
    const result = await provider.recognizeFile(makeImage('frame.png'), { timeoutMs: 1500 });
    const elapsed = Date.now() - started;
    expect(result.configured).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.provider).toBe('local');
    expect(result.reason).toContain('OCR 超时');
    expect(result.advisory).toBe(OCR_ADVISORY);
    expect(elapsed).toBeGreaterThanOrEqual(1400);
    expect(elapsed).toBeLessThan(8000);

    expect(fs.existsSync(pidFile)).toBe(true);
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    expect(Number.isInteger(pid) && pid > 0).toBe(true);
    let alive = true;
    try {
      const deadline = Date.now() + 2000;
      while (Date.now() < deadline) {
        try {
          process.kill(pid, 0);
        } catch {
          alive = false;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
      expect(alive).toBe(false);
    } finally {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
  }, 20_000);

  it('returns ok:false for malformed stdout without throwing', async () => {
    const fake = makeFakeCli('garbage-ocr', `process.stdout.write('not json at all\\n');`);
    const provider = createLocalOcrProvider({ binaryPath: fake, env: {} });

    const result = await provider.recognizeFile(makeImage('frame.png'));
    expect(result.configured).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.provider).toBe('local');
    expect(result.reason).toContain('JSON');
    expect(result.advisory).toBe(OCR_ADVISORY);
  });

  it('rejects JSON output that is missing the ok field', async () => {
    const fake = makeFakeCli(
      'no-ok-ocr',
      `process.stdout.write(JSON.stringify({ text: 'hello', lines: [] }));`
    );
    const provider = createLocalOcrProvider({ binaryPath: fake, env: {} });

    const result = await provider.recognizeFile(makeImage('frame.png'));
    expect(result.configured).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('ok');
  });

  it('uses structured error JSON from a non-zero exit as the failure reason', async () => {
    const fake = makeFakeCli(
      'error-ocr',
      successJson({ ok: false, error: 'cannot decode image: fixture' }, '', '', 1)
    );
    const provider = createLocalOcrProvider({ binaryPath: fake, env: {} });

    const result = await provider.recognizeFile(makeImage('frame.png'));
    expect(result.configured).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('cannot decode image: fixture');
  });

  it('resolves cleanly when the helper executable cannot be spawned', async () => {
    const broken = makeExecutable(
      path.join(tmp, 'broken-ocr'),
      '#!/nonexistent/interpreter-for-ocr-test\n'
    );
    const provider = createLocalOcrProvider({ binaryPath: broken, env: {} });

    const result = await provider.recognizeFile(makeImage('frame.png'));
    expect(result.configured).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.reason).toBeTruthy();
  });

  it('caps oversized stdout at 2 MiB and reports a clean failure', async () => {
    const fake = makeFakeCli(
      'huge-ocr',
      `const big = 'x'.repeat(${MAX_OCR_STDOUT_BYTES + 4096});
process.stdout.write(JSON.stringify({ ok: true, text: big, lines: [] }));
`
    );
    const provider = createLocalOcrProvider({ binaryPath: fake, env: {} });

    const result = await provider.recognizeFile(makeImage('frame.png'), { timeoutMs: 10_000 });
    expect(result.configured).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.reason).toContain('2 MiB');
  }, 20_000);
});

describe.skipIf(!HAS_MACOS_VISION)('macOS Vision OCR helper (real)', () => {
  let visionTmp: string;
  let helperPath: string;
  let textImage: string;
  let blankImage: string;
  let brokenImage: string;
  let buildStdout = '';

  beforeAll(() => {
    if (!HAS_MACOS_VISION) return;
    visionTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-vision-ocr-'));
    helperPath = path.join(visionTmp, 'ocr-macos');

    const build = spawnSync(process.execPath, [BUILD_SCRIPT], {
      cwd: REPO_ROOT,
      env: { ...process.env, STUDYDESK_OCR_OUTPUT: helperPath },
      encoding: 'utf8',
      timeout: 150_000
    });
    if (build.status !== 0 || !fs.existsSync(helperPath)) {
      throw new Error(`failed to build Vision OCR helper:\n${build.stdout}\n${build.stderr}`);
    }
    buildStdout = String(build.stdout ?? '');

    const generatorSource = path.join(visionTmp, 'make-image.swift');
    const generatorBin = path.join(visionTmp, 'make-image');
    fs.writeFileSync(generatorSource, IMAGE_GENERATOR_SWIFT, 'utf8');
    const generatorCompile = spawnSync(
      '/usr/bin/swiftc',
      ['-O', generatorSource, '-o', generatorBin],
      { encoding: 'utf8', timeout: 150_000 }
    );
    if (generatorCompile.status !== 0) {
      throw new Error(
        `failed to compile image generator:\n${generatorCompile.stdout}\n${generatorCompile.stderr}`
      );
    }

    textImage = path.join(visionTmp, 'text.png');
    blankImage = path.join(visionTmp, 'blank.png');
    brokenImage = path.join(visionTmp, 'broken.png');
    for (const [output, text] of [
      [textImage, 'STUDY DESK 2026'],
      [blankImage, '']
    ] as const) {
      const generated = spawnSync(generatorBin, [output, text], {
        encoding: 'utf8',
        timeout: 30_000
      });
      if (generated.status !== 0 || !fs.existsSync(output)) {
        throw new Error(
          `failed to generate image ${output}: ${generated.stdout}${generated.stderr}`
        );
      }
    }
    fs.writeFileSync(brokenImage, 'this is not a png', 'utf8');
  }, 300_000);

  afterAll(() => {
    if (visionTmp) fs.rmSync(visionTmp, { recursive: true, force: true });
  });

  it('recognizes rendered English + digits and returns normalized boxes', async () => {
    const provider = createLocalOcrProvider({ binaryPath: helperPath });
    expect(provider.status()).toMatchObject({
      available: true,
      configured: true,
      provider: 'local',
      engine: 'macos-vision'
    });

    const result = await provider.recognizeFile(textImage, { timeoutMs: 60_000 });
    expect(result.configured).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.provider).toBe('local');
    expect(result.engine).toBe('macos-vision');
    expect(result.model).toBe('VNRecognizeTextRequest-accurate');
    expect(result.advisory).toBe(OCR_ADVISORY);
    expect(result.text.toUpperCase()).toContain('STUDY');
    expect(result.text.toUpperCase()).toContain('2026');
    expect(result.lines.length).toBeGreaterThan(0);
    expect(result.size).toEqual({ width: 1000, height: 360 });
    expect(result.elapsed_ms).toBeGreaterThanOrEqual(0);
    for (const line of result.lines) {
      expect(line.text.length).toBeGreaterThan(0);
      expect(line.confidence).toBeGreaterThanOrEqual(0);
      expect(line.confidence).toBeLessThanOrEqual(1);
      expect(line.box).toHaveLength(4);
      for (const value of line.box) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(1);
      }
    }
    const ys = result.lines.map((line) => line.box[1]);
    expect([...ys].sort((left, right) => left - right)).toEqual(ys);
    expect(buildStdout).toContain(helperPath);
    expect(buildStdout).not.toContain(path.relative(REPO_ROOT, RESOURCES_HELPER));
  }, 120_000);

  it('returns ok:true with empty text and lines for a blank image', async () => {
    const provider = createLocalOcrProvider({ binaryPath: helperPath });
    const result = await provider.recognizeFile(blankImage, { timeoutMs: 60_000 });
    expect(result.configured).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.engine).toBe('macos-vision');
    expect(result.text).toBe('');
    expect(result.lines).toEqual([]);
    expect(result.size).toEqual({ width: 1000, height: 360 });
  }, 120_000);

  it('reports the fast model when --fast is requested', async () => {
    const provider = createLocalOcrProvider({ binaryPath: helperPath });
    const result = await provider.recognizeFile(textImage, { fast: true, timeoutMs: 60_000 });
    expect(result.configured).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.engine).toBe('macos-vision');
    expect(result.model).toBe('VNRecognizeTextRequest-fast');
  }, 120_000);

  it('reports a structured error for an unreadable image file', async () => {
    const provider = createLocalOcrProvider({ binaryPath: helperPath });
    const result = await provider.recognizeFile(brokenImage, { timeoutMs: 30_000 });
    expect(result.configured).toBe(true);
    expect(result.ok).toBe(false);
    expect(result.provider).toBe('local');
    expect(result.engine).toBe('macos-vision');
    expect(result.reason).toBeTruthy();
    expect(result.advisory).toBe(OCR_ADVISORY);
  }, 60_000);
});
