'use client';

import React, { useState, useEffect, useRef } from 'react';
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  CalendarPlus,
  CheckCircle2,
  Clock,
  FileSearch,
  Loader2,
  Lock,
  RefreshCw,
  Save,
  UploadCloud,
} from 'lucide-react';
import { HelpTip } from './HelpTip';
import { apiClient } from '../lib/api';
import { formatEuro } from '../lib/money';
import {
  AssessmentDto,
  CreateFilingRecordDto,
  ExtractedBulletinCandidateDto,
  FilingRecordDto,
  FilingRoute,
  TaxYearWorkspaceDto,
  UpdateAssessmentFollowUpDto,
  WorkspaceStatus,
} from '@luxtax/contracts';
import { useFeedback } from '../lib/use-feedback';
import { ToastBanner } from './ui/ToastBanner';
import { ConfirmDialog } from './ui/ConfirmDialog';
import { StatusBadge } from './ui/StatusBadge';

const FILING_ROUTE_LABELS: Record<FilingRoute, string> = {
  [FilingRoute.MYGUICHET_MANUAL]: 'MyGuichet (manual entry)',
  [FilingRoute.PAPER]: 'Paper Form 100',
  [FilingRoute.OTHER]: 'Other channel',
};

/** Today as a local calendar day; `toISOString()` would shift the day around midnight. */
function todayIsoDate(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

/** The API returns ISO instants; a date input only accepts the calendar day. */
function toDateInputValue(value?: string | null): string {
  return value ? value.slice(0, 10) : '';
}

function inferBulletinMimeType(file: File): string {
  if (file.type) return file.type;
  const lower = file.name.toLowerCase();
  if (lower.endsWith('.pdf')) return 'application/pdf';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  return 'text/plain';
}

function getDeadlineStatus(isoDate: string): { label: string; tone: 'success' | 'warning' | 'danger' } | null {
  if (!isoDate) return null;
  const target = new Date(`${isoDate.slice(0, 10)}T00:00:00`);
  if (Number.isNaN(target.getTime())) return null;
  const today = new Date(`${todayIsoDate()}T00:00:00`);
  const diffDays = Math.round((target.getTime() - today.getTime()) / 86_400_000);
  if (diffDays < 0) return { label: `Expired ${Math.abs(diffDays)}d ago`, tone: 'danger' };
  if (diffDays === 0) return { label: 'Due today', tone: 'danger' };
  if (diffDays <= 14) return { label: `${diffDays}d remaining`, tone: 'warning' };
  return { label: `${diffDays}d remaining`, tone: 'success' };
}

interface AssessmentViewProps {
  workspace: TaxYearWorkspaceDto;
  onRefresh: () => void;
  onNavigateToFiling?: () => void;
}

export function AssessmentView({
  workspace,
  onRefresh,
  onNavigateToFiling,
}: AssessmentViewProps) {
  const [assessment, setAssessment] = useState<AssessmentDto | null>(null);
  const [bulletinDate, setBulletinDate] = useState('2026-09-01');
  const [assessedIncome, setAssessedIncome] = useState('');
  const [assessedTax, setAssessedTax] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [extractingBulletin, setExtractingBulletin] = useState(false);
  const [bulletinExtraction, setBulletinExtraction] = useState<ExtractedBulletinCandidateDto | null>(null);
  const [rollingOver, setRollingOver] = useState(false);
  const [showRolloverConfirm, setShowRolloverConfirm] = useState(false);
  const [loadError, setLoadError] = useState('');
  const { feedback, showFeedback, dismissFeedback } = useFeedback();

  const [filingRecord, setFilingRecord] = useState<FilingRecordDto | null>(null);
  const [filedAt, setFiledAt] = useState(todayIsoDate);
  const [filingRoute, setFilingRoute] = useState<FilingRoute>(FilingRoute.MYGUICHET_MANUAL);
  const [confirmationReference, setConfirmationReference] = useState('');
  const [filingNotes, setFilingNotes] = useState('');
  const [recording, setRecording] = useState(false);

  const [objectionDeadline, setObjectionDeadline] = useState('');
  const [followUpAt, setFollowUpAt] = useState('');
  const [isFinal, setIsFinal] = useState(false);
  const [savingFollowUp, setSavingFollowUp] = useState(false);

  const activeWorkspaceIdRef = useRef(workspace.id);
  const bulletinRequestIdRef = useRef(0);

  const loadAssessment = async (targetWorkspaceId = workspace.id) => {
    const [assessmentRes, filingRecordRes] = await Promise.all([
      apiClient.getAssessment(targetWorkspaceId),
      apiClient.getFilingRecord(targetWorkspaceId),
    ]);

    if (activeWorkspaceIdRef.current !== targetWorkspaceId) return;

    const filingErr =
      filingRecordRes.error && filingRecordRes.status !== 403 ? filingRecordRes.error : '';
    const firstError = assessmentRes.error || filingErr || '';
    setLoadError(firstError);

    if (!filingRecordRes.error) {
      setFilingRecord(filingRecordRes.data ?? null);
    }

    if (assessmentRes.data) {
      const loaded = assessmentRes.data;
      setAssessment(loaded);
      setObjectionDeadline(toDateInputValue(loaded.objectionDeadline));
      setFollowUpAt(toDateInputValue(loaded.followUpAt));
      setIsFinal(loaded.isFinal === true);
    }
  };

  useEffect(() => {
    activeWorkspaceIdRef.current = workspace.id;
    bulletinRequestIdRef.current += 1;
    setAssessment(null);
    setFilingRecord(null);
    setBulletinExtraction(null);
    setExtractingBulletin(false);
    void loadAssessment(workspace.id);
  }, [workspace.id]);

  const handleBulletinFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file || extractingBulletin) return;

    const requestWorkspaceId = workspace.id;
    const requestId = ++bulletinRequestIdRef.current;
    const isCurrentRequest = () =>
      activeWorkspaceIdRef.current === requestWorkspaceId &&
      bulletinRequestIdRef.current === requestId;

    setExtractingBulletin(true);
    setBulletinExtraction(null);

    const reader = new FileReader();
    reader.onerror = () => {
      if (!isCurrentRequest()) return;
      setExtractingBulletin(false);
      showFeedback('error', 'Failed to read the selected bulletin file.');
    };
    reader.onload = async () => {
      if (!isCurrentRequest()) return;
      try {
        const raw = typeof reader.result === 'string' ? reader.result : '';
        const commaIdx = raw.indexOf(',');
        const base64 = commaIdx >= 0 ? raw.slice(commaIdx + 1) : raw;

        const res = await apiClient.extractAssessmentBulletin(requestWorkspaceId, {
          fileName: file.name,
          mimeType: inferBulletinMimeType(file),
          fileContentBase64: base64,
        });
        if (!isCurrentRequest()) return;

        if (res.error) {
          showFeedback('error', res.error);
        } else if (res.data) {
          setBulletinExtraction(res.data);
          if (res.data.bulletinDate !== null) {
            setBulletinDate(res.data.bulletinDate);
          }
          if (res.data.assessedTaxableIncome !== null) {
            setAssessedIncome(res.data.assessedTaxableIncome);
          }
          if (res.data.assessedTaxDue !== null) {
            setAssessedTax(res.data.assessedTaxDue);
          }
        } else {
          showFeedback('error', 'The server returned an empty response while reading the bulletin.');
        }
      } catch (err: unknown) {
        if (!isCurrentRequest()) return;
        showFeedback(
          'error',
          err instanceof Error ? err.message : 'Failed to extract bulletin fields.',
        );
      } finally {
        if (isCurrentRequest()) {
          setExtractingBulletin(false);
        }
      }
    };
    reader.readAsDataURL(file);
  };

  const handleImport = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);

    const res = await apiClient.importAssessment(workspace.id, {
      taxYear: workspace.taxYear,
      bulletinDate,
      assessedTaxableIncome: assessedIncome,
      assessedTaxDue: assessedTax,
    });
    setSubmitting(false);

    if (res.error) {
      showFeedback('error', res.error);
    } else if (res.data) {
      setAssessment(res.data);
      setObjectionDeadline(toDateInputValue(res.data.objectionDeadline));
      setFollowUpAt(toDateInputValue(res.data.followUpAt));
      showFeedback('success', 'Official ACD Bulletin imported & discrepancy reconciliation generated!');
      onRefresh();
    } else {
      showFeedback('error', 'The server returned an empty response while importing the assessment.');
    }
  };

  const handleConfirmRollover = async () => {
    setRollingOver(true);
    const res = await apiClient.rolloverToNextYear(workspace.id);
    setRollingOver(false);
    setShowRolloverConfirm(false);

    if (res.error) {
      showFeedback('error', res.error);
    } else if (res.data) {
      showFeedback(
        'success',
        `Successfully rolled over into tax year ${res.data.nextTaxYear}! Switch years using the tax year selector.`,
      );
      onRefresh();
    } else {
      showFeedback('error', 'The server returned an empty response while starting the next tax year.');
    }
  };

  const handleRecordFiling = async (e: React.FormEvent) => {
    e.preventDefault();
    if (filingRecord || recording) return;
    setRecording(true);

    const body: CreateFilingRecordDto = {
      filedAt,
      route: filingRoute,
      ...(confirmationReference.trim()
        ? { confirmationReference: confirmationReference.trim() }
        : {}),
      ...(filingNotes.trim() ? { notes: filingNotes.trim() } : {}),
    };

    const res = await apiClient.recordFiling(workspace.id, body);
    setRecording(false);

    if (res.error) {
      showFeedback('error', res.error);
    } else if (res.data) {
      setFilingRecord(res.data);
      setConfirmationReference('');
      setFilingNotes('');
      showFeedback(
        'success',
        typeof res.data.versionNumber === 'number'
          ? `Filing recorded — return version ${res.data.versionNumber} is now frozen.`
          : 'Filing recorded — the return version snapshot is now frozen.',
      );
      onRefresh();
    } else {
      showFeedback('error', 'The server returned an empty response while recording the filing.');
    }
  };

  const handleSaveFollowUp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!assessment) return;
    setSavingFollowUp(true);

    const body: UpdateAssessmentFollowUpDto = {
      isFinal,
      ...(objectionDeadline ? { objectionDeadline } : {}),
      ...(followUpAt ? { followUpAt } : {}),
    };

    const res = await apiClient.updateAssessmentFollowUp(workspace.id, assessment.id, body);
    setSavingFollowUp(false);

    if (res.error) {
      showFeedback('error', res.error);
    } else if (res.data) {
      setAssessment(res.data);
      setObjectionDeadline(toDateInputValue(res.data.objectionDeadline));
      setFollowUpAt(toDateInputValue(res.data.followUpAt));
      setIsFinal(res.data.isFinal === true);
      showFeedback('success', 'Assessment follow-up dates saved.');
    } else {
      showFeedback('error', 'The server returned an empty response while saving follow-up dates.');
    }
  };

  const isApprovalReadyToFreeze =
    workspace.status === WorkspaceStatus.APPROVED ||
    workspace.status === WorkspaceStatus.FILING_PACKAGE_READY ||
    workspace.status === WorkspaceStatus.FILED;

  const deadlineStatus = !isFinal ? getDeadlineStatus(objectionDeadline) : null;

  const inputClass =
    'w-full rounded-xl border border-zinc-200 bg-white px-3.5 py-2.5 text-base font-medium text-zinc-950 placeholder:text-zinc-400 transition focus:border-zinc-950 focus:outline-none focus:ring-2 focus:ring-zinc-950/10 sm:py-2 sm:text-sm dark:border-zinc-700/80 dark:bg-zinc-900 dark:text-zinc-100 dark:placeholder:text-zinc-500 dark:focus:border-zinc-400 dark:focus:ring-zinc-400/20';

  return (
    <div className="space-y-6">
      <ToastBanner feedback={feedback} onDismiss={dismissFeedback} />

      {loadError && (
        <div
          role="alert"
          className="flex flex-col justify-between gap-3 rounded-2xl border border-rose-200 bg-rose-50 p-4 text-xs font-semibold text-rose-900 sm:flex-row sm:items-center dark:border-rose-800/70 dark:bg-rose-950/50 dark:text-rose-200"
        >
          <div className="flex items-start gap-2.5">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" aria-hidden="true" />
            <span>Assessment data could not be loaded: {loadError}</span>
          </div>
          <button
            type="button"
            onClick={() => loadAssessment()}
            className="inline-flex shrink-0 items-center gap-1.5 self-start rounded-xl border border-rose-300 bg-white px-3 py-1.5 text-xs font-bold text-rose-800 transition hover:bg-rose-100 sm:self-center dark:border-rose-700/70 dark:bg-rose-950/70 dark:text-rose-200 dark:hover:bg-rose-900/70"
          >
            <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
            <span>Retry</span>
          </button>
        </div>
      )}

      {/* Filing Record & Freeze Card */}
      <div className="rounded-2xl border border-zinc-200/85 bg-white p-6 shadow-[0_1px_2px_rgba(9,9,11,0.03)] dark:border-zinc-800 dark:bg-[#161920] dark:shadow-none">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-base font-bold text-zinc-950 dark:text-zinc-50">Filing record &amp; freeze</h3>
          {filingRecord && (
            <StatusBadge tone="indigo">
              <Lock className="h-3 w-3" aria-hidden="true" />
              <span>Filed &amp; frozen</span>
            </StatusBadge>
          )}
        </div>
        <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
          Record the submission once the declaration has reached the ACD. Recording freezes the
          matching return version, so a later correction must start an amendment instead of editing
          this snapshot.
        </p>

        {!filingRecord && !isApprovalReadyToFreeze && (
          <div className="mt-4 flex flex-col justify-between gap-3 rounded-xl border border-amber-200 bg-amber-50/80 p-4 text-xs text-amber-950 sm:flex-row sm:items-center dark:border-amber-800/70 dark:bg-amber-950/35 dark:text-amber-100">
            <div className="flex items-start gap-2.5">
              <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-700 dark:text-amber-400" aria-hidden="true" />
              <div>
                <p className="font-bold">
                  Approval required before filing (Current status:{' '}
                  {workspace.status.replace(/_/g, ' ')})
                </p>
                <p className="mt-0.5 text-amber-900/90 dark:text-amber-200/90">
                  A return version must be approved by all required filers before it can be recorded as filed. If you made material edits recently, re-approve the new draft first.
                </p>
              </div>
            </div>
            {onNavigateToFiling && (
              <button
                type="button"
                onClick={onNavigateToFiling}
                className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-zinc-950 px-3.5 py-2 text-xs font-bold text-white shadow-xs transition hover:bg-zinc-800 active:scale-[0.98] dark:bg-zinc-100 dark:text-zinc-950 dark:hover:bg-zinc-200"
              >
                <span>Go to Approvals</span>
                <ArrowRight className="h-3.5 w-3.5" aria-hidden="true" />
              </button>
            )}
          </div>
        )}

        {filingRecord ? (
          <div className="mt-5 space-y-4">
            <dl className="grid gap-4 rounded-xl border border-slate-200/80 bg-slate-50/60 p-4 sm:grid-cols-2 dark:border-zinc-800 dark:bg-zinc-900/60">
              <div>
                <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-zinc-400">
                  Filed on
                </dt>
                <dd className="tabular-nums mt-0.5 text-xs font-bold text-slate-900 dark:text-zinc-100">
                  {filingRecord.filedAt}
                </dd>
              </div>
              <div>
                <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-zinc-400">
                  Filing route
                </dt>
                <dd className="mt-0.5 text-xs font-bold text-slate-900 dark:text-zinc-100">
                  {FILING_ROUTE_LABELS[filingRecord.route] ?? filingRecord.route}
                </dd>
              </div>
              <div>
                <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-zinc-400">
                  Confirmation reference
                </dt>
                <dd className="mt-0.5 font-mono text-xs font-bold text-slate-900 dark:text-zinc-100">
                  {filingRecord.confirmationReference || 'Not provided'}
                </dd>
              </div>
              <div>
                <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-zinc-400">
                  Filed return version
                </dt>
                <dd className="mt-0.5 text-xs font-bold text-slate-900 dark:text-zinc-100">
                  {typeof filingRecord.versionNumber === 'number'
                    ? `Version ${filingRecord.versionNumber}`
                    : `Snapshot ${filingRecord.returnVersionId.slice(0, 8)}`}
                </dd>
              </div>
              {filingRecord.notes && (
                <div className="sm:col-span-2">
                  <dt className="text-[10px] font-bold uppercase tracking-wider text-slate-500 dark:text-zinc-400">
                    Notes
                  </dt>
                  <dd className="mt-0.5 whitespace-pre-line text-xs font-medium text-slate-700 dark:text-zinc-300">
                    {filingRecord.notes}
                  </dd>
                </div>
              )}
            </dl>

            <p className="rounded-xl border border-zinc-200 bg-zinc-50 p-3.5 text-xs font-medium text-zinc-700 dark:border-zinc-800 dark:bg-zinc-900/60 dark:text-zinc-300">
              The filed version snapshot is immutable: its facts, calculation and approvals are kept
              exactly as filed. A material change requires an amendment rather than an edit of this
              version.
            </p>
          </div>
        ) : (
          <form onSubmit={handleRecordFiling} className="mt-5 grid gap-4 sm:grid-cols-2">
            <div>
              <label
                htmlFor="filing-filed-at"
                className="mb-1.5 block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-zinc-400"
              >
                Filed on
              </label>
              <input
                id="filing-filed-at"
                type="date"
                required
                value={filedAt}
                onChange={(e) => setFiledAt(e.target.value)}
                className={inputClass}
              />
            </div>

            <div>
              <label
                htmlFor="filing-route"
                className="mb-1.5 block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-zinc-400"
              >
                Filing route <HelpTip id="filingRoute" />
              </label>
              <select
                id="filing-route"
                value={filingRoute}
                onChange={(e) => setFilingRoute(e.target.value as FilingRoute)}
                className={inputClass}
              >
                <option value={FilingRoute.MYGUICHET_MANUAL}>MyGuichet (manual entry)</option>
                <option value={FilingRoute.PAPER}>Paper Form 100</option>
                <option value={FilingRoute.OTHER}>Other channel</option>
              </select>
            </div>

            <div>
              <label
                htmlFor="filing-confirmation-reference"
                className="mb-1.5 block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-zinc-400"
              >
                Confirmation reference (optional)
              </label>
              <input
                id="filing-confirmation-reference"
                type="text"
                maxLength={120}
                placeholder="e.g. MyGuichet receipt number"
                value={confirmationReference}
                onChange={(e) => setConfirmationReference(e.target.value)}
                className={inputClass}
              />
            </div>

            <div>
              <label
                htmlFor="filing-notes"
                className="mb-1.5 block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-zinc-400"
              >
                Notes (optional)
              </label>
              <input
                id="filing-notes"
                type="text"
                maxLength={1000}
                placeholder="e.g. posted with the 100F annex"
                value={filingNotes}
                onChange={(e) => setFilingNotes(e.target.value)}
                className={inputClass}
              />
            </div>

            <div className="flex flex-col gap-3 sm:col-span-2 sm:flex-row sm:items-center sm:justify-between">
              <p className="text-[11px] text-slate-500 dark:text-zinc-400">
                Only an approved return version can be recorded as filed, and only once: the API
                rejects a second record.
              </p>
              <button
                type="submit"
                disabled={recording || !filedAt}
                className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl bg-zinc-950 px-5 py-2.5 text-xs font-bold text-white shadow-xs transition hover:bg-zinc-800 active:scale-[0.98] disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-950 dark:hover:bg-zinc-200"
              >
                {recording ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Lock className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{recording ? 'Recording filing...' : 'Record filing & freeze this version'}</span>
              </button>
            </div>
          </form>
        )}
      </div>

      {/* Annual Rollover Card */}
      <div className="rounded-2xl border border-zinc-200/85 bg-white p-6 shadow-[0_1px_2px_rgba(9,9,11,0.03)] dark:border-zinc-800 dark:bg-[#161920] dark:shadow-none">
        <div className="flex flex-col justify-between gap-4 sm:flex-row sm:items-center">
          <div>
            <StatusBadge tone="info">Tax Year Transition</StatusBadge>
            <h3 className="mt-2 flex items-center gap-1.5 text-base font-bold text-zinc-950 dark:text-zinc-50">
              <span>Roll Over to Next Tax Year ({workspace.taxYear + 1})</span>
              <HelpTip id="rollover" />
            </h3>
            <p className="mt-1 text-xs text-zinc-500 dark:text-zinc-400">
              Copy reusable household data, dependants, and employer details into the {workspace.taxYear + 1} workspace. All figures require reconfirmation.
            </p>
          </div>

          <button
            type="button"
            onClick={() => setShowRolloverConfirm(true)}
            disabled={rollingOver}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl bg-zinc-950 px-4 py-2.5 text-xs font-bold text-white shadow-xs transition hover:bg-zinc-800 active:scale-[0.98] disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-950 dark:hover:bg-zinc-200"
          >
            <CalendarPlus className="h-3.5 w-3.5" aria-hidden="true" />
            <span>{rollingOver ? 'Rolling Over...' : `Start ${workspace.taxYear + 1} Workspace`}</span>
          </button>
        </div>
      </div>

      {/* Import Assessment Form */}
      <div className="rounded-2xl border border-zinc-200/85 bg-white p-6 shadow-[0_1px_2px_rgba(9,9,11,0.03)] dark:border-zinc-800 dark:bg-[#161920] dark:shadow-none">
        <h3 className="text-base font-bold text-zinc-950 dark:text-zinc-50">
          Import ACD Tax Assessment Notice (Bulletin d&apos;imposition)
        </h3>
        <p className="mt-1 mb-4 text-xs text-zinc-500 dark:text-zinc-400">
          Compare the official tax assessment received from the Administration des contributions directes against your filed declaration.
        </p>

        <div className="mb-5 flex flex-col justify-between gap-3 rounded-xl border border-zinc-200/80 bg-zinc-50/70 p-3.5 sm:flex-row sm:items-center dark:border-zinc-800 dark:bg-zinc-900/50">
          <div className="text-xs text-zinc-600 dark:text-zinc-300">
            <p className="font-semibold text-zinc-900 dark:text-zinc-100">
              Auto-fill from ACD Bulletin (PDF / Image)
            </p>
            <p className="mt-0.5 text-[11px] text-zinc-500 dark:text-zinc-400">
              Pre-fills the notice date, taxable income, and tax due below for your review before importing.
            </p>
          </div>
          <label
            htmlFor="assessment-bulletin-upload"
            className={`inline-flex shrink-0 cursor-pointer items-center gap-1.5 rounded-xl border border-zinc-300 bg-white px-3.5 py-2 text-xs font-bold text-zinc-900 shadow-2xs transition hover:bg-zinc-50 focus-within:ring-2 focus-within:ring-zinc-950/20 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800 dark:focus-within:ring-zinc-400/30 ${
              extractingBulletin ? 'pointer-events-none opacity-60' : ''
            }`}
          >
            {extractingBulletin ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
            ) : (
              <UploadCloud className="h-3.5 w-3.5" aria-hidden="true" />
            )}
            <span>
              {extractingBulletin
                ? 'Reading ACD Bulletin...'
                : 'Auto-fill from ACD Bulletin (PDF / Image)'}
            </span>
            <input
              id="assessment-bulletin-upload"
              type="file"
              accept=".pdf,application/pdf,image/png,image/jpeg,image/webp,text/plain,.txt"
              disabled={extractingBulletin}
              onChange={handleBulletinFileChange}
              className="sr-only"
            />
          </label>
        </div>

        {bulletinExtraction && (
          <div
            role="status"
            className={`mb-5 rounded-xl border p-3.5 text-xs ${
              bulletinExtraction.source === 'NONE' || bulletinExtraction.reason
                ? 'border-amber-200 bg-amber-50/80 text-amber-950 dark:border-amber-800/70 dark:bg-amber-950/35 dark:text-amber-100'
                : 'border-indigo-200 bg-indigo-50/70 text-indigo-950 dark:border-indigo-800/70 dark:bg-indigo-950/35 dark:text-indigo-100'
            }`}
          >
            <p className="font-bold">
              Source: {bulletinExtraction.source} · Model: {bulletinExtraction.modelUsed}
            </p>
            <p className="mt-1">
              {bulletinExtraction.reason ??
                'Candidate figures pre-filled below. Review each field carefully before clicking Import & Compare Assessment.'}
            </p>
            {bulletinExtraction.lineNotes.length > 0 && (
              <ul className="mt-2 list-disc space-y-0.5 pl-4 text-[11px] opacity-90">
                {bulletinExtraction.lineNotes.slice(0, 3).map((note, idx) => (
                  <li key={idx}>{note}</li>
                ))}
              </ul>
            )}
          </div>
        )}

        <form onSubmit={handleImport} className="grid gap-4 sm:grid-cols-3">
          <div>
            <label
              htmlFor="assessment-bulletin-date"
              className="mb-1.5 block text-xs font-bold uppercase tracking-wider text-zinc-600 dark:text-zinc-400"
            >
              Bulletin Notice Date
            </label>
            <input
              id="assessment-bulletin-date"
              type="date"
              required
              value={bulletinDate}
              onChange={(e) => setBulletinDate(e.target.value)}
              className={inputClass}
            />
          </div>

          <div>
            <label
              htmlFor="assessment-income"
              className="mb-1.5 block text-xs font-bold uppercase tracking-wider text-zinc-600 dark:text-zinc-400"
            >
              Assessed Taxable Income (€) <HelpTip id="assessmentVariance" />
            </label>
            <input
              id="assessment-income"
              type="number"
              step="0.01"
              required
              placeholder="e.g. 58200"
              value={assessedIncome}
              onChange={(e) => setAssessedIncome(e.target.value)}
              className={inputClass}
            />
          </div>

          <div>
            <label
              htmlFor="assessment-tax-due"
              className="mb-1.5 block text-xs font-bold uppercase tracking-wider text-zinc-600 dark:text-zinc-400"
            >
              Official Tax Due (€)
            </label>
            <input
              id="assessment-tax-due"
              type="number"
              step="0.01"
              required
              placeholder="e.g. 8450"
              value={assessedTax}
              onChange={(e) => setAssessedTax(e.target.value)}
              className={inputClass}
            />
          </div>

          <div className="flex justify-end sm:col-span-3">
            <button
              type="submit"
              disabled={submitting}
              className="inline-flex items-center gap-1.5 rounded-xl bg-zinc-950 px-5 py-2.5 text-xs font-bold text-white shadow-xs transition hover:bg-zinc-800 active:scale-[0.98] disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-950 dark:hover:bg-zinc-200"
            >
              {submitting ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
              ) : (
                <FileSearch className="h-3.5 w-3.5" aria-hidden="true" />
              )}
              <span>{submitting ? 'Comparing with Return...' : 'Import & Compare Assessment'}</span>
            </button>
          </div>
        </form>
      </div>

      {/* Discrepancy Breakdown Section */}
      {assessment && (
        <div className="rounded-2xl border border-slate-200/90 bg-white p-6 shadow-xs dark:border-zinc-800 dark:bg-[#161920] dark:shadow-none">
          <div className="mb-4 flex flex-col justify-between gap-3 border-b border-slate-100 pb-4 sm:flex-row sm:items-center dark:border-zinc-800">
            <div>
              <span className="tabular-nums text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-zinc-400">
                Bulletin Notice Date: {new Date(assessment.bulletinDate).toLocaleDateString()}
              </span>
              <h4 className="tabular-nums mt-0.5 text-lg font-bold text-slate-900 dark:text-zinc-50">
                Assessment Variance: {formatEuro(Math.abs(assessment.differenceWithDeclared))}{' '}
                {assessment.differenceWithDeclared > 0
                  ? '(ACD Tax Due Higher)'
                  : assessment.differenceWithDeclared < 0
                  ? '(ACD Refund Higher)'
                  : '(Exact Match)'}
              </h4>
            </div>

            <StatusBadge tone={assessment.differenceWithDeclared === 0 ? 'success' : 'warning'}>
              {assessment.differenceWithDeclared === 0 ? (
                <>
                  <CheckCircle2 className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>In Full Agreement</span>
                </>
              ) : (
                <>
                  <AlertTriangle className="h-3.5 w-3.5" aria-hidden="true" />
                  <span>Discrepancies Detected</span>
                </>
              )}
            </StatusBadge>
          </div>

          {assessment.discrepancies.length > 0 && (
            <div className="space-y-3">
              <h5 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-zinc-400">
                Discrepancy Line-Items
              </h5>
              <div className="divide-y divide-slate-100 overflow-hidden rounded-xl border border-slate-200 dark:divide-zinc-800 dark:border-zinc-800">
                {assessment.discrepancies.map((d, i) => (
                  <div
                    key={i}
                    className="flex flex-col justify-between gap-2 p-4 text-xs sm:flex-row sm:items-center"
                  >
                    <div>
                      <p className="font-bold text-slate-900 dark:text-zinc-100">{d.field}</p>
                      <span className="text-slate-500 dark:text-zinc-400">{d.notes}</span>
                    </div>
                    <div className="space-y-0.5 sm:text-right">
                      <div className="tabular-nums text-slate-700 dark:text-zinc-300">
                        <span className="text-slate-400 dark:text-zinc-500">Declared:</span> {formatEuro(d.declaredValue)} |{' '}
                        <span className="text-slate-400 dark:text-zinc-500">ACD:</span> {formatEuro(d.assessedValue)}
                      </div>
                      <span
                        className={`tabular-nums inline-block font-bold ${
                          d.difference > 0 ? 'text-rose-600 dark:text-rose-400' : 'text-emerald-700 dark:text-emerald-400'
                        }`}
                      >
                        Variance: {d.difference > 0 ? '+' : ''}
                        {formatEuro(d.difference)}
                      </span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      )}

      {/* Post-Filing Follow-Up Card */}
      {assessment && (
        <div className="rounded-2xl border border-slate-200/90 bg-white p-6 shadow-xs dark:border-zinc-800 dark:bg-[#161920] dark:shadow-none">
          <div className="flex flex-wrap items-center gap-2">
            <h3 className="text-base font-bold text-slate-900 dark:text-zinc-50">Post-filing follow-up</h3>
            {assessment.isFinal && <StatusBadge tone="neutral">Final assessment</StatusBadge>}
            {deadlineStatus && (
              <StatusBadge tone={deadlineStatus.tone}>
                <Clock className="h-3 w-3" aria-hidden="true" />
                <span className="tabular-nums">Objection: {deadlineStatus.label}</span>
              </StatusBadge>
            )}
          </div>
          <p className="mt-1 text-xs text-slate-500 dark:text-zinc-400">
            Objection window and internal follow-up of this assessment. Both dates are the values
            the API returned when the notice was imported (objection: +3 months, follow-up: +30
            days from the bulletin date); an empty field is not sent and leaves the stored date
            unchanged.
          </p>

          <form onSubmit={handleSaveFollowUp} className="mt-5 grid gap-4 sm:grid-cols-3">
            <div>
              <label
                htmlFor="objection-deadline"
                className="mb-1.5 block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-zinc-400"
              >
                Objection deadline <HelpTip id="objectionDeadline" />
              </label>
              <input
                id="objection-deadline"
                type="date"
                value={objectionDeadline}
                onChange={(e) => setObjectionDeadline(e.target.value)}
                className={inputClass}
              />
            </div>

            <div>
              <label
                htmlFor="assessment-follow-up-at"
                className="mb-1.5 block text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-zinc-400"
              >
                Follow-up date <HelpTip id="followUpDate" />
              </label>
              <input
                id="assessment-follow-up-at"
                type="date"
                value={followUpAt}
                onChange={(e) => setFollowUpAt(e.target.value)}
                className={inputClass}
              />
            </div>

            <div className="flex items-end pb-1">
              <label
                htmlFor="assessment-is-final"
                className="flex cursor-pointer items-center gap-2.5 text-xs font-bold text-slate-700 dark:text-zinc-300"
              >
                <input
                  id="assessment-is-final"
                  type="checkbox"
                  checked={isFinal}
                  onChange={(e) => setIsFinal(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-300 text-indigo-600 focus:ring-indigo-500 dark:border-zinc-600 dark:bg-zinc-900 dark:text-indigo-400"
                />
                <span>Assessment is final</span>
              </label>
            </div>

            <div className="flex justify-end sm:col-span-3">
              <button
                type="submit"
                disabled={savingFollowUp}
                className="inline-flex items-center gap-1.5 rounded-xl bg-zinc-950 px-5 py-2.5 text-xs font-bold text-white shadow-xs transition hover:bg-zinc-800 active:scale-[0.98] disabled:opacity-50 dark:bg-zinc-100 dark:text-zinc-950 dark:hover:bg-zinc-200"
              >
                {savingFollowUp ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" />
                ) : (
                  <Save className="h-3.5 w-3.5" aria-hidden="true" />
                )}
                <span>{savingFollowUp ? 'Saving...' : 'Save follow-up dates'}</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* Rollover Confirm Dialog */}
      <ConfirmDialog
        isOpen={showRolloverConfirm}
        title={`Roll over into ${workspace.taxYear + 1}?`}
        description={`Copy reusable household profile, dependants, and employer metadata into the ${workspace.taxYear + 1} tax workspace. Financial amounts still require explicit confirmation in the new year.`}
        confirmLabel={`Create ${workspace.taxYear + 1} Workspace`}
        variant="primary"
        busy={rollingOver}
        onConfirm={handleConfirmRollover}
        onCancel={() => setShowRolloverConfirm(false)}
      />
    </div>
  );
}
