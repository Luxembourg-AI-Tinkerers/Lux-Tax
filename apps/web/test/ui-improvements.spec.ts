/**
 * Verifies the site-wide UI & UX improvements:
 *  - AdminConsoleView shows an honest "Administrator Access Required" gate on 403
 *    instead of printing a fake HEALTHY status and zero counters.
 *  - AssessmentView alerts the user when the workspace still needs approval before
 *    recording a filing.
 *  - ConfirmDialog exposes an accessible alertdialog that closes on Escape.
 */
import './support/render-harness';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import React from 'react';

import {
  TaxResidence,
  WorkspaceStatus,
  type ExtractedBulletinCandidateDto,
  type TaxYearWorkspaceDto,
} from '@luxtax/contracts';
import { AdminConsoleView } from '../src/components/AdminConsoleView';
import { AssessmentView } from '../src/components/AssessmentView';
import { NotificationCenter } from '../src/components/NotificationCenter';
import { WorkspaceShell } from '../src/components/WorkspaceShell';
import { ConfirmDialog } from '../src/components/ui/ConfirmDialog';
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

const originalFetch = globalThis.fetch;
const originalFileReader = (globalThis as { FileReader?: unknown }).FileReader;
const globals = globalThis as Record<string, unknown>;
const savedWindow = globals.window;
const savedDocument = globals.document;
const savedLocalStorage = globals.localStorage;
const savedNextParams = globals.__nextParams;
const savedNextRouter = globals.__nextRouter;

const apiRestores: Array<() => void> = [];

function stubApiMethod<K extends keyof typeof apiClient>(
  method: K,
  impl: (typeof apiClient)[K],
) {
  const original = apiClient[method];
  (apiClient as unknown as Record<string, unknown>)[method as string] = impl;
  apiRestores.push(() => {
    (apiClient as unknown as Record<string, unknown>)[method as string] = original;
  });
}

class StubBulletinFileReader {
  result: string | null = null;
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;

  readAsDataURL(): void {
    this.result = 'data:application/pdf;base64,JVBERi0xLjQK';
    this.onload?.();
  }
}

afterEach(() => {
  while (apiRestores.length > 0) {
    apiRestores.pop()?.();
  }
  globalThis.fetch = originalFetch;
  (globalThis as { FileReader?: unknown }).FileReader = originalFileReader;
  globals.window = savedWindow;
  globals.document = savedDocument;
  globals.localStorage = savedLocalStorage;
  globals.__nextParams = savedNextParams;
  globals.__nextRouter = savedNextRouter;
});

function installStorage() {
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

describe('AdminConsoleView — honest 403 gate', () => {
  it('shows Administrator Access Required instead of HEALTHY when endpoints return 403', async () => {
    installStorage();
    (globalThis as { fetch: unknown }).fetch = async () => ({
      ok: false,
      status: 403,
      statusText: 'Forbidden',
      json: async () => ({ message: 'Administrator access required' }),
    });

    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(AdminConsoleView));
    });

    const text = textOf(renderer!.toJSON()).join(' ');
    assert.match(text, /Administrator Access Required/);
    assert.ok(!text.includes('HEALTHY'), 'must not claim HEALTHY when admin access is denied');
    TestRenderer.act(() => renderer!.unmount());
  });
});

