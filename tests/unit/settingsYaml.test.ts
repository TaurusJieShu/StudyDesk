import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  courseSessionDirFor,
  legacyJsonSettingsPath,
  loadSettings,
  resolveSettingsPath,
  sanitizeSettings,
  saveSettings,
  settingsPath,
  toPublicSettings,
  toSettingsSummary
} from '../../src/main/settingsStore';
import { parseSettingsYaml, serializeSettingsYaml } from '../../src/main/settingsYaml';
import { DEFAULT_STUDYDESK_SETTINGS, type StudyDeskSettings } from '../../src/shared/settings';

const HEADER = [
  '# StudyDesk user configuration (auto-synced with in-app Settings)',
  '# File permissions are restricted to 0600 when API keys are saved.',
  "# Browser login cookies are NEVER stored here; they remain in Chromium's native persist:course partition."
];

function cloneSettings(): StudyDeskSettings {
  return JSON.parse(JSON.stringify(DEFAULT_STUDYDESK_SETTINGS)) as StudyDeskSettings;
}

function fileMode(file: string): string {
  return (fs.statSync(file).mode & 0o777).toString(8);
}

let tmpRoot: string;

function virtualUserDataDir(name: string): string {
  const root = path.parse(os.tmpdir()).root;
  return path.join(root, 'studydesk-virtual-userdata', path.basename(tmpRoot), name);
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'studydesk-settings-yaml-unit-'));
  vi.stubEnv('STUDYDESK_CONFIG_DIR', path.join(tmpRoot, 'isolated-config'));
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe('settingsYaml serializer', () => {
  it('writes the documented header and clean nested YAML with quoting and array formatting', () => {
    const settings = cloneSettings();
    const asrKey = 'sk-proj_123:abc#456:abc#456';
    settings.asr.mode = 'offline';
    settings.asr.provider = 'openai-api';
    settings.asr.customTerms = ['二叉树', '中序遍历', 'a # b', "it's", 'true'];
    settings.asr.openai = {
      enabled: true,
      baseUrl: 'http://127.0.0.1:8080/v1',
      apiKey: asrKey,
      model: 'whisper-1'
    };
    settings.distill.autoStartOnPlay = true;
    settings.embedding.dimensions = 3072;

    const yaml = serializeSettingsYaml(settings);
    const lines = yaml.split('\n');
    expect(lines.slice(0, 3)).toEqual(HEADER);
    expect(lines[3]).toBe('');
    expect(yaml.endsWith('\n')).toBe(true);
    expect(yaml).toContain(
      [
        'asr:',
        '  mode: offline',
        '  provider: openai-api',
        '  customTerms:',
        '    - "二叉树"',
        '    - "中序遍历"',
        '    - "a # b"',
        '    - "it\'s"',
        '    - "true"',
        '  openai:'
      ].join('\n')
    );
    expect(yaml).toContain('    baseUrl: "http://127.0.0.1:8080/v1"');
    expect(yaml).toContain(`    apiKey: ${JSON.stringify(asrKey)}`);
    expect(yaml).toContain('    model: whisper-1');
    expect(yaml).toContain('  autoStartOnPlay: true');
    expect(yaml).toContain('  dimensions: 3072');
    expect(yaml).toContain('  brandLogo: fox');
  });

  it('formats empty arrays and empty strings compactly', () => {
    const settings = cloneSettings();
    const yaml = serializeSettingsYaml(settings);
    expect(yaml).toContain('  customTerms: []');
    expect(yaml).toContain('    apiKey: ""');
    expect(yaml).not.toContain('- "');
    const parsed = sanitizeSettings(parseSettingsYaml(yaml));
    expect(parsed).toEqual(settings);
  });

  it('round-trips Chinese terms, URLs with ports, special API keys and autoStartOnPlay', () => {
    const settings = cloneSettings();
    const asrKey = 'sk-proj_123:abc#456:abc#456';
    settings.asr.provider = 'openai-api';
    settings.asr.customTerms = [
      '二叉树',
      '中序遍历',
      '动态规划',
      'C++ 模板',
      'tag #1',
      "teacher's term"
    ];
    settings.asr.openai = {
      enabled: true,
      baseUrl: 'http://127.0.0.1:8080/v1',
      apiKey: asrKey,
      model: 'whisper-1'
    };
    settings.distill.autoStartOnPlay = true;
    settings.distill.captureAudio = false;
    settings.llm = {
      enabled: true,
      baseUrl: 'https://dashscope.aliyuncs.com:443/compatible-mode/v1',
      apiKey: 'sk-llm-"quoted"-key\\with\\slash',
      model: 'qwen-plus'
    };
    settings.embedding = {
      enabled: true,
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-embed:with#chars',
      model: 'text-embedding-3-large',
      dimensions: 3072
    };
    settings.appearance = { brandLogo: 'bear', defaultSplitOrientation: 'vertical' };

    const yaml = serializeSettingsYaml(settings);
    const roundTripped = sanitizeSettings(parseSettingsYaml(yaml));

    expect(roundTripped).toEqual(settings);
    expect(roundTripped.distill.autoStartOnPlay).toBe(true);
    expect(roundTripped.embedding.dimensions).toBe(3072);
    expect(roundTripped.asr.customTerms).toEqual(settings.asr.customTerms);
    expect(roundTripped.asr.openai.apiKey).toBe(asrKey);
    expect(roundTripped.llm.apiKey).toBe('sk-llm-"quoted"-key\\with\\slash');
    expect(yaml).toContain(`    apiKey: ${JSON.stringify(asrKey)}`);
    expect(yaml).toContain('  autoStartOnPlay: true');
    expect(yaml).toContain('  dimensions: 3072');
  });

  it('quotes every tricky scalar and array item losslessly', () => {
    const settings = cloneSettings();
    const trickyStrings = [
      'true',
      'false',
      '123',
      '-42',
      '1.50',
      '1e3',
      'null',
      '~',
      '',
      ' leading',
      'trailing ',
      'a: b',
      'hash # tag',
      '"double"',
      "'single'",
      'line1\nline2',
      'tab\there',
      '-dash',
      '?question',
      '[bracket]',
      '{brace}',
      '*star',
      '&amp',
      '!bang',
      '|pipe',
      '>gt',
      '%percent',
      '@at',
      '`tick`',
      'back\\slash',
      'https://api.openai.com:443/v1'
    ];
    settings.asr.customTerms = trickyStrings;
    settings.llm.model = 'true';
    settings.llm.apiKey = '123';
    settings.llm.baseUrl = 'https://api.example.com:8443/v1';
    settings.embedding.model = '  padded model  ';

    const yaml = serializeSettingsYaml(settings);
    const parsed = parseSettingsYaml(yaml) as {
      asr: { customTerms: string[] };
      llm: { model: unknown; apiKey: unknown; baseUrl: unknown };
      embedding: { model: unknown };
    };

    expect(parsed.asr.customTerms).toEqual(trickyStrings);
    expect(parsed.llm.model).toBe('true');
    expect(parsed.llm.apiKey).toBe('123');
    expect(parsed.llm.baseUrl).toBe('https://api.example.com:8443/v1');
    expect(parsed.embedding.model).toBe('  padded model  ');
    expect(yaml).toContain('model: "true"');
    expect(yaml).toContain('apiKey: "123"');
    expect(yaml).toContain('baseUrl: "https://api.example.com:8443/v1"');
    expect(yaml).toContain('model: "  padded model  "');
    expect(yaml).toContain('    - "true"');
    expect(yaml).toContain('    - "123"');
    expect(yaml).toContain('    - ""');
    expect(yaml).toContain('    - " leading"');
    expect(yaml).toContain('    - "trailing "');
    expect(yaml).toContain('    - "a: b"');
    expect(yaml).toContain('    - "hash # tag"');
    expect(yaml).toContain('    - "line1\\nline2"');
    expect(yaml).toContain('    - "-dash"');
    expect(yaml).toContain('    - "?question"');
    expect(yaml).toContain('    - "[bracket]"');
    expect(yaml).toContain('    - "{brace}"');
    expect(yaml).toContain('    - "*star"');
    expect(yaml).toContain('    - "&amp"');
    expect(yaml).toContain('    - "!bang"');
    expect(yaml).toContain('    - "|pipe"');
    expect(yaml).toContain('    - ">gt"');
    expect(yaml).toContain('    - "%percent"');
    expect(yaml).toContain('    - "@at"');
    expect(yaml).toContain('    - "`tick`"');
  });
});

