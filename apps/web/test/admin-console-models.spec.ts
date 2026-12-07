import './support/render-harness';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import React from 'react';
import type {
  CreateModelDto,
  DiscoverModelsDto,
  EvaluationRunDto,
  ModelDefinitionDto,
  ModelRouteDto,
  RunEvaluationDto,
  UpdateModelDto,
} from '@luxtax/contracts';
import { AdminConsoleView } from '../src/components/AdminConsoleView';
import { apiClient } from '../src/lib/api';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const TestRenderer = require('react-test-renderer') as {
  create: (el: React.ReactElement) => { toJSON: () => unknown; unmount: () => void };
  act: (cb: () => void | Promise<void>) => Promise<void> | void;
};

interface Node {
  type: unknown;
  props: Record<string, unknown>;
  children?: unknown;
}

function nodes(node: unknown): Node[] {
  if (node === null || typeof node !== 'object') return [];
  if (Array.isArray(node)) return node.flatMap(nodes);
  const el = node as Node;
  const self = typeof el.type === 'string' ? [el] : [];
  return self.concat(el.children ? nodes(el.children) : []);
}

function textOf(node: unknown): string[] {
  if (node === null || node === undefined || node === false) return [];
  if (typeof node === 'string') return [node];
  if (typeof node === 'number') return [String(node)];
  if (Array.isArray(node)) return node.flatMap(textOf);
  const children = (node as { children?: unknown }).children;
  return children ? textOf(children) : [];
}

const globals = globalThis as Record<string, unknown>;
const savedWindow = globals.window;
const savedLocalStorage = globals.localStorage;

const BUILTIN_RULE_PARSER: ModelDefinitionDto = {
  id: 'builtin-rule-parser',
  displayName: 'Built-in Luxembourg Document Parser',
  providerType: 'LOCAL',
  modelIdentifier: 'local-rule-parser-v1',
  capabilities: ['TEXT'],
  permittedDataClass: 'CUSTOMER_DOCUMENT',
  hostingRegion: 'EU_LOCAL',
  status: 'ACTIVE',
  healthy: true,
  isCustom: false,
  runtimeKind: 'IN_PROCESS',
  statusDetail:
    'In-process deterministic PDF text-layer and Luxembourg tax certificate parser (always available offline).',
};

const BUILTIN_TESSERACT: ModelDefinitionDto = {
  id: 'builtin-tesseract-ocr',
  displayName: 'Local Tesseract OCR Engine',
  providerType: 'LOCAL',
  modelIdentifier: 'tesseract-cli',
  capabilities: ['VISION'],
  permittedDataClass: 'CUSTOMER_DOCUMENT',
  hostingRegion: 'EU_LOCAL',
  status: 'DISABLED',
  healthy: false,
  isCustom: false,
  runtimeKind: 'IN_PROCESS',
  statusDetail: 'Set OCR_TESSERACT_PATH to enable local OCR.',
};

const CONFIGURED_LM_STUDIO: ModelDefinitionDto = {
  id: 'mdl-lmstudio-qwen-vl',
  displayName: 'LM Studio Local Vision (Qwen3-VL)',
  providerType: 'LOCAL',
  modelIdentifier: 'qwen/qwen3-vl-4b',
  capabilities: ['TEXT', 'VISION'],
  permittedDataClass: 'CUSTOMER_DOCUMENT',
  hostingRegion: 'EU_LOCAL',
  status: 'ACTIVE',
  healthy: true,
  endpointUrl: 'http://127.0.0.1:1234/v1',
  apiKeyMasked: '••••••••',
  isCustom: true,
  runtimeKind: 'HTTP_ENDPOINT',
  latencyMs: 145,
};

const ROUTE_90S: ModelRouteDto = {
  id: 'route-receipt-ocr',
  taskName: 'document.ocr.receipt_scan',
  primaryModelId: 'mdl-lmstudio-qwen-vl',
  fallbackModelIds: ['builtin-tesseract-ocr'],
  promptVersion: 'ocr-v1.0',
  outputSchemaVersion: 'schema-receipt-v1',
  timeoutMs: 90000,
  maxDataClass: 'CUSTOMER_DOCUMENT',
  activeRolloutPercentage: 100,
};

