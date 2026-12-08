'use client';

import { useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { AlertCircle, Landmark, RefreshCw } from 'lucide-react';
import { useAuth } from '../lib/auth-context';
import { apiClient } from '../lib/api';

export default function HomePage() {
  const router = useRouter();
  const { user, isLoading } = useAuth();
  const [loadError, setLoadError] = useState('');

  const loadHouseholds = useCallback(async () => {
    setLoadError('');
    const res = await apiClient.getHouseholds();
    if (res.error) {
      setLoadError(res.error);
      return;
    }
    if (res.data && res.data.length > 0) {
      router.push(`/${res.data[0].id}/dashboard`);
    } else {
      setLoadError('No tax household is linked to this account yet.');
    }
  }, [router]);

  useEffect(() => {
    if (isLoading) return;

    if (!user) {
      router.push('/login');
      return;
    }

    void loadHouseholds();
  }, [user, isLoading, router, loadHouseholds]);

  return (
    <div className="flex min-h-dvh items-center justify-center bg-[#f6f7f9] px-4 dark:bg-[#0e1014]">
      <div className="w-full max-w-sm rounded-2xl border border-zinc-200/85 bg-white p-8 text-center shadow-[0_1px_2px_rgba(9,9,11,0.04)] dark:border-zinc-800/90 dark:bg-[#161920] dark:shadow-none">
        {loadError ? (
          <div role="alert" className="space-y-4">
            <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-2xl bg-rose-50 text-rose-600 ring-1 ring-rose-200 dark:bg-rose-950/60 dark:text-rose-400 dark:ring-rose-800/60">
              <AlertCircle className="h-6 w-6" aria-hidden="true" />
            </div>
            <div>
              <h1 className="text-sm font-bold tracking-tight text-zinc-950 dark:text-zinc-50">
                Could not open your workspace
              </h1>
              <p className="mt-1.5 text-xs font-medium text-rose-700 dark:text-rose-300">
                {loadError}
              </p>
            </div>
            <div className="flex items-center justify-center gap-2.5 pt-1">
              <button
                type="button"
                onClick={() => void loadHouseholds()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-zinc-950 px-4 py-2 text-xs font-semibold text-white shadow-xs transition hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-950 dark:hover:bg-zinc-200"
              >
                <RefreshCw className="h-3.5 w-3.5" aria-hidden="true" />
                <span>Retry</span>
              </button>
              <Link
                href="/login"
                className="rounded-xl border border-zinc-200 bg-white px-4 py-2 text-xs font-semibold text-zinc-700 transition hover:bg-zinc-50 dark:border-zinc-700 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
              >
                Sign In
              </Link>
            </div>
          </div>
        ) : (
          <>
            <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-zinc-950 text-sky-400 shadow-xs dark:bg-zinc-900 dark:ring-1 dark:ring-zinc-800">
              <Landmark className="h-6 w-6 animate-pulse" strokeWidth={1.8} aria-hidden="true" />
            </div>
            <h1 className="text-sm font-bold tracking-tight text-zinc-950 dark:text-zinc-50">Luxembourg Tax Workspace</h1>
            <p className="mt-1.5 text-xs font-medium text-zinc-500 dark:text-zinc-400">
              Loading Luxembourg Tax Workspace...
            </p>
            <div className="mt-5 h-1.5 w-full overflow-hidden rounded-full bg-zinc-100 dark:bg-zinc-800">
              <div className="h-full w-1/2 animate-pulse rounded-full bg-zinc-900 dark:bg-sky-400" />
            </div>
          </>
        )}
      </div>
    </div>
  );
}