describe('settingsYaml parser', () => {
  it('parses hand-edited YAML with comments, single quotes, flow arrays and arbitrary indentation', () => {
    const content = [
      '# hand-edited by the user',
      'asr:',
      '    # four-space indentation is accepted',
      '    mode: offline # inline comment after a bare value',
      "    provider: 'macos-speech'",
      '    customTerms:',
      "      - '二叉树'",
      "      - 'it''s a term' # inline comment after an item",
      '      - "double quoted # not a comment"',
      '    openai:',
      '        enabled: true',
      '        baseUrl: http://127.0.0.1:9000/v1 # local server',
      "        apiKey: 'sk-single:test#1'",
      '        model: "model \\"quoted\\" \\\\ okay"',
      'distill:',
      "  defaultDetectionMode: 'interval'",
      '  defaultSensitivity: high',
      '  captureAudio: false',
      '  autoStartOnPlay: true',
      '  autoFinalizeOnLessonSwitch: false',
      'embedding:',
      '  enabled: false',
      '  baseUrl: "https://api.openai.com/v1"',
      '  apiKey: ""',
      '  model: text-embedding-3-small',
      '  dimensions: 3072',
      'appearance:',
      "  brandLogo: 'bear'",
      '  defaultSplitOrientation: vertical'
    ].join('\n');

    const raw = parseSettingsYaml(content);
    expect(raw).toMatchObject({
      asr: {
        mode: 'offline',
        provider: 'macos-speech',
        customTerms: ['二叉树', "it's a term", 'double quoted # not a comment'],
        openai: {
          enabled: true,
          baseUrl: 'http://127.0.0.1:9000/v1',
          apiKey: 'sk-single:test#1',
          model: 'model "quoted" \\ okay'
        }
      },
      distill: {
        defaultDetectionMode: 'interval',
        defaultSensitivity: 'high',
        captureAudio: false,
        autoStartOnPlay: true,
        autoFinalizeOnLessonSwitch: false
      },
      embedding: { dimensions: 3072, apiKey: '' },
      appearance: { brandLogo: 'bear', defaultSplitOrientation: 'vertical' }
    });

    const sanitized = sanitizeSettings(raw);
    expect(sanitized.asr.customTerms).toEqual([
      '二叉树',
      "it's a term",
      'double quoted # not a comment'
    ]);
    expect(sanitized.asr.openai.model).toBe('model "quoted" \\ okay');
    expect(sanitized.distill.autoStartOnPlay).toBe(true);
    expect(sanitized.embedding.dimensions).toBe(3072);
    expect(sanitized.appearance).toEqual({
      brandLogo: 'bear',
      defaultSplitOrientation: 'vertical'
    });
    expect(sanitized.llm).toEqual(DEFAULT_STUDYDESK_SETTINGS.llm);
  });

  it('parses booleans, numbers, null, ~, inline lists and block sequences', () => {
    const raw = parseSettingsYaml(
      [
        'distill:',
        '  captureAudio: TRUE',
        '  autoStartOnPlay: false',
        '  autoFinalizeOnLessonSwitch: ~',
        'embedding:',
        '  dimensions: 3_072',
        '  enabled: null',
        '  apiKey: ""',
        'asr:',
        '  customTerms: []',
        'llm:',
        '  baseUrl: "https://api.openai.com:443/v1"'
      ].join('\n')
    );
    expect(raw.distill).toMatchObject({
      captureAudio: true,
      autoStartOnPlay: false,
      autoFinalizeOnLessonSwitch: null
    });
    expect(raw.embedding).toMatchObject({ dimensions: 3072, enabled: null, apiKey: '' });
    expect(raw.asr).toMatchObject({ customTerms: [] });
    expect(raw.llm).toMatchObject({ baseUrl: 'https://api.openai.com:443/v1' });

    const flow = parseSettingsYaml("asr:\n  customTerms: [二叉树, \"a, b\", 'it''s']\n");
    expect(flow.asr).toMatchObject({ customTerms: ['二叉树', 'a, b', "it's"] });

    const sameIndentList = parseSettingsYaml(
      'asr:\n  customTerms:\n  - "一"\n  - "二"\n  mode: offline\n'
    );
    expect(sameIndentList.asr).toEqual({ customTerms: ['一', '二'], mode: 'offline' });
  });

  it('accepts JSON documents and degrades gracefully on malformed YAML', () => {
    const json = JSON.stringify({
      asr: {
        mode: 'offline',
        provider: 'openai-api',
        customTerms: ['甲乙'],
        openai: {
          enabled: true,
          baseUrl: 'http://127.0.0.1:9000/v1',
          apiKey: 'sk-json:key',
          model: 'whisper-1'
        }
      },
      distill: { autoStartOnPlay: true },
      embedding: { dimensions: 3072 }
    });
    const fromJson = sanitizeSettings(parseSettingsYaml(json));
    expect(fromJson.asr.mode).toBe('offline');
    expect(fromJson.asr.customTerms).toEqual(['甲乙']);
    expect(fromJson.asr.openai.apiKey).toBe('sk-json:key');
    expect(fromJson.distill.autoStartOnPlay).toBe(true);
    expect(fromJson.embedding.dimensions).toBe(3072);

    expect(parseSettingsYaml('')).toEqual({});
    expect(parseSettingsYaml('# only comments\n\n   # indented comment\n')).toEqual({});

    const malformed = [
      'not a mapping line',
      '  orphaned child',
      'asr:',
      '  mode: offline',
      '  broken line without a colon',
      '  provider: macos-speech',
      '  customTerms: [未闭合',
      'ollama:',
      '  model: "unterminated'
    ].join('\n');
    expect(() => parseSettingsYaml(malformed)).not.toThrow();
    const partial = sanitizeSettings(parseSettingsYaml(malformed));
    expect(partial.asr.mode).toBe('offline');
    expect(partial.asr.provider).toBe('macos-speech');
    expect(partial.asr.customTerms).toEqual([]);

    const bomCrlf =
      "\uFEFF# bom comment\r\nasr:\r\n  mode: offline\r\n  provider: 'local-whisper'\r\n";
    expect(sanitizeSettings(parseSettingsYaml(bomCrlf)).asr.mode).toBe('offline');
  });
});