const ROUTE_BUILTIN: ModelRouteDto = {
  id: 'route-salary-cert',
  taskName: 'document.extract.salary_certificate',
  primaryModelId: 'builtin-rule-parser',
  fallbackModelIds: [],
  promptVersion: 'salary-cert-v2.0',
  outputSchemaVersion: 'schema-salary-v1',
  timeoutMs: 8000,
  maxDataClass: 'CUSTOMER_DOCUMENT',
  activeRolloutPercentage: 100,
};

type StubRestore = () => void;
const restores: StubRestore[] = [];

function stubApiMethod<K extends keyof typeof apiClient>(
  method: K,
  impl: (typeof apiClient)[K],
) {
  const original = apiClient[method];
  (apiClient as unknown as Record<string, unknown>)[method as string] = impl;
  restores.push(() => {
    (apiClient as unknown as Record<string, unknown>)[method as string] = original;
  });
}

function installDefaultStubs(opts?: {
  models?: readonly ModelDefinitionDto[];
  routes?: readonly ModelRouteDto[];
}) {
  const models = opts?.models ?? [BUILTIN_RULE_PARSER, BUILTIN_TESSERACT, CONFIGURED_LM_STUDIO];
  const routes = opts?.routes ?? [ROUTE_90S, ROUTE_BUILTIN];

  stubApiMethod('getAdminOverview', async () => ({
    status: 200,
    data: {
      serviceHealth: 'HEALTHY',
      activeTaxYears: [2025, 2026],
      registeredModelsCount: models.length,
      activeRoutesCount: routes.length,
      totalWorkspaces: 1,
      totalAuditEvents: 4,
    },
  }));
  stubApiMethod('getAdminTaxRules', async () => ({ status: 200, data: [] }));
  stubApiMethod('getAdminDeadlines', async () => ({ status: 200, data: [] }));
  stubApiMethod('getAdminForms', async () => ({ status: 200, data: [] }));
  stubApiMethod('getAdminModels', async () => ({ status: 200, data: models }));
  stubApiMethod('getAdminModelRoutes', async () => ({ status: 200, data: routes }));
  stubApiMethod('getAdminEvaluations', async () => ({ status: 200, data: [] }));
  stubApiMethod('getAdminAudit', async () => ({ status: 200, data: [] }));
}

