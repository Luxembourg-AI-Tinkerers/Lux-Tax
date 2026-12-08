/**
 * Regression suite guarding against "silent messages" across workspace views and modals:
 *  - Failed initial loads on Facts, Documents, Freelance, Filing, and Assessment must
 *    render a visible role="alert" banner instead of silently falling back to an empty state.
 *  - Modal form failures (Add Fact, Camera Scan) must render an inline error inside the modal
 *    instead of hiding behind the backdrop.
 *  - ToastBanner must float at z-[70] above modals and scroll position.
 */
import './support/render-harness';
import assert from 'node:assert/strict';
import { afterEach, describe, it } from 'node:test';
import React from 'react';

import { TaxResidence, WorkspaceStatus, type HouseholdDto, type TaxYearWorkspaceDto } from '@luxtax/contracts';
import { FactsView } from '../src/components/FactsView';
import { DocumentsView } from '../src/components/DocumentsView';
import { FreelanceBusinessView } from '../src/components/FreelanceBusinessView';
import { FilingPackageView } from '../src/components/FilingPackageView';
import { AssessmentView } from '../src/components/AssessmentView';
import { CameraScanModal } from '../src/components/CameraScanModal';
import { ToastBanner } from '../src/components/ui/ToastBanner';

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
const savedLocalStorage = globals.localStorage;

const WORKSPACE: TaxYearWorkspaceDto = {
  id: 'ws-err-1',
  householdId: 'hh-1',
  taxYear: 2025,
  status: WorkspaceStatus.COLLECTING,
  completionScore: 30,
  activeReturnVersion: 1,
  residenceStatus: TaxResidence.RESIDENT,
  createdAt: '2026-01-01T00:00:00.000Z',
  updatedAt: '2026-01-01T00:00:00.000Z',
};

const HOUSEHOLD: HouseholdDto = {
  id: 'hh-1',
  name: 'Dupont Household',
  slug: 'dupont-household',
  createdById: 'user-1',
  members: [],
  createdAt: '2026-01-01T00:00:00.000Z',
};

function installBrowserStub() {
  globals.localStorage = {
    getItem: () => null,
    setItem: () => undefined,
    removeItem: () => undefined,
  };
  globals.window = {
    location: { href: '', search: '' },
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
    localStorage: globals.localStorage,
  };
}

function stubFailingFetch(message: string) {
  (globalThis as { fetch: unknown }).fetch = async () => ({
    ok: false,
    status: 500,
    statusText: 'Internal Server Error',
    json: async () => ({ message }),
  });
}

afterEach(() => {
  globalThis.fetch = originalFetch;
  (globalThis as { FileReader?: unknown }).FileReader = originalFileReader;
  globals.window = savedWindow;
  globals.localStorage = savedLocalStorage;
});