describe('settingsStore path resolution', () => {
  it('honors STUDYDESK_CONFIG_PATH and STUDYDESK_CONFIG_DIR with documented precedence', () => {
    const fakeHome = path.join(tmpRoot, 'home');
    fs.mkdirSync(fakeHome, { recursive: true });
    const fakeUserData = path.join(tmpRoot, 'user-data');
    const explicitPath = path.join(tmpRoot, 'custom', 'my config.yaml');
    const configDir = path.join(tmpRoot, 'explicit-dir');
    fs.mkdirSync(configDir, { recursive: true });

    expect(
      resolveSettingsPath(fakeUserData, {
        env: {
          STUDYDESK_CONFIG_PATH: explicitPath,
          STUDYDESK_CONFIG_DIR: configDir,
          STUDYDESK_USER_DATA: fakeUserData
        },
        homeDir: fakeHome
      })
    ).toBe(explicitPath);

    expect(
      resolveSettingsPath(fakeUserData, {
        env: { STUDYDESK_CONFIG_PATH: '   ', STUDYDESK_CONFIG_DIR: configDir },
        homeDir: fakeHome
      })
    ).toBe(path.join(configDir, 'config.yaml'));

    fs.writeFileSync(path.join(configDir, 'conf.yml'), 'asr: {}\n', 'utf8');
    expect(
      resolveSettingsPath(fakeUserData, {
        env: { STUDYDESK_CONFIG_DIR: configDir },
        homeDir: fakeHome
      })
    ).toBe(path.join(configDir, 'conf.yml'));

    fs.writeFileSync(path.join(configDir, 'config.yml'), 'asr: {}\n', 'utf8');
    expect(
      resolveSettingsPath(fakeUserData, {
        env: { STUDYDESK_CONFIG_DIR: configDir },
        homeDir: fakeHome
      })
    ).toBe(path.join(configDir, 'config.yml'));

    fs.writeFileSync(path.join(configDir, 'conf.yaml'), 'asr: {}\n', 'utf8');
    expect(
      resolveSettingsPath(fakeUserData, {
        env: { STUDYDESK_CONFIG_DIR: configDir },
        homeDir: fakeHome
      })
    ).toBe(path.join(configDir, 'conf.yaml'));

    fs.writeFileSync(path.join(configDir, 'config.yaml'), 'asr: {}\n', 'utf8');
    expect(
      resolveSettingsPath(fakeUserData, {
        env: { STUDYDESK_CONFIG_DIR: configDir },
        homeDir: fakeHome
      })
    ).toBe(path.join(configDir, 'config.yaml'));
  });

  it('discovers conf.yaml in fake ~/.studydesk for normal launches and defaults to config.yaml', () => {
    const fakeHome = path.join(tmpRoot, 'home-discover');
    const configDir = path.join(fakeHome, '.studydesk');
    fs.mkdirSync(configDir, { recursive: true });
    const fakeUserData = virtualUserDataDir('discover');

    expect(resolveSettingsPath(fakeUserData, { env: {}, homeDir: fakeHome })).toBe(
      path.join(configDir, 'config.yaml')
    );

    fs.writeFileSync(path.join(configDir, 'conf.yaml'), 'asr:\n  mode: offline\n', 'utf8');
    expect(resolveSettingsPath(fakeUserData, { env: {}, homeDir: fakeHome })).toBe(
      path.join(configDir, 'conf.yaml')
    );
    expect(settingsPath(fakeUserData, { env: {}, homeDir: fakeHome })).toBe(
      path.join(configDir, 'conf.yaml')
    );

    const loaded = loadSettings(fakeUserData, { env: {}, homeDir: fakeHome });
    expect(loaded.asr.mode).toBe('offline');
    expect(loaded.distill.autoStartOnPlay).toBe(false);
    expect(fs.existsSync(fakeUserData)).toBe(false);
  });

  it('loads hand-edited conf.yaml with comments, single quotes and defaults for missing keys', () => {
    const fakeHome = path.join(tmpRoot, 'home-hand');
    const configDir = path.join(fakeHome, '.studydesk');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, 'conf.yaml'),
      [
        '# hand-edited config with user notes',
        'asr:',
        "  mode: 'offline' # offline model",
        "  provider: 'openai-api'",
        '  customTerms:',
        "    - '二叉树'",
        "    - 'it''s fine'",
        '  openai:',
        '    enabled: true',
        '    baseUrl: http://127.0.0.1:8080/v1 # local gateway',
        "    apiKey: 'sk-hand:edit#1'",
        '    model: whisper-1',
        'distill:',
        '  autoStartOnPlay: true # start when the video plays',
        'appearance:',
        "  brandLogo: 'cat'",
        '',
        '# unknown keys are ignored safely',
        'futureSection:',
        '  enabled: true'
      ].join('\n'),
      'utf8'
    );
    const fakeUserData = virtualUserDataDir('hand');
    const loaded = loadSettings(fakeUserData, { env: {}, homeDir: fakeHome });

    expect(loaded.asr.mode).toBe('offline');
    expect(loaded.asr.provider).toBe('openai-api');
    expect(loaded.asr.customTerms).toEqual(['二叉树', "it's fine"]);
    expect(loaded.asr.openai).toEqual({
      enabled: true,
      baseUrl: 'http://127.0.0.1:8080/v1',
      apiKey: 'sk-hand:edit#1',
      model: 'whisper-1'
    });
    expect(loaded.distill.autoStartOnPlay).toBe(true);
    expect(loaded.distill.defaultDetectionMode).toBe('scene');
    expect(loaded.appearance.brandLogo).toBe('cat');
    expect(loaded.llm).toEqual(DEFAULT_STUDYDESK_SETTINGS.llm);
  });

  it('auto-migrates legacy settings.json to ~/.studydesk/config.yaml with 0600 permissions', () => {
    vi.spyOn(os, 'tmpdir').mockReturnValue(path.join(tmpRoot, 'fake-system-tmp'));
    const fakeHome = path.join(tmpRoot, 'home-migrate');
    fs.mkdirSync(fakeHome, { recursive: true });
    const userDataDir = path.join(tmpRoot, 'legacy-user-data');
    fs.mkdirSync(userDataDir, { recursive: true });
    const legacyFile = legacyJsonSettingsPath(userDataDir);
    const legacySettings = {
      asr: {
        mode: 'offline',
        provider: 'openai-api',
        customTerms: ['二叉树', '遍历'],
        openai: {
          enabled: true,
          baseUrl: 'http://127.0.0.1:9000/v1',
          apiKey: '{{SECRET_b8cf1c8t}}:asr#1',
          model: 'whisper-large-v3'
        }
      },
      distill: {
        defaultDetectionMode: 'hybrid',
        defaultSensitivity: 'high',
        captureAudio: false,
        autoStartOnPlay: true,
        autoFinalizeOnLessonSwitch: false
      },
      llm: {
        enabled: true,
        baseUrl: 'https://llm.example.com:8443/v1',
        apiKey: '{{SECRET_llm9x2q}}:key#2',
        model: 'gpt-4o-mini'
      },
      embedding: {
        enabled: true,
        baseUrl: 'https://embed.example.com/v1',
        apiKey: '{{SECRET_emb7k1z}}:embed#3',
        model: 'text-embedding-3-large',
        dimensions: 3072
      },
      appearance: {
        brandLogo: 'owl',
        defaultSplitOrientation: 'vertical'
      }
    };
    const legacyRaw = JSON.stringify(legacySettings, null, 2);
    fs.writeFileSync(legacyFile, legacyRaw, 'utf8');

    const loaded = loadSettings(userDataDir, { env: {}, homeDir: fakeHome });
    const expected = sanitizeSettings(legacySettings);
    expect(loaded).toEqual(expected);

    const target = path.join(fakeHome, '.studydesk', 'config.yaml');
    expect(fs.existsSync(target)).toBe(true);
    expect(fileMode(target)).toBe('600');
    expect(fileMode(path.join(fakeHome, '.studydesk'))).toBe('700');
    expect(fs.readFileSync(legacyFile, 'utf8')).toBe(legacyRaw);

    const migratedYaml = fs.readFileSync(target, 'utf8');
    expect(migratedYaml.split('\n').slice(0, 3)).toEqual(HEADER);
    expect(migratedYaml).toContain('  autoStartOnPlay: true');
    expect(migratedYaml).toContain('  dimensions: 3072');
    expect(migratedYaml).toContain('    - "二叉树"');
    expect(migratedYaml).toContain('  brandLogo: owl');
    expect(migratedYaml).toContain('    baseUrl: "http://127.0.0.1:9000/v1"');
    expect(migratedYaml).toContain('    apiKey: "{{SECRET_b8cf1c8t}}:asr#1"');
    expect(migratedYaml).toContain('  apiKey: "{{SECRET_llm9x2q}}:key#2"');
    expect(migratedYaml).toContain('  apiKey: "{{SECRET_emb7k1z}}:embed#3"');

    // Once migrated, the YAML file is authoritative; the legacy JSON stays as a safe backup.
    fs.writeFileSync(legacyFile, JSON.stringify({ asr: { mode: 'realtime' } }), 'utf8');
    const reloaded = loadSettings(userDataDir, { env: {}, homeDir: fakeHome });
    expect(reloaded).toEqual(expected);
  });

  it('keeps isolated runs inside userDataDir and never touches ~/.studydesk', () => {
    const fakeHome = path.join(tmpRoot, 'home-isolated');
    const homeConfigDir = path.join(fakeHome, '.studydesk');
    fs.mkdirSync(homeConfigDir, { recursive: true });
    const decoyPath = path.join(homeConfigDir, 'config.yaml');
    const decoyContent = [
      '# decoy user config that isolated runs must never touch',
      'asr:',
      '  mode: offline',
      '  provider: openai-api',
      '  openai:',
      '    apiKey: "{{SECRET_decoy99x}}"',
      'distill:',
      '  autoStartOnPlay: true'
    ].join('\n');
    fs.writeFileSync(decoyPath, decoyContent, 'utf8');

    const tmpUserData = path.join(tmpRoot, 'isolated-tmp');
    fs.mkdirSync(tmpUserData, { recursive: true });
    expect(resolveSettingsPath(tmpUserData, { env: {}, homeDir: fakeHome })).toBe(
      path.join(tmpUserData, 'config.yaml')
    );
    const defaultLoaded = loadSettings(tmpUserData, { env: {}, homeDir: fakeHome });
    expect(defaultLoaded.asr.mode).toBe('realtime');
    expect(defaultLoaded.distill.autoStartOnPlay).toBe(false);
    expect(defaultLoaded.asr.openai.apiKey).toBe('');

    const savedTmp = saveSettings(
      tmpUserData,
      { asr: { mode: 'offline' }, distill: { autoStartOnPlay: true } },
      { env: {}, homeDir: fakeHome }
    );
    expect(savedTmp.asr.mode).toBe('offline');
    expect(fs.existsSync(path.join(tmpUserData, 'config.yaml'))).toBe(true);
    expect(fs.readFileSync(decoyPath, 'utf8')).toBe(decoyContent);

    vi.spyOn(os, 'tmpdir').mockReturnValue(path.join(tmpRoot, 'fake-system-tmp'));
    const envUserData = path.join(tmpRoot, 'isolated-env');
    fs.mkdirSync(envUserData, { recursive: true });
    const env = { STUDYDESK_USER_DATA: envUserData };
    expect(resolveSettingsPath(envUserData, { env, homeDir: fakeHome })).toBe(
      path.join(envUserData, 'config.yaml')
    );
    const envLoaded = loadSettings(envUserData, { env, homeDir: fakeHome });
    expect(envLoaded.asr.mode).toBe('realtime');
    saveSettings(envUserData, { appearance: { brandLogo: 'cat' } }, { env, homeDir: fakeHome });
    expect(fs.existsSync(path.join(envUserData, 'config.yaml'))).toBe(true);
    expect(fs.readFileSync(decoyPath, 'utf8')).toBe(decoyContent);
    expect(fs.readdirSync(homeConfigDir)).toEqual(['config.yaml']);
  });

  it('isolates legacy no-options callers when process.env.STUDYDESK_USER_DATA is set', () => {
    const unusedHome = path.join(tmpRoot, 'unused-home');
    vi.spyOn(os, 'homedir').mockReturnValue(unusedHome);
    const userDataDir = path.join(tmpRoot, 'legacy-caller');
    fs.mkdirSync(userDataDir, { recursive: true });
    const previous = process.env.STUDYDESK_USER_DATA;
    process.env.STUDYDESK_USER_DATA = userDataDir;
    vi.stubEnv('STUDYDESK_CONFIG_DIR', '');
    try {
      expect(settingsPath(userDataDir)).toBe(path.join(userDataDir, 'config.yaml'));
      saveSettings(userDataDir, { distill: { autoStartOnPlay: true } });
      expect(loadSettings(userDataDir).distill.autoStartOnPlay).toBe(true);
      expect(fs.existsSync(path.join(userDataDir, 'config.yaml'))).toBe(true);
    } finally {
      if (previous === undefined) delete process.env.STUDYDESK_USER_DATA;
      else process.env.STUDYDESK_USER_DATA = previous;
    }
    expect(fs.existsSync(unusedHome)).toBe(false);
  });

  it('saves to fake ~/.studydesk in normal launches and exposes configPath/courseSessionDir', () => {
    const fakeHome = path.join(tmpRoot, 'home-save');
    fs.mkdirSync(fakeHome, { recursive: true });
    const fakeUserData = virtualUserDataDir('save');
    const llmKey = 'sk-proj_123:abc#456:key#1';

    const saved = saveSettings(
      fakeUserData,
      {
        asr: { customTerms: [' 二叉树 ', '', '遍历'] },
        distill: { autoStartOnPlay: true },
        llm: {
          enabled: true,
          baseUrl: 'http://127.0.0.1:8000/v1',
          apiKey: llmKey,
          model: 'gpt-4o-mini'
        },
        embedding: { dimensions: 3072 },
        appearance: { brandLogo: 'owl' }
      },
      { env: {}, homeDir: fakeHome }
    );
    expect(saved.asr.customTerms).toEqual(['二叉树', '遍历']);
    expect(saved.distill.autoStartOnPlay).toBe(true);
    expect(saved.embedding.dimensions).toBe(3072);

    const target = path.join(fakeHome, '.studydesk', 'config.yaml');
    expect(fs.existsSync(target)).toBe(true);
    expect(fs.existsSync(fakeUserData)).toBe(false);
    expect(fileMode(target)).toBe('600');
    expect(fileMode(path.join(fakeHome, '.studydesk'))).toBe('700');
    const yaml = fs.readFileSync(target, 'utf8');
    expect(yaml.split('\n').slice(0, 3)).toEqual(HEADER);
    expect(yaml).toContain('    - "二叉树"');
    expect(yaml).toContain('  autoStartOnPlay: true');
    expect(yaml).toContain('  dimensions: 3072');
    expect(yaml).toContain(`  apiKey: ${JSON.stringify(llmKey)}`);

    const reloaded = loadSettings(fakeUserData, { env: {}, homeDir: fakeHome });
    expect(reloaded).toEqual(saved);

    const kept = saveSettings(
      fakeUserData,
      { distill: { captureAudio: false } },
      { env: {}, homeDir: fakeHome }
    );
    expect(kept.distill.autoStartOnPlay).toBe(true);
    expect(kept.distill.captureAudio).toBe(false);
    const disabled = saveSettings(
      fakeUserData,
      { distill: { autoStartOnPlay: false } },
      { env: {}, homeDir: fakeHome }
    );
    expect(disabled.distill.autoStartOnPlay).toBe(false);

    const summary = toSettingsSummary(saved, 7);
    expect(summary.autoStartOnPlay).toBe(true);
    expect(summary.kbChunkCount).toBe(7);

    const tmpUserData = path.join(tmpRoot, 'public-user-data');
    vi.stubEnv('STUDYDESK_CONFIG_DIR', tmpUserData);
    const withUserData = toPublicSettings(saved, '/vault', { userDataDir: tmpUserData });
    expect(withUserData.configPath).toBe(path.join(tmpUserData, 'config.yaml'));
    expect(withUserData.courseSessionDir).toBe(path.join(tmpUserData, 'Partitions', 'course'));
    expect(withUserData.distill.autoStartOnPlay).toBe(true);

    const explicit = toPublicSettings(saved, '/vault', {
      userDataDir: tmpUserData,
      configPath: '/custom/config.yaml',
      courseSessionDir: '/custom/course'
    });
    expect(explicit.configPath).toBe('/custom/config.yaml');
    expect(explicit.courseSessionDir).toBe('/custom/course');

    const withoutOptions = toPublicSettings(saved, '/vault');
    expect(withoutOptions.configPath).toBeUndefined();
    expect(withoutOptions.courseSessionDir).toBeUndefined();
    expect(withoutOptions.llm.apiKeyPreview).not.toContain(llmKey);
    expect(JSON.stringify(withoutOptions)).not.toContain(llmKey);

    expect(legacyJsonSettingsPath(tmpUserData)).toBe(path.join(tmpUserData, 'settings.json'));
    expect(courseSessionDirFor(tmpUserData)).toBe(path.join(tmpUserData, 'Partitions', 'course'));
  });

  it('loads a .json STUDYDESK_CONFIG_PATH and keeps writing to that exact path', () => {
    const fakeHome = path.join(tmpRoot, 'home-json');
    fs.mkdirSync(fakeHome, { recursive: true });
    const userDataDir = path.join(tmpRoot, 'json-user-data');
    fs.mkdirSync(userDataDir, { recursive: true });
    const configFile = path.join(tmpRoot, 'custom-settings.json');
    fs.writeFileSync(
      configFile,
      JSON.stringify({
        asr: { mode: 'offline', customTerms: ['甲乙'], openai: { apiKey: 'sk-json:key#1' } },
        distill: { autoStartOnPlay: true }
      }),
      'utf8'
    );
    const env = { STUDYDESK_CONFIG_PATH: configFile };

    const loaded = loadSettings(userDataDir, { env, homeDir: fakeHome });
    expect(loaded.asr.mode).toBe('offline');
    expect(loaded.asr.customTerms).toEqual(['甲乙']);
    expect(loaded.asr.openai.apiKey).toBe('sk-json:key#1');
    expect(loaded.distill.autoStartOnPlay).toBe(true);
    expect(fs.existsSync(path.join(userDataDir, 'config.yaml'))).toBe(false);

    saveSettings(userDataDir, { appearance: { brandLogo: 'bear' } }, { env, homeDir: fakeHome });
    expect(fs.readFileSync(configFile, 'utf8')).toContain('# StudyDesk user configuration');
    expect(loadSettings(userDataDir, { env, homeDir: fakeHome }).appearance.brandLogo).toBe('bear');
    expect(fs.existsSync(path.join(userDataDir, 'config.yaml'))).toBe(false);
  });
});
