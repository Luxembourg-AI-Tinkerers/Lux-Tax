'use client';

import React from 'react';
import { AlertCircle, AlertTriangle, CheckCircle2, Info, X } from 'lucide-react';
import { cn } from '../../lib/cn';

export type ToastType = 'success' | 'error' | 'info' | 'warning';

export interface ToastMessage {
  type: ToastType;
  message: string;
}

interface ToastBannerProps {
  feedback: ToastMessage | null;
  onDismiss: () => void;
  action?: React.ReactNode;
  inline?: boolean;
  className?: string;
}

const TONE_MAP: Record<ToastType, { container: string; icon: React.ReactNode; role: 'alert' | 'status' }> = {
  success: {
    container:
      'border-emerald-200/90 bg-emerald-50/95 text-emerald-950 dark:border-emerald-800/80 dark:bg-emerald-950/95 dark:text-emerald-100',
    icon: (
      <CheckCircle2
        className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400"
        aria-hidden="true"
      />
    ),
    role: 'status',
  },
  error: {
    container:
      'border-rose-300 bg-rose-50/95 text-rose-950 dark:border-rose-700/80 dark:bg-rose-950/95 dark:text-rose-100',
    icon: (
      <AlertCircle
        className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400"
        aria-hidden="true"
      />
    ),
    role: 'alert',
  },
  warning: {
    container:
      'border-amber-300 bg-amber-50/95 text-amber-950 dark:border-amber-700/80 dark:bg-amber-950/95 dark:text-amber-100',
    icon: (
      <AlertTriangle
        className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400"
        aria-hidden="true"
      />
    ),
    role: 'status',
  },
  info: {
    container:
      'border-sky-200/90 bg-sky-50/95 text-sky-950 dark:border-sky-800/80 dark:bg-sky-950/95 dark:text-sky-100',
    icon: <Info className="h-4 w-4 shrink-0 text-sky-600 dark:text-sky-400" aria-hidden="true" />,
    role: 'status',
  },
};

export function ToastBanner({
  feedback,
  onDismiss,
  action,
  inline = false,
  className,
}: ToastBannerProps) {
  if (!feedback) return null;
  const tone = TONE_MAP[feedback.type];

  const banner = (
    <div
      role={tone.role}
      aria-live={tone.role === 'alert' ? 'assertive' : 'polite'}
      className={cn(
        'no-print animate-ui-in flex items-start justify-between gap-3 rounded-xl border px-4 py-3 text-sm font-medium backdrop-blur-md',
        inline
          ? 'shadow-xs'
          : 'pointer-events-auto shadow-lg ring-1 ring-black/5 dark:ring-white/10',
        tone.container,
        className,
      )}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <span className="mt-0.5">{tone.icon}</span>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <span className="break-words text-pretty leading-snug">{feedback.message}</span>
          {action}
        </div>
      </div>
      <button
        type="button"
        onClick={onDismiss}
        aria-label="Dismiss notification"
        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-current/60 transition hover:bg-black/5 hover:text-current focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-sky-600 dark:hover:bg-white/10"
      >
        <X className="h-4 w-4" aria-hidden="true" />
      </button>
    </div>
  );

  if (inline) return banner;

  return (
    <div className="no-print pointer-events-none fixed inset-x-4 top-4 z-[70] mx-auto max-w-xl sm:inset-x-auto sm:right-5 sm:mx-0 sm:w-[460px]">
      {banner}
    </div>
  );
}