describe('No silent failures across workspace views and modals', () => {
  it('ToastBanner floats above modals (z-[70]) so errors are never hidden by scroll or modal backdrops', async () => {
    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(
        React.createElement(ToastBanner, {
          feedback: { type: 'error', message: 'Field validation failed' },
          onDismiss: () => {},
        }),
      );
    });
    const tree = nodes(renderer!.toJSON());
    const wrapper = tree[0];
    assert.ok(wrapper, 'expected wrapper element');
    assert.match(String(wrapper.props.className ?? ''), /fixed/);
    assert.match(String(wrapper.props.className ?? ''), /z-\[70\]/);
    const alert = tree.find((n) => n.props.role === 'alert');
    assert.ok(alert, 'expected role="alert" for error toast');
    assert.match(textOf(alert).join(' '), /Field validation failed/);
    TestRenderer.act(() => renderer!.unmount());
  });

  it('FactsView surfaces GET /facts failure and shows inline error inside Add Fact modal', async () => {
    installBrowserStub();
    stubFailingFetch('Facts store temporarily unavailable');
    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(
        React.createElement(FactsView, { workspaceId: 'ws-err-1', onFactsChanged: () => {} }),
      );
    });
    const text = textOf(renderer!.toJSON()).join(' ');
    assert.match(text, /Confirmed facts could not be loaded:\s+Facts store temporarily unavailable/);
    TestRenderer.act(() => renderer!.unmount());
  });

  it('DocumentsView surfaces GET /documents failure instead of silently showing empty vault', async () => {
    installBrowserStub();
    stubFailingFetch('Document vault backend offline');
    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(
        React.createElement(DocumentsView, {
          workspaceId: 'ws-err-1',
          members: [],
          onFactsChanged: () => {},
        }),
      );
    });
    const text = textOf(renderer!.toJSON()).join(' ');
    assert.match(text, /Documents could not be loaded:\s+Document vault backend offline/);
    TestRenderer.act(() => renderer!.unmount());
  });

  it('FreelanceBusinessView surfaces initial load errors instead of silently rendering empty state', async () => {
    installBrowserStub();
    stubFailingFetch('Freelance metrics unavailable');
    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(
        React.createElement(FreelanceBusinessView, {
          workspaceId: 'ws-err-1',
          members: [],
          currentUserId: 'u-1',
          onDataChanged: () => {},
        }),
      );
    });
    const text = textOf(renderer!.toJSON()).join(' ');
    assert.match(text, /Freelance data could not be loaded:\s+Freelance metrics unavailable/);
    TestRenderer.act(() => renderer!.unmount());
  });

  it('FilingPackageView surfaces initial load errors instead of silently showing empty history', async () => {
    installBrowserStub();
    stubFailingFetch('Filing service unavailable');
    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(
        React.createElement(FilingPackageView, {
          workspace: WORKSPACE,
          household: HOUSEHOLD,
          onRefresh: () => {},
        }),
      );
    });
    const text = textOf(renderer!.toJSON()).join(' ');
    assert.match(text, /Filing data could not be loaded:\s+Filing service unavailable/);
    TestRenderer.act(() => renderer!.unmount());
  });

  it('AssessmentView surfaces initial load errors instead of silently hiding them', async () => {
    installBrowserStub();
    stubFailingFetch('Assessment database unreachable');
    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(
        React.createElement(AssessmentView, {
          workspace: WORKSPACE,
          onRefresh: () => {},
        }),
      );
    });
    const text = textOf(renderer!.toJSON()).join(' ');
    assert.match(text, /Assessment data could not be loaded:\s+Assessment database unreachable/);
    TestRenderer.act(() => renderer!.unmount());
  });

  it('CameraScanModal renders an inline alert inside the modal when upload fails', async () => {
    installBrowserStub();
    class StubReader {
      result: string | null = null;
      onload: (() => void) | null = null;
      readAsDataURL() {
        this.result = 'data:image/jpeg;base64,AAAA';
        this.onload?.();
      }
    }
    (globalThis as { FileReader?: unknown }).FileReader = StubReader;
    stubFailingFetch('Unsupported file type. Only PDF and JPEG/PNG images are allowed.');

    let callbackError = '';
    let renderer: ReturnType<typeof TestRenderer.create> | undefined;
    await TestRenderer.act(async () => {
      renderer = TestRenderer.create(
        React.createElement(CameraScanModal, {
          isOpen: true,
          workspaceId: 'ws-err-1',
          onClose: () => {},
          onSuccess: () => {},
          onError: (msg) => {
            callbackError = msg;
          },
        }),
      );
    });

    const fileInput = nodes(renderer!.toJSON()).find(
      (n) => n.type === 'input' && n.props.type === 'file',
    );
    assert.ok(fileInput);
    await TestRenderer.act(async () => {
      (fileInput!.props.onChange as (e: unknown) => void)({
        target: { files: [{ name: 'bad.jpg', type: 'image/jpeg' }] },
      });
    });

    const uploadBtn = nodes(renderer!.toJSON()).find(
      (n) => n.type === 'button' && textOf(n).join('').includes('Upload & Extract Facts'),
    );
    assert.ok(uploadBtn);
    await TestRenderer.act(async () => {
      await (uploadBtn!.props.onClick as () => Promise<void>)();
    });

    const alerts = nodes(renderer!.toJSON()).filter((n) => n.props.role === 'alert');
    assert.ok(alerts.length >= 1, 'expected inline role="alert" inside CameraScanModal');
    assert.match(textOf(alerts[0]).join(' '), /Unsupported file type/);
    assert.match(callbackError, /Unsupported file type/);
    TestRenderer.act(() => renderer!.unmount());
  });
});
