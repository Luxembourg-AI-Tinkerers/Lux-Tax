import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { DocumentType, TaskSeverity, TaskType, type ModelRouteDto } from '@luxtax/contracts';
import type { CallableModel } from '../src/modules/admin/admin.service';
import type { AiInferenceRequest } from '../src/modules/documents/extraction/ai-model-client';
import {
  MissingInfoAdvisorService,
  buildRedactedReadinessSummary,
  parseAdvisorySuggestions,
  type RedactedReadinessInput,
} from '../src/modules/questionnaire/missing-info-advisor.service';
import { QuestionnaireService } from '../src/modules/questionnaire/questionnaire.service';

function makeCallableModel(overrides: Partial<CallableModel> & Pick<CallableModel, 'id'>): CallableModel {
  return {
    displayName: `Model ${overrides.id}`,
    providerType: 'HOSTED',
    modelIdentifier: overrides.id,
    capabilities: ['TEXT'],
    permittedDataClass: 'REDACTED_CUSTOMER',
    hostingRegion: 'EU_WEST',
    status: 'ACTIVE',
    healthy: true,
    endpointUrl: 'https://api.openai.com/v1',
    isCustom: true,
    runtimeKind: 'HTTP_ENDPOINT',
    ...overrides,
  };
}

function makeRoute(
  primaryModelId: string,
  overrides: Partial<ModelRouteDto> = {},
): ModelRouteDto {
  return {
    id: 'route-missing-info',
    taskName: 'return.missing_information',
    primaryModelId,
    fallbackModelIds: [],
    promptVersion: 'missing-info-v1.2',
    outputSchemaVersion: 'schema-tasks-v1',
    timeoutMs: 9_000,
    maxDataClass: 'REDACTED_CUSTOMER',
    activeRolloutPercentage: 100,
    ...overrides,
  };
}

function makeAdminStub(routes: readonly ModelRouteDto[], callableModels: readonly CallableModel[]) {
  return {
    getModelRoutes: async () => routes,
    getCallableModels: async () => callableModels,
    getModels: async () => callableModels,
  } as never;
}

const SAMPLE_READINESS_INPUT: RedactedReadinessInput = {
  taxYear: 2025,
  taxClass: 'CLASS_2',
  residenceStatus: 'RESIDENT',
  maritalStatus: 'MARRIED',
  householdMembersCount: 2,
  childrenCount: 1,
  flags: {
    hasEmploymentIncome: true,
    hasPensionIncome: false,
    hasPrimaryResidenceMortgage: true,
    hasLifeInsuranceOrPensionPlan: true,
    hasDonations: true,
    hasFreelanceIncome: true,
  },
  confirmedCategories: ['EMPLOYMENT_INCOME'],
  unconfirmedExtractedCount: 1,
  existingTaskTypes: [TaskType.UNCONFIRMED_FACT],
};