describe('AssessmentView — approval prerequisite banner', () => {
  it('warns when the workspace is not yet approved before recording a filing', async () => {
    installStorage();
    (globalThis as { fetch: unknown }).fetch = async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => null,
    });

    let navigated = 0;
    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(
        React.createElement(AssessmentView, {
          workspace: {
            id: 'ws-1',
            householdId: 'hh-1',
            taxYear: 2025,
            status: WorkspaceStatus.COLLECTING,
            completionScore: 40,
            activeReturnVersion: 1,
            residenceStatus: TaxResidence.RESIDENT,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
          },
          onRefresh: () => {},
          onNavigateToFiling: () => {
            navigated += 1;
          },
        }),
      );
    });

    const tree = nodes(renderer!.toJSON());
    const text = textOf(renderer!.toJSON()).join(' ');
    assert.match(text, /Approval required before filing/);

    const goButton = tree.find(
      (n) => n.type === 'button' && textOf(n).join('').includes('Go to Approvals'),
    );
    assert.ok(goButton, 'expected Go to Approvals button');
    await TestRenderer.act(async () => {
      (goButton!.props.onClick as () => void)();
    });
    assert.equal(navigated, 1);

    TestRenderer.act(() => renderer!.unmount());
  });

  it('pre-fills assessment fields from bulletin upload without calling importAssessment and exposes focus-within ring', async () => {
    installStorage();
    (globalThis as { FileReader?: unknown }).FileReader = StubBulletinFileReader;

    let importCalls = 0;
    stubApiMethod('getAssessment', async () => ({ status: 200, data: null }));
    stubApiMethod('getFilingRecord', async () => ({ status: 200, data: null }));
    stubApiMethod('importAssessment', async () => {
      importCalls += 1;
      return { status: 201, data: undefined };
    });
    stubApiMethod('extractAssessmentBulletin', async () => ({
      status: 200,
      data: {
        source: 'VISION',
        modelUsed: 'qwen/qwen3-vl-4b',
        confidence: 0.96,
        bulletinDate: '2026-07-15',
        assessedTaxableIncome: '61500.00',
        assessedTaxDue: '9420.50',
        lineNotes: ['Bulletin notice dated 15.07.2026', 'Taxable income 61,500.00 EUR'],
        reason: null,
      } satisfies ExtractedBulletinCandidateDto,
    }));

    const workspace: TaxYearWorkspaceDto = {
      id: 'ws-bulletin-1',
      householdId: 'hh-1',
      taxYear: 2025,
      status: WorkspaceStatus.FILED,
      completionScore: 100,
      activeReturnVersion: 1,
      residenceStatus: TaxResidence.RESIDENT,
      createdAt: '2026-01-01T00:00:00.000Z',
      updatedAt: '2026-01-01T00:00:00.000Z',
    };

    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(
        React.createElement(AssessmentView, {
          workspace,
          onRefresh: () => {},
        }),
      );
    });
    try {
      const uploadLabel = nodes(renderer!.toJSON()).find(
        (n) => n.type === 'label' && n.props.htmlFor === 'assessment-bulletin-upload',
      );
      assert.ok(uploadLabel, 'expected bulletin upload label');
      const labelClass = String(uploadLabel!.props.className ?? '');
      assert.match(labelClass, /focus-within:ring-2/);
      assert.match(labelClass, /dark:focus-within:ring-/);

      const fileInput = nodes(renderer!.toJSON()).find(
        (n) => n.type === 'input' && n.props.id === 'assessment-bulletin-upload',
      );
      assert.ok(fileInput, 'expected #assessment-bulletin-upload input');

      await TestRenderer.act(async () => {
        await (fileInput!.props.onChange as (e: unknown) => Promise<void> | void)({
          target: {
            value: 'C:\\fakepath\\bulletin-2025.pdf',
            files: [{ name: 'bulletin-2025.pdf', type: 'application/pdf' }],
          },
        });
      });

      const tree = nodes(renderer!.toJSON());
      const dateInput = tree.find((n) => n.type === 'input' && n.props.id === 'assessment-bulletin-date');
      const incomeInput = tree.find((n) => n.type === 'input' && n.props.id === 'assessment-income');
      const taxInput = tree.find((n) => n.type === 'input' && n.props.id === 'assessment-tax-due');

      assert.equal(dateInput!.props.value, '2026-07-15');
      assert.equal(incomeInput!.props.value, '61500.00');
      assert.equal(taxInput!.props.value, '9420.50');

      const statusBanner = tree.find((n) => n.props.role === 'status');
      assert.ok(statusBanner, 'expected extraction status banner');
      assert.match(textOf(statusBanner).join(' '), /Source:\s+VISION/);
      assert.match(textOf(statusBanner).join(' '), /qwen\/qwen3-vl-4b/);
      assert.equal(importCalls, 0, 'Principle 4: bulletin pre-fill must never auto-import assessment');
    } finally {
      TestRenderer.act(() => renderer?.unmount());
    }
  });

  it('suppresses stale bulletin extraction results when workspace.id changes mid-flight', async () => {
    installStorage();
    (globalThis as { FileReader?: unknown }).FileReader = StubBulletinFileReader;

    let resolvePendingExtraction:
      | ((value: { status: number; data: ExtractedBulletinCandidateDto }) => void)
      | undefined;

    stubApiMethod('getAssessment', async () => ({ status: 200, data: null }));
    stubApiMethod('getFilingRecord', async () => ({ status: 200, data: null }));
    stubApiMethod(
      'extractAssessmentBulletin',
      () =>
        new Promise((resolve) => {
          resolvePendingExtraction = resolve as typeof resolvePendingExtraction;
        }),
    );

    const ws1: TaxYearWorkspaceDto = {
      id: 'ws-year-2024',
      householdId: 'hh-1',
      taxYear: 2024,
      status: WorkspaceStatus.FILED,
      completionScore: 100,
      activeReturnVersion: 1,
      residenceStatus: TaxResidence.RESIDENT,
      createdAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-01-01T00:00:00.000Z',
    };
    const ws2: TaxYearWorkspaceDto = {
      ...ws1,
      id: 'ws-year-2025',
      taxYear: 2025,
    };

    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(
        React.createElement(AssessmentView, {
          workspace: ws1,
          onRefresh: () => {},
        }),
      );
    });
    try {
      const fileInput = nodes(renderer!.toJSON()).find(
        (n) => n.type === 'input' && n.props.id === 'assessment-bulletin-upload',
      );
      assert.ok(fileInput);

      await TestRenderer.act(async () => {
        (fileInput!.props.onChange as (e: unknown) => void)({
          target: {
            value: 'C:\\fakepath\\old-bulletin.pdf',
            files: [{ name: 'old-bulletin.pdf', type: 'application/pdf' }],
          },
        });
      });

      assert.ok(resolvePendingExtraction, 'expected pending extractAssessmentBulletin promise');
      assert.match(textOf(renderer!.toJSON()).join(' '), /Reading ACD Bulletin\.\.\./);

      // Switch workspace while extraction is still pending
      await TestRenderer.act(async () => {
        (renderer as unknown as { update: (el: React.ReactElement) => void }).update(
          React.createElement(AssessmentView, {
            workspace: ws2,
            onRefresh: () => {},
          }),
        );
      });

      assert.equal(
        textOf(renderer!.toJSON()).join(' ').includes('Reading ACD Bulletin...'),
        false,
        'extracting indicator must reset on workspace switch',
      );

      // Now resolve the stale 2024 extraction promise
      await TestRenderer.act(async () => {
        resolvePendingExtraction!({
          status: 200,
          data: {
            source: 'VISION',
            modelUsed: 'stale-model',
            confidence: 0.9,
            bulletinDate: '2025-11-20',
            assessedTaxableIncome: '99999.00',
            assessedTaxDue: '18888.00',
            lineNotes: ['Stale 2024 note'],
            reason: null,
          },
        });
        await Promise.resolve();
      });

      const treeAfter = nodes(renderer!.toJSON());
      const dateAfter = treeAfter.find((n) => n.type === 'input' && n.props.id === 'assessment-bulletin-date');
      const incomeAfter = treeAfter.find((n) => n.type === 'input' && n.props.id === 'assessment-income');
      const taxAfter = treeAfter.find((n) => n.type === 'input' && n.props.id === 'assessment-tax-due');

      assert.equal(dateAfter!.props.value, '2026-09-01');
      assert.equal(incomeAfter!.props.value, '');
      assert.equal(taxAfter!.props.value, '');
      assert.equal(textOf(renderer!.toJSON()).join(' ').includes('stale-model'), false);
      assert.equal(textOf(renderer!.toJSON()).join(' ').includes('Stale 2024 note'), false);
    } finally {
      TestRenderer.act(() => renderer?.unmount());
    }
  });
});