function installEnvironment() {
  globals.localStorage = {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  };
  globals.window = {
    location: { href: '', search: '' },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
}

afterEach(() => {
  while (restores.length > 0) {
    restores.pop()?.();
  }
  globals.window = savedWindow;
  globals.localStorage = savedLocalStorage;
});

async function renderAndSwitchToModelsTab() {
  installEnvironment();
  let renderer: ReturnType<typeof TestRenderer.create> | undefined;
  await TestRenderer.act(async () => {
    renderer = TestRenderer.create(React.createElement(AdminConsoleView));
  });

  const tree = nodes(renderer!.toJSON());
  const modelsTabBtn = tree.find(
    (n) =>
      n.type === 'button' &&
      textOf(n).join(' ').includes('Model Registry & Dynamic Routing'),
  );
  assert.ok(modelsTabBtn, 'expected Model Registry & Dynamic Routing subtab button');

  await TestRenderer.act(async () => {
    (modelsTabBtn!.props.onClick as () => void)();
  });

  return renderer!;
}

describe('AdminConsoleView — Model Registry & Routing overhaul', () => {
  it('renders separate Configured AI Endpoints and Built-in Local Engines without TEMPLATE/UNCONFIGURED copy', async () => {
    installDefaultStubs();
    const renderer = await renderAndSwitchToModelsTab();

    const tree = nodes(renderer.toJSON());
    const fullText = textOf(renderer.toJSON()).join(' ');

    assert.equal(fullText.includes('TEMPLATE'), false, 'must never render TEMPLATE');
    assert.equal(fullText.includes('UNCONFIGURED'), false, 'must never render UNCONFIGURED');
    assert.equal(
      fullText.includes('Built-in catalog placeholder'),
      false,
      'must never render Built-in catalog placeholder',
    );

    assert.match(fullText, /Configured AI Endpoints/);
    assert.match(fullText, /Built-in Local Engines/);
    assert.match(fullText, /LM Studio Local Vision \(Qwen3-VL\)/);
    assert.match(fullText, /Built-in Luxembourg Document Parser/);
    assert.match(fullText, /Local Tesseract OCR Engine/);
    assert.match(fullText, /Set OCR_TESSERACT_PATH to enable local OCR\./);

    for (const label of ['Ping Test', 'Edit', 'Assign to Routes', 'Disable', 'Delete']) {
      assert.ok(
        tree.some((n) => n.type === 'button' && textOf(n).join(' ').includes(label)),
        `expected configured model action button "${label}"`,
      );
    }

    assert.match(fullText, /AI Endpoint/);
    assert.match(fullText, /Built-in Local/);

    TestRenderer.act(() => renderer.unmount());
  });

  it('opens Edit Route modal on a 90000ms route with max={180000} and value={90000}', async () => {
    installDefaultStubs();
    const renderer = await renderAndSwitchToModelsTab();

    const tree = nodes(renderer.toJSON());
    const editRouteBtns = tree.filter(
      (n) => n.type === 'button' && textOf(n).join(' ').includes('Edit Route Policy'),
    );
    assert.ok(editRouteBtns.length >= 1, 'expected Edit Route Policy button');

    await TestRenderer.act(async () => {
      (editRouteBtns[0].props.onClick as () => void)();
    });

    const modalTree = nodes(renderer.toJSON());
    const timeoutInput = modalTree.find(
      (n) => n.type === 'input' && n.props.id === 'route-timeout',
    );
    assert.ok(timeoutInput, 'expected #route-timeout input in Edit Route modal');
    assert.equal(timeoutInput!.props.max, 180000);
    assert.equal(timeoutInput!.props.value, 90000);

    TestRenderer.act(() => renderer.unmount());
  });

  it('supports Detect Models, Edit AI Model preserving blank apiKey, and Assign to Routes', async () => {
    installDefaultStubs();

    let discoverCalls = 0;
    const discoverPayloads: DiscoverModelsDto[] = [];
    let updatedPayload: UpdateModelDto | undefined;
    let assignedModelId: string | undefined;

    stubApiMethod('discoverAdminModels', async (body) => {
      discoverCalls += 1;
      discoverPayloads.push(body);
      return {
        status: 200,
        data: {
          success: true,
          latencyMs: 22,
          models: [
            { id: 'qwen/qwen3-vl-8b', supportsVisionHint: true },
            { id: 'qwen/qwen3.5-4b', supportsVisionHint: false },
          ],
          message: 'Discovered 2 models in 22ms.',
        },
      };
    });

    stubApiMethod('updateAdminModel', async (_id, body) => {
      updatedPayload = body;
      return {
        status: 200,
        data: { ...CONFIGURED_LM_STUDIO, displayName: body.displayName ?? CONFIGURED_LM_STUDIO.displayName },
      };
    });

    stubApiMethod('assignAdminModelRoutes', async (id) => {
      assignedModelId = id;
      return {
        status: 200,
        data: {
          modelId: id,
          updatedTasks: ['document.ocr.receipt_scan'],
          skippedTasks: [],
        },
      };
    });

    const renderer = await renderAndSwitchToModelsTab();
    try {
      // 1. Assign to Routes
      const assignBtn = nodes(renderer.toJSON()).find(
        (n) => n.type === 'button' && textOf(n).join(' ').includes('Assign to Routes'),
      );
      assert.ok(assignBtn, 'expected Assign to Routes button');
      await TestRenderer.act(async () => {
        (assignBtn!.props.onClick as () => void)();
      });
      assert.equal(assignedModelId, CONFIGURED_LM_STUDIO.id);

      // 2. Edit model modal
      const editBtn = nodes(renderer.toJSON()).find(
        (n) => n.type === 'button' && textOf(n).join(' ').trim() === 'Edit',
      );
      assert.ok(editBtn, 'expected Edit button on configured model card');
      await TestRenderer.act(async () => {
        (editBtn!.props.onClick as () => void)();
      });

      const modalText = textOf(renderer.toJSON()).join(' ');
      assert.match(modalText, /Edit AI Model/);

      // 3. Detect Models inside modal (blank apiKey sends editingModel.id so server uses stored key)
      const detectBtn = nodes(renderer.toJSON()).find(
        (n) => n.type === 'button' && textOf(n).join(' ').includes('Detect Models'),
      );
      assert.ok(detectBtn, 'expected Detect Models button in modal');
      await TestRenderer.act(async () => {
        (detectBtn!.props.onClick as () => void)();
      });
      assert.equal(discoverCalls, 1);
      assert.equal((discoverPayloads[0] as { modelId?: string }).modelId, CONFIGURED_LM_STUDIO.id);
      assert.equal(discoverPayloads[0].apiKey, undefined);
      assert.match(textOf(renderer.toJSON()).join(' '), /qwen\/qwen3-vl-8b/);

      const chipsContainer = nodes(renderer.toJSON()).find(
        (n) =>
          n.type === 'div' &&
          typeof n.props.className === 'string' &&
          n.props.className.includes('max-h-36') &&
          n.props.className.includes('overflow-y-auto') &&
          textOf(n).join(' ').includes('qwen/qwen3-vl-8b'),
      );
      assert.ok(chipsContainer, 'expected discovered model chips container with max-h-36 overflow-y-auto');

      // Entering an override apiKey omits modelId and passes typed key; clearing restores blank behavior
      const apiKeyInput = nodes(renderer.toJSON()).find(
        (n) => n.type === 'input' && n.props.id === 'model-api-key',
      );
      assert.ok(apiKeyInput, 'expected #model-api-key input');
      await TestRenderer.act(async () => {
        (apiKeyInput!.props.onChange as (e: { target: { value: string } }) => void)({
          target: { value: 'sk-new-override' },
        });
      });
      const refreshedDetectBtn = nodes(renderer.toJSON()).find(
        (n) => n.type === 'button' && textOf(n).join(' ').includes('Detect Models'),
      );
      await TestRenderer.act(async () => {
        (refreshedDetectBtn!.props.onClick as () => void)();
      });
      assert.equal(discoverCalls, 2);
      assert.equal((discoverPayloads[1] as { modelId?: string }).modelId, undefined);
      assert.equal(discoverPayloads[1].apiKey, 'sk-new-override');

      await TestRenderer.act(async () => {
        (apiKeyInput!.props.onChange as (e: { target: { value: string } }) => void)({
          target: { value: '' },
        });
      });

      // Click discovered model chip
      const chipBtn = nodes(renderer.toJSON()).find(
        (n) => n.type === 'button' && textOf(n).join(' ').includes('qwen/qwen3-vl-8b'),
      );
      assert.ok(chipBtn, 'expected clickable model chip');
      await TestRenderer.act(async () => {
        (chipBtn!.props.onClick as () => void)();
      });

      // Submit Edit form with blank apiKey
      const form = nodes(renderer.toJSON()).find((n) => n.type === 'form');
      assert.ok(form, 'expected Edit modal form');
      await TestRenderer.act(async () => {
        await (form!.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
          preventDefault: () => {},
        });
      });

      assert.ok(updatedPayload, 'expected updateAdminModel to be called');
      assert.equal(updatedPayload!.modelIdentifier, 'qwen/qwen3-vl-8b');
      assert.equal(updatedPayload!.apiKey, undefined, 'blank apiKey in Edit modal must remain undefined');
    } finally {
      TestRenderer.act(() => renderer.unmount());
    }
  });

  it('shows empty-state panel when no endpoints are configured and sends autoAssignRoutes=true on creation', async () => {
    installDefaultStubs({ models: [BUILTIN_RULE_PARSER, BUILTIN_TESSERACT] });

    let createdPayload: CreateModelDto | undefined;
    stubApiMethod('createAdminModel', async (body) => {
      createdPayload = body;
      return {
        status: 201,
        data: { ...CONFIGURED_LM_STUDIO, id: 'mdl-created-1' },
      };
    });

    const renderer = await renderAndSwitchToModelsTab();
    const fullText = textOf(renderer.toJSON()).join(' ');
    assert.match(fullText, /No external or local HTTP AI endpoints configured yet/);

    const integrateBtn = nodes(renderer.toJSON()).find(
      (n) => n.type === 'button' && textOf(n).join(' ').includes('Integrate AI Model'),
    );
    assert.ok(integrateBtn, 'expected Integrate AI Model button in empty state');
    await TestRenderer.act(async () => {
      (integrateBtn!.props.onClick as () => void)();
    });

    const modalText = textOf(renderer.toJSON()).join(' ');
    assert.match(modalText, /Anthropic \(Claude Sonnet 4\)/);
    assert.match(modalText, /Google Gemini \(OpenAI-Compat\)/);
    assert.match(modalText, /Automatically assign as primary on compatible Task Routes/);
    assert.equal(modalText.includes('luxtax-vision'), false, 'must not contain stale luxtax-vision preset copy');

    // Click Gemini preset and verify autoAssignRoutes stays true for CUSTOMER_DOCUMENT
    const geminiPresetBtn = nodes(renderer.toJSON()).find(
      (n) => n.type === 'button' && textOf(n).join(' ').includes('Google Gemini (OpenAI-Compat)'),
    );
    assert.ok(geminiPresetBtn, 'expected Google Gemini preset button');
    await TestRenderer.act(async () => {
      (geminiPresetBtn!.props.onClick as () => void)();
    });

    const form = nodes(renderer.toJSON()).find((n) => n.type === 'form');
    assert.ok(form);
    await TestRenderer.act(async () => {
      await (form!.props.onSubmit as (e: { preventDefault: () => void }) => Promise<void>)({
        preventDefault: () => {},
      });
    });

    assert.ok(createdPayload, 'expected createAdminModel to be called');
    assert.equal(createdPayload!.modelIdentifier, 'gemini-2.5-flash');
    assert.equal(createdPayload!.autoAssignRoutes, true);

    TestRenderer.act(() => renderer.unmount());
  });
});