describe('buildRedactedReadinessSummary & parseAdvisorySuggestions', () => {
  test('buildRedactedReadinessSummary strips all PII and keeps only structural allowlisted fields', () => {
    const poisonedInput = {
      ...SAMPLE_READINESS_INPUT,
      taxpayerName: 'Jean-Baptiste Dupont',
      spouseName: 'Claire Weber',
      email: 'jean.dupont@example.lu',
      employer: 'Banque Internationale a Luxembourg',
      address: '14 Rue Notre-Dame, L-2240 Luxembourg',
      matricule: '1988051299999',
      grossSalaryEur: 94500.0,
      notes: 'Worked at BIL and paid 4200 EUR mortgage',
      flags: {
        hasEmploymentIncome: true,
        injectedName: 'Jean Dupont' as unknown as boolean,
      },
      confirmedCategories: ['EMPLOYMENT_INCOME', 'Jean Dupont 76800 EUR', 'EMPLOYMENT_INCOME'],
      existingTaskTypes: [TaskType.UNCONFIRMED_FACT, 'secret@email.lu'],
    } as RedactedReadinessInput;

    const summary = buildRedactedReadinessSummary(poisonedInput);
    const serialized = JSON.stringify(summary);

    assert.equal('taxpayerName' in summary, false);
    assert.equal('spouseName' in summary, false);
    assert.equal('email' in summary, false);
    assert.equal('employer' in summary, false);
    assert.equal('address' in summary, false);
    assert.equal('matricule' in summary, false);
    assert.equal('grossSalaryEur' in summary, false);
    assert.equal('notes' in summary, false);

    assert.equal(serialized.includes('Dupont'), false);
    assert.equal(serialized.includes('Weber'), false);
    assert.equal(serialized.includes('example.lu'), false);
    assert.equal(serialized.includes('Banque'), false);
    assert.equal(serialized.includes('Notre-Dame'), false);
    assert.equal(serialized.includes('1988051299999'), false);
    assert.equal(serialized.includes('94500'), false);
    assert.equal(serialized.includes('4200'), false);
    assert.equal(serialized.includes('76800'), false);

    assert.deepEqual(summary, {
      taxYear: 2025,
      taxClass: 'CLASS_2',
      residenceStatus: 'RESIDENT',
      maritalStatus: 'MARRIED',
      householdMembersCount: 2,
      childrenCount: 1,
      flags: { hasEmploymentIncome: true },
      confirmedCategories: ['EMPLOYMENT_INCOME'],
      unconfirmedExtractedCount: 1,
      existingTaskTypes: [TaskType.UNCONFIRMED_FACT],
    });
  });

  test('parseAdvisorySuggestions validates TaskType, drops existing/unknown types, validates DocumentType, trims, and caps at 3', () => {
    const existing = new Set<string>([TaskType.MISSING_SALARY_CERTIFICATE]);
    const payload = JSON.stringify({
      suggestions: [
        {
          taskType: TaskType.MISSING_SALARY_CERTIFICATE,
          title: 'Duplicate salary warning',
          description: 'Should be skipped because it is already in existingTaskTypes.',
        },
        {
          taskType: 'INVENTED_TASK_TYPE',
          title: 'Bogus type',
          description: 'Should be dropped.',
        },
        {
          taskType: TaskType.MISSING_FREELANCE_DOCUMENT,
          title: `  ${'A'.repeat(160)}  `,
          description: `  ${'B'.repeat(450)}  `,
          relatedDocumentType: DocumentType.FREELANCE_INVOICE,
        },
        {
          taskType: TaskType.MISSING_RESIDENCE_INFO,
          title: 'Confirm cross-border residence certificate',
          description: 'Verify residence details.',
          relatedDocumentType: 'NON_EXISTENT_DOC_TYPE',
        },
        {
          taskType: TaskType.MISSING_SPOUSE_INCOME,
          title: 'Check spouse income certificates',
          description: 'Ensure both spouses have confirmed certificates.',
        },
        {
          taskType: TaskType.RETURN_APPROVAL_REQUIRED,
          title: 'Fourth valid item exceeding cap',
          description: 'Should be dropped due to max 3 cap.',
        },
      ],
    });

    const parsed = parseAdvisorySuggestions(payload, existing);
    assert.equal(parsed.length, 3);
    assert.equal(parsed[0].taskType, TaskType.MISSING_FREELANCE_DOCUMENT);
    assert.equal(parsed[0].title.length, 140);
    assert.equal(parsed[0].description.length, 400);
    assert.equal(parsed[0].relatedDocumentType, DocumentType.FREELANCE_INVOICE);

    assert.equal(parsed[1].taskType, TaskType.MISSING_RESIDENCE_INFO);
    assert.equal(parsed[1].relatedDocumentType, undefined);

    assert.equal(parsed[2].taskType, TaskType.MISSING_SPOUSE_INCOME);
  });
});