describe('ConfirmDialog — accessible alertdialog', () => {
  it('renders alertdialog semantics and closes on Escape', async () => {
    let listener: ((e: { key: string }) => void) | undefined;
    globals.window = {
      addEventListener: (type: string, handler: (e: { key: string }) => void) => {
        if (type === 'keydown') listener = handler;
      },
      removeEventListener: () => undefined,
    };

    let cancelled = 0;
    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(
        React.createElement(ConfirmDialog, {
          isOpen: true,
          title: 'Delete item?',
          description: 'This cannot be undone.',
          onConfirm: () => {},
          onCancel: () => {
            cancelled += 1;
          },
        }),
      );
    });

    const tree = nodes(renderer!.toJSON());
    const dialog = tree.find((n) => n.props.role === 'alertdialog');
    assert.ok(dialog, 'missing role="alertdialog"');
    assert.equal(dialog!.props['aria-modal'], 'true');

    await TestRenderer.act(async () => {
      listener?.({ key: 'Escape' });
    });
    assert.equal(cancelled, 1);

    TestRenderer.act(() => renderer!.unmount());
  });
});

describe('WorkspaceShell — sidebar and responsive mobile dock', () => {
  it('renders grouped sidebar navigation and mobile bottom dock instead of top nav tabs', async () => {
    installStorage();
    globals.__nextParams = { householdId: 'hh-1' };
    globals.__nextRouter = { push: () => undefined, replace: () => undefined };
    let selectedTab = 'overview';
    let renderer: ReturnType<typeof TestRenderer.create> | undefined;

    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(
        React.createElement(
          WorkspaceShell,
          {
            activeTab: 'overview',
            onSelectTab: (tab) => {
              selectedTab = tab;
            },
            householdName: 'Dupont Household',
            selectedYear: 2025,
            onSelectYear: () => {},
            workspaces: [],
            workspace: null,
            statusTone: 'neutral',
            completionScore: 45,
            hasBalance: false,
            isRefund: false,
            balanceLabel: '—',
            hasCoFiler: false,
            onOpenInvite: () => {},
            userDisplayName: 'Claire Weber',
            userEmail: 'claire@example.lu',
            userInitials: 'CW',
            onLogout: () => {},
          },
          React.createElement('div', null, 'Canvas Content'),
        ),
      );
    });

    const tree = nodes(renderer!.toJSON());
    const sidebarNav = tree.find(
      (n) => n.type === 'nav' && n.props['aria-label'] === 'Workspace sections',
    );
    const mobileDock = tree.find(
      (n) => n.type === 'nav' && n.props['aria-label'] === 'Mobile navigation dock',
    );
    const oldTablist = tree.find((n) => n.props.role === 'tablist');

    assert.ok(sidebarNav, 'expected left sidebar navigation landmark');
    assert.ok(mobileDock, 'expected responsive mobile bottom navigation dock');
    assert.equal(oldTablist, undefined, 'top horizontal tablist must be removed');

    const docsButton = tree.find(
      (n) => n.type === 'button' && textOf(n).join('').includes('Document Vault'),
    );
    assert.ok(docsButton, 'expected Document Vault nav button in sidebar');
    await TestRenderer.act(async () => {
      (docsButton!.props.onClick as () => void)();
    });
    assert.equal(selectedTab, 'documents');

    TestRenderer.act(() => renderer!.unmount());
  });
});

