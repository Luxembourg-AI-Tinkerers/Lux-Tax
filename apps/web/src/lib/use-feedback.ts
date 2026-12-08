'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ToastMessage, ToastType } from '../components/ui/ToastBanner';

const AUTO_DISMISS_MS = 5000;

/**
 * Shared toast feedback controller for workspace views.
 *
 * Success and info notices auto-dismiss after 5 seconds; errors and warnings
 * remain visible until explicitly dismissed or replaced so failure explanations
 * are never silently lost.
 */
export function useFeedback() {
  const [feedback, setFeedback] = useState<ToastMessage | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const clearTimer = useCallback(() => {
    if (timerRef.current !== null) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const dismissFeedback = useCallback(() => {
    clearTimer();
    setFeedback(null);
  }, [clearTimer]);

  const showFeedback = useCallback(
    (type: ToastType, message: string) => {
      clearTimer();
      setFeedback({ type, message });
      if (type === 'success' || type === 'info') {
        timerRef.current = setTimeout(() => {
          timerRef.current = null;
          setFeedback((curr) => (curr?.message === message ? null : curr));
        }, AUTO_DISMISS_MS);
      }
    },
    [clearTimer],
  );

  useEffect(() => clearTimer, [clearTimer]);

  return { feedback, showFeedback, dismissFeedback } as const;
}
