'use client';

/**
 * API Credits Health Pill & Expandable Breakdown
 *
 * Control Flow Map
 * ----------------
 * mount -> fetch `/api/credits` -> refresh every 60s -> compute overall status -> render status pill + expandable breakdown
 */

import { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, RefreshCw, WalletCards } from 'lucide-react';
import type { CreditStatus, CreditsResponse, ProviderCredit } from '@/lib/types';

// ── Constants & Formatting Helpers ───────────────────────────────────────────

const REFRESH_INTERVAL_MS = 60_000;

const SUMMARY_BY_STATUS: Record<CreditStatus, string> = {
  ok: 'API budget healthy',
  low: 'API credits running low',
  critical: 'API credits critical',
  unavailable: 'API usage unavailable',
};

const numberFormatter = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

function getSummaryLabel(loading: boolean, status: CreditStatus): string {
  if (loading) return 'Checking API budget…';
  return SUMMARY_BY_STATUS[status];
}

function overallStatus(providers: ProviderCredit[]): CreditStatus {
  if (providers.some((provider) => provider.status === 'critical')) return 'critical';
  if (providers.some((provider) => provider.status === 'low')) return 'low';
  if (providers.some((provider) => provider.status === 'ok')) return 'ok';
  return 'unavailable';
}

function formatPrimaryValue(provider: ProviderCredit): string {
  if (provider.remaining === null) return 'Unavailable';

  if (provider.unit.toLowerCase() === 'usd') {
    return `$${provider.remaining.toFixed(2)} remaining`;
  }

  if (provider.limit !== null) {
    return `${numberFormatter.format(provider.remaining)} of ${numberFormatter.format(provider.limit)} ${provider.unit} left`;
  }

  return `${numberFormatter.format(provider.remaining)} ${provider.unit} remaining`;
}

function clampPercent(value: number | null): number | null {
  if (value === null) return null;
  return Math.max(0, Math.min(100, value));
}

function formatCheckedTime(isoTimestamp: string): string {
  return new Date(isoTimestamp).toLocaleTimeString([], {
    hour: 'numeric',
    minute: '2-digit',
  });
}

// ── Provider Breakdown Row ───────────────────────────────────────────────────

function ProviderRow({ provider }: { provider: ProviderCredit }) {
  const percent = clampPercent(provider.percentRemaining);

  return (
    <div className={`credit-provider credit-provider-${provider.status}`}>
      <div className="credit-provider-heading">
        <div>
          <strong>{provider.provider}</strong>
          <span>{provider.label}</span>
        </div>
        <span className="credit-provider-state">{provider.status}</span>
      </div>

      <div className="credit-primary-value">{formatPrimaryValue(provider)}</div>

      {percent !== null ? (
        <div className="credit-meter" aria-label={`${Math.round(percent)} percent remaining`}>
          <span style={{ width: `${percent}%` }} />
        </div>
      ) : null}

      {provider.detail ? <div className="credit-detail">{provider.detail}</div> : null}
    </div>
  );
}

// ── Main Component ───────────────────────────────────────────────────────────

export function CreditsHealth() {
  const [data, setData] = useState<CreditsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadCredits = useCallback(async () => {
    try {
      const response = await fetch('/api/credits', { cache: 'no-store' });
      if (!response.ok) throw new Error(`Credits endpoint returned ${response.status}`);

      const nextData = (await response.json()) as CreditsResponse;
      setData(nextData);
      setError(null);
    } catch (loadError) {
      console.error(loadError);
      setError('Could not refresh API usage.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const initialRefresh = window.setTimeout(() => void loadCredits(), 0);
    const refreshTimer = window.setInterval(() => void loadCredits(), REFRESH_INTERVAL_MS);

    return () => {
      window.clearTimeout(initialRefresh);
      window.clearInterval(refreshTimer);
    };
  }, [loadCredits]);

  const status = useMemo(() => overallStatus(data?.providers ?? []), [data]);
  const summary = getSummaryLabel(loading, status);
  const providers = data?.providers ?? [];

  return (
    <details className={`credits-menu credits-${status}`}>
      <summary>
        <span className="credit-status-dot" aria-hidden="true" />
        <WalletCards size={17} />
        <span>{summary}</span>
      </summary>

      <div className="credits-popover">
        <div className="credits-popover-header">
          <div>
            <strong>API budget</strong>
            <span>Refreshes every minute</span>
          </div>
          <button type="button" onClick={() => void loadCredits()} aria-label="Refresh API usage">
            <RefreshCw size={16} />
          </button>
        </div>

        {error ? (
          <div className="credits-error">
            <AlertTriangle size={15} />
            {error}
          </div>
        ) : null}

        <div className="credit-provider-list">
          {providers.map((provider) => (
            <ProviderRow key={provider.provider} provider={provider} />
          ))}
        </div>

        {data?.checkedAt ? (
          <div className="credits-checked-at">Updated {formatCheckedTime(data.checkedAt)}</div>
        ) : null}
      </div>
    </details>
  );
}