describe('NotificationCenter — live deliveryChannels status copy', () => {
  function setupNotificationBrowser(deliveryChannels: {
    outboxEnabled: boolean;
    emailConfigured: boolean;
    pushConfigured: boolean;
  }) {
    installStorage();
    globals.document = {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
    };
    globals.__nextParams = { householdId: 'hh-1' };
    globals.__nextRouter = { push: () => undefined, replace: () => undefined };

    (globalThis as { fetch: unknown }).fetch = async (url: unknown) => {
      const target = String(url);
      if (target.includes('/notifications/preferences')) {
        return {
          ok: true,
          status: 200,
          statusText: 'OK',
          json: async () => ({
            id: 'pref-1',
            userId: 'user-1',
            householdId: 'hh-1',
            emailEnabled: true,
            pushEnabled: true,
            mutedTypes: [],
            deliveryChannels,
          }),
        };
      }
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        json: async () => ({ items: [], unreadCount: 0 }),
      };
    };
  }

  async function openPreferencesPanel() {
    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(React.createElement(NotificationCenter, { workspaceId: 'ws-1' }));
    });

    const bellButton = nodes(renderer!.toJSON()).find(
      (n) => n.type === 'button' && n.props['aria-label'] === 'Notifications',
    );
    assert.ok(bellButton, 'expected Notifications bell button');
    await TestRenderer.act(async () => {
      (bellButton!.props.onClick as () => void)();
    });

    const prefsButton = nodes(renderer!.toJSON()).find(
      (n) => n.type === 'button' && textOf(n).join('').includes('Preferences'),
    );
    assert.ok(prefsButton, 'expected Preferences button');
    await TestRenderer.act(async () => {
      await (prefsButton!.props.onClick as () => Promise<void>)();
    });

    return {
      text: textOf(renderer!.toJSON()).join(' '),
      unmount: () => TestRenderer.act(() => renderer!.unmount()),
    };
  }

  it('shows active email outbox and operator-disabled push copy when email is live and push is off', async () => {
    setupNotificationBrowser({
      outboxEnabled: true,
      emailConfigured: true,
      pushConfigured: false,
    });
    const view = await openPreferencesPanel();
    try {
      assert.match(view.text, /Active — email delivery via server outbox is enabled\./);
      assert.match(
        view.text,
        /Saved as preference; server push outbox delivery is currently disabled by operator\./,
      );
      assert.match(view.text, /outbox is active/i);
      assert.ok(!/not implemented/i.test(view.text), 'must never render stale "not implemented" copy');
      assert.ok(
        !/stored as preferences only/i.test(view.text),
        'must never render stale "stored as preferences only" copy',
      );
    } finally {
      view.unmount();
    }
  });

  it('shows disabled operator outbox copy and active push copy accurately across states', async () => {
    setupNotificationBrowser({
      outboxEnabled: false,
      emailConfigured: false,
      pushConfigured: false,
    });
    const disabledView = await openPreferencesPanel();
    try {
      assert.match(
        disabledView.text,
        /Saved as preference; server email outbox delivery is currently disabled by operator\./,
      );
      assert.match(
        disabledView.text,
        /Saved as preference; server push outbox delivery is currently disabled by operator\./,
      );
      assert.match(disabledView.text, /in-app-only mode/i);
      assert.ok(!/not implemented/i.test(disabledView.text));
    } finally {
      disabledView.unmount();
    }

    setupNotificationBrowser({
      outboxEnabled: true,
      emailConfigured: true,
      pushConfigured: true,
    });
    const bothActiveView = await openPreferencesPanel();
    try {
      assert.match(bothActiveView.text, /Active — email delivery via server outbox is enabled\./);
      assert.match(bothActiveView.text, /Active — push delivery via server outbox is enabled\./);
      assert.ok(!/not implemented/i.test(bothActiveView.text));
    } finally {
      bothActiveView.unmount();
    }
  });
});