describe('MissingInfoAdvisorService — return.missing_information route', () => {
  test('returns [] with zero modelInvoker calls when route points to builtin-rule-parser', async () => {
    const builtinParser = makeCallableModel({
      id: 'builtin-rule-parser',
      capabilities: ['TEXT'],
      permittedDataClass: 'CUSTOMER_DOCUMENT',
      endpointUrl: undefined,
      isCustom: false,
      runtimeKind: 'IN_PROCESS',
    });

    let calls = 0;
    const advisor = new MissingInfoAdvisorService(
      makeAdminStub([makeRoute('builtin-rule-parser')], [builtinParser]),
      async () => {
        calls += 1;
        return null;
      },
    );

    const suggestions = await advisor.suggestAdvisoryTasks(SAMPLE_READINESS_INPUT);
    assert.deepEqual(suggestions, []);
    assert.equal(calls, 0);
  });

  test('calls routed REDACTED_CUSTOMER TEXT model with route timeoutMs, decrypted key, and zero-PII prompt', async () => {
    const redactedTextModel = makeCallableModel({
      id: 'mdl-advisor-redacted',
      displayName: 'Advisor LLM',
      capabilities: ['TEXT'],
      permittedDataClass: 'REDACTED_CUSTOMER',
      decryptedApiKey: 'sk-advisor-secret',
    });

    const calls: AiInferenceRequest[] = [];
    const advisor = new MissingInfoAdvisorService(
      makeAdminStub([makeRoute(redactedTextModel.id, { timeoutMs: 14_000 })], [redactedTextModel]),
      async (req) => {
        calls.push(req);
        return JSON.stringify({
          suggestions: [
            {
              taskType: TaskType.MISSING_FREELANCE_DOCUMENT,
              title: 'Upload freelance client invoices',
              description: 'Freelance income is flagged but no freelance income category is confirmed.',
              relatedDocumentType: DocumentType.FREELANCE_INVOICE,
            },
            {
              taskType: 'UNKNOWN_TYPE',
              title: 'Drop me',
              description: 'Invalid enum must be filtered.',
            },
            {
              taskType: TaskType.UNCONFIRMED_FACT,
              title: 'Already present',
              description: 'Duplicate of existingTaskTypes must be filtered.',
            },
          ],
        });
      },
    );

    const suggestions = await advisor.suggestAdvisoryTasks(SAMPLE_READINESS_INPUT);

    assert.equal(calls.length, 1);
    assert.equal(calls[0].model.id, redactedTextModel.id);
    assert.equal(calls[0].model.decryptedApiKey, 'sk-advisor-secret');
    assert.equal(calls[0].timeoutMs, 14_000);
    assert.equal(calls[0].images, undefined);
    assert.match(calls[0].prompt, /"taxClass":"CLASS_2"/);
    assert.match(calls[0].prompt, /"hasFreelanceIncome":true/);

    assert.equal(suggestions.length, 1);
    assert.equal(suggestions[0].taskType, TaskType.MISSING_FREELANCE_DOCUMENT);
    assert.equal(suggestions[0].relatedDocumentType, DocumentType.FREELANCE_INVOICE);
  });

  test('blocks PUBLIC model assigned to return.missing_information via M3 data-class fence', async () => {
    const publicModel = makeCallableModel({
      id: 'mdl-public-advisor',
      capabilities: ['TEXT'],
      permittedDataClass: 'PUBLIC',
      decryptedApiKey: 'sk-public-must-not-run',
    });

    let calls = 0;
    const advisor = new MissingInfoAdvisorService(
      makeAdminStub([makeRoute(publicModel.id)], [publicModel]),
      async () => {
        calls += 1;
        return JSON.stringify({
          suggestions: [
            {
              taskType: TaskType.MISSING_FREELANCE_DOCUMENT,
              title: 'Should never be returned',
              description: 'Blocked by M3.',
            },
          ],
        });
      },
    );

    const suggestions = await advisor.suggestAdvisoryTasks(SAMPLE_READINESS_INPUT);
    assert.deepEqual(suggestions, []);
    assert.equal(calls, 0);
  });

  test('QuestionnaireService emits AI advisory tasks as INFO only, preserving completionScore and redacting all PII', async () => {
    const advisorModel = makeCallableModel({
      id: 'mdl-questionnaire-advisor',
      capabilities: ['TEXT'],
      permittedDataClass: 'REDACTED_CUSTOMER',
      decryptedApiKey: 'sk-q-advisor',
    });

    const recordedPrompts: string[] = [];
    const advisor = new MissingInfoAdvisorService(
      makeAdminStub([makeRoute(advisorModel.id)], [advisorModel]),
      async (req) => {
        recordedPrompts.push(req.prompt);
        return JSON.stringify({
          suggestions: [
            {
              taskType: TaskType.MISSING_FREELANCE_DOCUMENT,
              title: 'Add freelance business invoices',
              description: 'Freelance flag is active without confirmed freelance facts.',
              relatedDocumentType: DocumentType.FREELANCE_INVOICE,
            },
          ],
        });
      },
    );

    const createdItems: Array<Record<string, unknown>> = [];
    let updatedCompletionScore: number | null = null;
    const prismaStub = {
      taxYearWorkspace: {
        findUnique: async () => ({
          id: 'ws-pii-test',
          taxYear: 2025,
          taxClass: 'CLASS_2',
          residenceStatus: 'RESIDENT',
          household: {
            name: 'Famille Secret-Nom',
            members: [
              { userId: 'u-1', user: { email: 'alice.secret@example.lu' } },
              { userId: 'u-2', user: { email: 'bob.secret@example.lu' } },
            ],
          },
          confirmedFacts: [
            {
              id: 'fact-1',
              category: 'EMPLOYMENT_INCOME',
              amount: '88500.00',
              description: 'Employer SecretBank SA 88500 EUR',
            },
          ],
          extractedFacts: [],
        }),
        update: async ({ data }: { data: { completionScore: number } }) => {
          updatedCompletionScore = data.completionScore;
          return {};
        },
      },
      missingInformationItem: {
        findMany: async ({ where }: { where: { isResolved?: boolean } }) => {
          if (where.isResolved === true) return [];
          return createdItems.map((item, idx) => ({
            id: `task-${idx}`,
            workspaceId: 'ws-pii-test',
            isResolved: false,
            assignedToUserId: null,
            relatedFactId: null,
            createdAt: new Date('2026-09-01T00:00:00.000Z'),
            resolvedAt: null,
            ...item,
          }));
        },
        deleteMany: async () => ({ count: 0 }),
        create: async ({ data }: { data: Record<string, unknown> }) => {
          createdItems.push(data);
          return data;
        },
      },
      taxProfile: {
        upsert: async () => ({}),
      },
    };

    const returnApprovalsStub = {
      invalidateForChange: async () => {},
    };

    const service = new QuestionnaireService(
      prismaStub as never,
      returnApprovalsStub as never,
      advisor,
    );

    const profileInput = {
      maritalStatus: 'MARRIED' as const,
      hasEmploymentIncome: true,
      hasPensionIncome: false,
      hasPrimaryResidenceMortgage: true,
      hasLifeInsuranceOrPensionPlan: false,
      hasDonations: false,
      hasFreelanceIncome: true,
      childrenCount: 1,
      notes: 'Secret taxpayer note Jean-Luc 123456 EUR at Acme Corp',
    };

    // First save returns immediately (deterministic tasks only) and schedules inference.
    const firstResult = await service.saveProfile('ws-pii-test', 'u-1', profileInput);
    assert.equal(
      firstResult.readiness.tasks.some((t) => t.taskType === TaskType.MISSING_FREELANCE_DOCUMENT),
      false,
    );
    await advisor.flushPending();

    // Next evaluation picks up the cached advisory suggestion without a second model call.
    createdItems.length = 0;
    const result = await service.saveProfile('ws-pii-test', 'u-1', profileInput);

    assert.equal(recordedPrompts.length, 1);
    const prompt = recordedPrompts[0];
    assert.equal(prompt.includes('Secret-Nom'), false);
    assert.equal(prompt.includes('alice.secret@example.lu'), false);
    assert.equal(prompt.includes('bob.secret@example.lu'), false);
    assert.equal(prompt.includes('SecretBank'), false);
    assert.equal(prompt.includes('88500'), false);
    assert.equal(prompt.includes('Jean-Luc'), false);
    assert.equal(prompt.includes('123456'), false);
    assert.equal(prompt.includes('Acme Corp'), false);

    // Deterministic WARNING (MISSING_MORTGAGE_CERTIFICATE -> -15 => 85) + AI INFO (0 penalty).
    assert.equal(updatedCompletionScore, 85);
    assert.equal(result.readiness.completionScore, 85);

    const advisoryItem = createdItems.find(
      (item) => item.taskType === TaskType.MISSING_FREELANCE_DOCUMENT,
    );
    assert.ok(advisoryItem);
    assert.equal(advisoryItem.severity, TaskSeverity.INFO);
  });

  test('QuestionnaireService.getProfileAndTasks never blocks on a slow or hanging advisory model', async () => {
    const hangingModel = makeCallableModel({
      id: 'mdl-lmstudio-text',
      providerType: 'LOCAL',
      capabilities: ['TEXT'],
      permittedDataClass: 'CUSTOMER_DOCUMENT',
      endpointUrl: 'http://127.0.0.1:1234/v1',
    });

    let invocations = 0;
    const advisor = new MissingInfoAdvisorService(
      makeAdminStub([makeRoute(hangingModel.id, { timeoutMs: 180_000 })], [hangingModel]),
      () => {
        invocations += 1;
        return new Promise<string | null>(() => {});
      },
    );

    const prismaStub = {
      taxYearWorkspace: {
        findUnique: async () => ({
          id: 'ws-slow-llm',
          taxYear: 2025,
          taxClass: 'CLASS_1',
          residenceStatus: 'RESIDENT',
          taxProfile: null,
          household: { members: [{ userId: 'u-1' }] },
          confirmedFacts: [],
          extractedFacts: [],
        }),
        update: async () => ({}),
      },
      missingInformationItem: {
        findMany: async () => [],
        deleteMany: async () => ({ count: 0 }),
        create: async ({ data }: { data: Record<string, unknown> }) => data,
      },
    };

    const service = new QuestionnaireService(
      prismaStub as never,
      { invalidateForChange: async () => {} } as never,
      advisor,
    );

    let timer: NodeJS.Timeout | undefined;
    const outcome = await Promise.race([
      service.getProfileAndTasks('ws-slow-llm').then(() => 'loaded' as const),
      new Promise<'timed-out'>((resolve) => {
        timer = setTimeout(() => resolve('timed-out'), 1_000);
      }),
    ]);
    clearTimeout(timer);

    assert.equal(outcome, 'loaded', 'Tax Profile must load without waiting for LLM inference');
    assert.equal(invocations, 1, 'Advisory inference is still scheduled in the background');
  });
});
