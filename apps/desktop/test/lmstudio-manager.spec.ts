import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LMSTUDIO_MODEL_PROFILES,
  buildLmsLoadArgs,
  parseDownloadProgress,
  parseLmsLoadedInstancesJson,
  parseLmsModelsJson,
  resolveProfileModels,
  stripAnsi,
  validateModelSlug,
} from '../src/main/lmstudio-manager';

describe('lmstudio-manager', () => {
  test('validates safe model slugs and rejects shell injection characters', () => {
    assert.equal(validateModelSlug('qwen/qwen3-vl-4b'), 'qwen/qwen3-vl-4b');
    assert.equal(validateModelSlug('lmstudio-community/Qwen2.5-VL-7B-Instruct-GGUF@q4_k_m'), 'lmstudio-community/Qwen2.5-VL-7B-Instruct-GGUF@q4_k_m');
    assert.throws(() => validateModelSlug('qwen/model; rm -rf /'), /Invalid LM Studio model slug/);
    assert.throws(() => validateModelSlug('qwen/model && calc.exe'), /Invalid LM Studio model slug/);
    assert.throws(() => validateModelSlug(''), /Invalid LM Studio model slug/);
  });

  test('resolves built-in compact multimodal and high-accuracy pair profiles', () => {
    const compact = resolveProfileModels({ profile: 'compact-multimodal' });
    assert.equal(compact.visionSlug, LMSTUDIO_MODEL_PROFILES['compact-multimodal'].visionSlug);
    assert.equal(compact.textSlug, undefined);

    const pair = resolveProfileModels({ profile: 'high-accuracy-pair' });
    assert.equal(pair.visionSlug, 'qwen/qwen3-vl-8b');
    assert.equal(pair.textSlug, 'qwen/qwen3.5-4b');

    const custom = resolveProfileModels({ profile: 'custom', customVisionSlug: 'org/my-vlm@q4_k_m' });
    assert.equal(custom.visionSlug, 'org/my-vlm@q4_k_m');
  });

  test('strips ANSI CSI and cursor escape sequences from lms CLI output', () => {
    const raw = '\x1b[0K ⠋ Resolving download plan...\x1b[0K \x1b[?25h Error: Failed to resolve artifact';
    assert.equal(
      stripAnsi(raw).replace(/\s+/g, ' ').trim(),
      '⠋ Resolving download plan... Error: Failed to resolve artifact',
    );
  });

  test('parses download percentage from lms get output lines', () => {
    assert.equal(parseDownloadProgress('Downloading 42.5% (1.2 GB / 2.8 GB)'), 43);
    assert.equal(parseDownloadProgress('100% Complete'), 100);
    assert.equal(parseDownloadProgress('Resolving model manifest...'), null);
  });

  test('parses lms ls --llm --json output robustly', () => {
    const json = JSON.stringify([
      {
        modelKey: 'qwen/qwen3-vl-4b',
        displayName: 'Qwen3-VL-4B',
        vision: true,
        sizeBytes: 3100000000,
      },
      {
        modelKey: 'qwen/qwen3.5-4b',
        displayName: 'Qwen3.5-4B',
        vision: false,
        sizeBytes: 2700000000,
      },
    ]);
    const parsed = parseLmsModelsJson(json);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].modelKey, 'qwen/qwen3-vl-4b');
    assert.equal(parsed[0].vision, true);
  });

  test('buildLmsLoadArgs omits Bionic-only --auto flag (regression)', () => {
    const args = buildLmsLoadArgs('qwen/qwen3-vl-8b', 'luxtax-vision', 1800);
    assert.equal(args.includes('--auto'), false, 'must NOT pass Bionic-only --auto flag to lms load');
    assert.deepEqual(args, [
      'load',
      'qwen/qwen3-vl-8b',
      '--identifier',
      'luxtax-vision',
      '--ttl',
      '1800',
      '--yes',
    ]);
  });

  test('parses lms ps --json loaded instances robustly', () => {
    const parsed = parseLmsLoadedInstancesJson(
      JSON.stringify([
        { modelKey: 'qwen/qwen3-vl-8b', identifier: 'luxtax-vision', status: 'idle' },
        { path: 'qwen/qwen3.5-4b', identifier: 'luxtax-text' },
      ]),
    );
    assert.deepEqual(parsed, [
      { modelKey: 'qwen/qwen3-vl-8b', identifier: 'luxtax-vision' },
      { modelKey: 'qwen/qwen3.5-4b', identifier: 'luxtax-text' },
    ]);
    assert.deepEqual(parseLmsLoadedInstancesJson(''), []);
  });
});