describe('AdminConsoleView — Golden Benchmarks & Evals', () => {
  it('renders honest empty state when evaluations is [] and clicking Run Benchmark triggers apiClient.runAdminEvaluation', async () => {
    installDefaultStubs();

    let evaluationsData: EvaluationRunDto[] = [];
    stubApiMethod('getAdminEvaluations', async () => ({
      status: 200,
      data: evaluationsData,
    }));

    let runPayload: RunEvaluationDto | undefined;
    stubApiMethod('runAdminEvaluation', async (body) => {
      runPayload = body;
      const created: EvaluationRunDto = {
        id: 'eval-run-1',
        modelId: body.modelId,
        modelDisplayName: CONFIGURED_LM_STUDIO.displayName,
        datasetName: body.datasetName ?? 'luxembourg-core-text',
        totalExamples: 6,
        exactMatchRate: 0.8333,
        schemaValidRate: 1,
        hallucinationRate: 0.1667,
        avgLatencyMs: 320,
        evaluationDate: '2026-12-07',
        passedThreshold: false,
      };
      evaluationsData = [created];
      return { status: 201, data: created };
    });

    installEnvironment();
    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(AdminConsoleView));
    });

    const evalsTabBtn = nodes(renderer!.toJSON()).find(
      (n) =>
        n.type === 'button' &&
        textOf(n).join(' ').includes('Golden Benchmarks & Evals'),
    );
    assert.ok(evalsTabBtn, 'expected Golden Benchmarks & Evals subtab button');

    await TestRenderer.act(async () => {
      (evalsTabBtn!.props.onClick as () => void)();
    });

    const emptyText = textOf(renderer!.toJSON()).join(' ');
    assert.match(
      emptyText,
      /No benchmark runs recorded yet\. Select a built-in engine or configured AI model above and click Run Benchmark to measure exact match, schema validity, hallucination rate, and latency on Luxembourg golden fixtures\./,
    );

    const runBtn = nodes(renderer!.toJSON()).find(
      (n) => n.type === 'button' && textOf(n).join(' ').includes('Run Benchmark'),
    );
    assert.ok(runBtn, 'expected Run Benchmark button');

    await TestRenderer.act(async () => {
      await (runBtn!.props.onClick as () => Promise<void>)();
    });

    assert.ok(runPayload, 'expected runAdminEvaluation to be invoked');
    assert.equal(runPayload!.modelId, CONFIGURED_LM_STUDIO.id);
    assert.equal(runPayload!.datasetName, 'luxembourg-core-text');

    const updatedText = textOf(renderer!.toJSON()).join(' ');
    assert.match(updatedText, /LM Studio Local Vision \(Qwen3-VL\)/);
    assert.match(updatedText, /luxembourg-core-text/);
    assert.match(updatedText, /Below Threshold/);
    assert.match(updatedText, /83\.3%/);
    assert.match(updatedText, /16\.7%/);
    assert.match(updatedText, /320 ms/);

    TestRenderer.act(() => renderer!.unmount());
  });

  it('defaults Golden Dataset to luxembourg-core-vision when the default active HTTP model is VISION-only', async () => {
    const VISION_ONLY_MODEL: ModelDefinitionDto = {
      id: 'mdl-vision-only-http',
      displayName: 'Dedicated Vision OCR Endpoint',
      providerType: 'LOCAL',
      modelIdentifier: 'vision-ocr-v1',
      capabilities: ['VISION'],
      permittedDataClass: 'CUSTOMER_DOCUMENT',
      hostingRegion: 'EU_LOCAL',
      status: 'ACTIVE',
      healthy: true,
      endpointUrl: 'http://127.0.0.1:1234/v1',
      isCustom: true,
      runtimeKind: 'HTTP_ENDPOINT',
    };

    installDefaultStubs({
      models: [BUILTIN_RULE_PARSER, BUILTIN_TESSERACT, VISION_ONLY_MODEL],
    });

    let runPayload: RunEvaluationDto | undefined;
    stubApiMethod('runAdminEvaluation', async (body) => {
      runPayload = body;
      return {
        status: 201,
        data: {
          id: 'eval-vision-only-1',
          modelId: body.modelId,
          modelDisplayName: VISION_ONLY_MODEL.displayName,
          datasetName: body.datasetName ?? 'luxembourg-core-vision',
          totalExamples: 1,
          exactMatchRate: 1,
          schemaValidRate: 1,
          hallucinationRate: 0,
          avgLatencyMs: 180,
          evaluationDate: '2026-12-07',
          passedThreshold: true,
        },
      };
    });

    installEnvironment();
    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(AdminConsoleView));
    });
    try {
      const evalsTabBtn = nodes(renderer!.toJSON()).find(
        (n) =>
          n.type === 'button' &&
          textOf(n).join(' ').includes('Golden Benchmarks & Evals'),
      );
      assert.ok(evalsTabBtn, 'expected Golden Benchmarks & Evals subtab button');

      await TestRenderer.act(async () => {
        (evalsTabBtn!.props.onClick as () => void)();
      });

      const datasetSelect = nodes(renderer!.toJSON()).find(
        (n) => n.type === 'select' && n.props.id === 'eval-dataset-select',
      );
      assert.ok(datasetSelect, 'expected #eval-dataset-select');
      assert.equal(datasetSelect!.props.value, 'luxembourg-core-vision');

      const runBtn = nodes(renderer!.toJSON()).find(
        (n) => n.type === 'button' && textOf(n).join(' ').includes('Run Benchmark'),
      );
      assert.ok(runBtn, 'expected Run Benchmark button');

      await TestRenderer.act(async () => {
        await (runBtn!.props.onClick as () => Promise<void>)();
      });

      assert.ok(runPayload, 'expected runAdminEvaluation to be called');
      assert.equal(runPayload!.modelId, VISION_ONLY_MODEL.id);
      assert.equal(runPayload!.datasetName, 'luxembourg-core-vision');
    } finally {
      TestRenderer.act(() => renderer?.unmount());
    }
  });
});
