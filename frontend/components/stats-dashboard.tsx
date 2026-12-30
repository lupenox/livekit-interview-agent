'use client';

/**
 * Phase 4 — Private Progress & Interview Readiness Stats Dashboard
 *
 * Reads strictly from the authenticated member's isolated SQLite history via
 * `GET /api/stats`, and supports per-account JSON export/import via
 * `GET /api/history/export` and `POST /api/history/import`.
 */

import { ChangeEvent, useCallback, useEffect, useRef, useState } from 'react';
import {
  Activity,
  BarChart3,
  Calendar,
  Download,
  Flame,
  Layers,
  Loader2,
  RefreshCw,
  Target,
  TrendingUp,
  Upload,
} from 'lucide-react';

import type {
  HistoryImportResult,
  StatsDashboardData,
  StatsTrendPoint,
} from '@/lib/types';

function scoreTone(score: number | null): 'high' | 'mid' | 'low' | 'neutral' {
  if (score === null) return 'neutral';
  if (score >= 80) return 'high';
  if (score >= 60) return 'mid';
  return 'low';
}

function formatShortDay(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function ScoreTrendChart({ points }: { points: StatsTrendPoint[] }) {
  if (points.length === 0) {
    return (
      <div className="stats-empty-chart">
        Complete a scored mock interview to unlock your readiness and overall score trend chart.
      </div>
    );
  }

  const width = 640;
  const height = 220;
  const padLeft = 36;
  const padRight = 18;
  const padTop = 18;
  const padBottom = 32;
  const plotW = width - padLeft - padRight;
  const plotH = height - padTop - padBottom;

  const xFor = (idx: number) =>
    points.length === 1 ? padLeft + plotW / 2 : padLeft + (idx / (points.length - 1)) * plotW;
  const yFor = (score: number) =>
    padTop + plotH - (Math.max(0, Math.min(100, score)) / 100) * plotH;

  const overallPath = points
    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${xFor(idx).toFixed(1)} ${yFor(pt.overallScore).toFixed(1)}`)
    .join(' ');
  const readinessPath = points
    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${xFor(idx).toFixed(1)} ${yFor(pt.readinessScore).toFixed(1)}`)
    .join(' ');

  return (
    <div className="trend-chart-wrap">
      <svg
        viewBox={`0 0 ${width} ${height}`}
        className="trend-chart-svg"
        role="img"
        aria-label="Overall and interview readiness score trend over time"
      >
        {[0, 25, 50, 75, 100].map((tick) => {
          const y = yFor(tick);
          return (
            <g key={tick}>
              <line
                x1={padLeft}
                y1={y}
                x2={width - padRight}
                y2={y}
                stroke="rgba(255,255,255,0.08)"
                strokeDasharray={tick === 0 ? undefined : '3 4'}
              />
              <text x={padLeft - 8} y={y + 4} textAnchor="end" className="chart-axis-text">
                {tick}
              </text>
            </g>
          );
        })}

        {points.length > 1 ? (
          <>
            <path d={overallPath} fill="none" stroke="#a99eff" strokeWidth="2.5" strokeLinecap="round" />
            <path d={readinessPath} fill="none" stroke="#4dd6c6" strokeWidth="2.5" strokeLinecap="round" />
          </>
        ) : null}

        {points.map((pt, idx) => {
          const x = xFor(idx);
          const showLabel =
            points.length <= 7 || idx === 0 || idx === points.length - 1 || idx % Math.ceil(points.length / 6) === 0;
          return (
            <g key={pt.runId}>
              <circle cx={x} cy={yFor(pt.overallScore)} r="4.5" fill="#a99eff">
                <title>
                  {formatShortDay(pt.date)} · {pt.role} — Overall {pt.overallScore}/100
                </title>
              </circle>
              <circle cx={x} cy={yFor(pt.readinessScore)} r="4.5" fill="#4dd6c6">
                <title>
                  {formatShortDay(pt.date)} · {pt.role} — Readiness {pt.readinessScore}/100
                </title>
              </circle>
              {showLabel ? (
                <text x={x} y={height - 10} textAnchor="middle" className="chart-axis-text">
                  {formatShortDay(pt.date)}
                </text>
              ) : null}
            </g>
          );
        })}
      </svg>

      <div className="chart-legend">
        <span>
          <i className="legend-dot legend-overall" />
          Overall Score
        </span>
        <span>
          <i className="legend-dot legend-readiness" />
          Interview Readiness
        </span>
      </div>
    </div>
  );
}

type StatsDashboardProps = {
  refreshKey: number;
  onHistoryImported: () => void;
};

export function StatsDashboard({ refreshKey, onHistoryImported }: StatsDashboardProps) {
  const [stats, setStats] = useState<StatsDashboardData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);
  const [importing, setImporting] = useState(false);
  const [transferMessage, setTransferMessage] = useState<string | null>(null);
  const [transferError, setTransferError] = useState<string | null>(null);
  const importInputRef = useRef<HTMLInputElement | null>(null);

  const loadStats = useCallback(async () => {
    setLoading(true);
    try {
      const response = await fetch('/api/stats', { cache: 'no-store' });
      const data = (await response.json()) as StatsDashboardData & { error?: string };
      if (!response.ok) {
        throw new Error(data.error || 'Could not load interview statistics.');
      }
      setStats(data);
      setError(null);
    } catch (caughtError) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : 'Could not load interview statistics.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void loadStats(), 0);
    return () => window.clearTimeout(timer);
  }, [loadStats, refreshKey]);

  async function handleExportJson() {
    setExporting(true);
    setTransferMessage(null);
    setTransferError(null);
    try {
      const response = await fetch('/api/history/export', { cache: 'no-store' });
      if (!response.ok) {
        const err = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(err.error || 'Failed to export history.');
      }
      const blob = await response.blob();
      const url = URL.createObjectURL(blob);
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = `mockmate-history-${new Date().toISOString().slice(0, 10)}.json`;
      document.body.appendChild(anchor);
      anchor.click();
      anchor.remove();
      URL.revokeObjectURL(url);
      setTransferMessage('Exported your private interview history as JSON.');
    } catch (caughtError) {
      setTransferError(
        caughtError instanceof Error ? caughtError.message : 'Unable to export JSON.',
      );
    } finally {
      setExporting(false);
    }
  }

  async function handleImportFile(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    setImporting(true);
    setTransferMessage(null);
    setTransferError(null);

    try {
      const rawText = await file.text();
      let parsed: unknown;
      try {
        parsed = JSON.parse(rawText);
      } catch {
        throw new Error('Selected file is not valid JSON.');
      }

      const response = await fetch('/api/history/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(parsed),
      });
      const data = (await response.json()) as Partial<HistoryImportResult> & { error?: string };
      if (!response.ok) {
        throw new Error(data.error || 'Unable to import interview history.');
      }

      setTransferMessage(
        `Imported ${data.importedPlans ?? 0} plans and ${data.importedRuns ?? 0} runs into your private account.`,
      );
      onHistoryImported();
      await loadStats();
    } catch (caughtError) {
      setTransferError(
        caughtError instanceof Error ? caughtError.message : 'Unable to import JSON.',
      );
    } finally {
      setImporting(false);
      if (importInputRef.current) {
        importInputRef.current.value = '';
      }
    }
  }

  return (
    <section className="dashboard-shell" aria-label="Progress and readiness stats dashboard">
      <div className="saved-section-header">
        <div>
          <div className="eyebrow">Private SQLite Analytics</div>
          <h2>Progress &amp; Readiness Stats</h2>
          <p className="saved-subtitle">
            Track readiness trends, spot recurring gaps, slice scores by bar, and export or import
            your personal history anytime.
          </p>
        </div>

        <div className="dashboard-header-actions">
          <button
            type="button"
            className="secondary-button"
            onClick={() => void handleExportJson()}
            disabled={exporting}
          >
            <Download size={15} />
            <span>{exporting ? 'Exporting…' : 'Export JSON'}</span>
          </button>

          <input
            ref={importInputRef}
            id="history-import-input"
            type="file"
            accept=".json,application/json"
            className="sr-only-input"
            onChange={(event) => void handleImportFile(event)}
          />
          <label htmlFor="history-import-input" className="secondary-button import-label-button">
            <Upload size={15} />
            <span>{importing ? 'Importing…' : 'Import JSON'}</span>
          </label>

          <button
            type="button"
            className="ghost-button"
            onClick={() => void loadStats()}
            disabled={loading}
          >
            <RefreshCw size={15} className={loading ? 'spin-icon' : undefined} />
            <span>Refresh</span>
          </button>
        </div>
      </div>

      {transferMessage ? <div className="delta-banner delta-up">{transferMessage}</div> : null}
      {transferError ? <p className="error-message">{transferError}</p> : null}
      {error ? <p className="error-message">{error}</p> : null}

      {loading && !stats ? (
        <div className="glass-card saved-empty">
          <Loader2 size={20} className="spin-icon" />
          <span>Computing your interview analytics…</span>
        </div>
      ) : stats ? (
        <>
          {/* ── Momentum KPI Row ── */}
          <div className="stats-kpi-grid">
            <div className="glass-card kpi-card">
              <div className="kpi-label">
                <Flame size={15} />
                <span>Study Streak</span>
              </div>
              <strong className="kpi-value">
                {stats.currentStreakDays} {stats.currentStreakDays === 1 ? 'day' : 'days'}
              </strong>
              <span className="kpi-sub">Longest: {stats.longestStreakDays} days</span>
            </div>

            <div className="glass-card kpi-card">
              <div className="kpi-label">
                <Calendar size={15} />
                <span>Sessions This Week</span>
              </div>
              <strong className="kpi-value">{stats.sessionsThisWeek}</strong>
              <span className="kpi-sub">{stats.completedSessions} completed total</span>
            </div>

            <div className="glass-card kpi-card">
              <div className="kpi-label">
                <Layers size={15} />
                <span>Rounds Completed</span>
              </div>
              <strong className="kpi-value">{stats.roundsCompleted}</strong>
              <span className="kpi-sub">Across {stats.totalSessions} started runs</span>
            </div>

            <div className="glass-card kpi-card">
              <div className="kpi-label">
                <Activity size={15} />
                <span>Avg Readiness</span>
              </div>
              <strong className={`kpi-value score-text-${scoreTone(stats.averageReadinessScore)}`}>
                {stats.averageReadinessScore !== null ? `${stats.averageReadinessScore}/100` : '—'}
              </strong>
              <span className="kpi-sub">
                Overall avg:{' '}
                {stats.averageOverallScore !== null ? `${stats.averageOverallScore}/100` : '—'}
              </span>
            </div>
          </div>

          {/* ── Score Trend Chart ── */}
          <div className="glass-card section-card">
            <div className="card-heading">
              <div className="card-heading-title">
                <TrendingUp size={17} />
                <span>Readiness &amp; Overall Score Trend</span>
              </div>
              <small className="muted-caption">{stats.trend.length} scored sessions</small>
            </div>
            <ScoreTrendChart points={stats.trend} />
          </div>

          {/* ── Weakest-Skill Tracker ── */}
          <div className="insights-grid insights-two-col">
            <div className="glass-card section-card">
              <div className="card-heading">
                <div className="card-heading-title">
                  <Target size={17} />
                  <span>Lowest Category Averages</span>
                </div>
                <small className="muted-caption">Weakest first</small>
              </div>

              {stats.categoryAverages.length > 0 ? (
                <div className="breakdown-list">
                  {stats.categoryAverages.map((cat, idx) => (
                    <div key={cat.key} className="breakdown-row">
                      <div className="breakdown-row-head">
                        <span>
                          {cat.label}
                          {idx === 0 ? <em className="weakest-tag">Priority</em> : null}
                        </span>
                        <strong className={`score-text-${scoreTone(cat.averageScore)}`}>
                          {cat.averageScore}/100 <small>({cat.sampleCount})</small>
                        </strong>
                      </div>
                      <div className="score-progress-track">
                        <span
                          className={`score-progress-fill fill-${scoreTone(cat.averageScore)}`}
                          style={{ width: `${cat.averageScore}%` }}
                        />
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="muted-caption">
                  Complete an upgraded rubric session to track category sub-score averages.
                </p>
              )}
            </div>

            <div className="glass-card section-card">
              <div className="card-heading">
                <div className="card-heading-title">
                  <BarChart3 size={17} />
                  <span>Recurring Areas to Improve</span>
                </div>
                <small className="muted-caption">Most frequent gaps</small>
              </div>

              {stats.recurringAreas.length > 0 ? (
                <ul className="recurring-areas-list">
                  {stats.recurringAreas.map((item) => (
                    <li key={item.area} className="recurring-area-row">
                      <span>{item.area}</span>
                      <span className="meta-pill">{item.count}×</span>
                    </li>
                  ))}
                </ul>
              ) : (
                <p className="muted-caption">
                  Recurring improvement themes from your scorecards will appear here.
                </p>
              )}
            </div>
          </div>

          {/* ── Breakdowns by Difficulty & Experience Level ── */}
          <div className="insights-grid insights-two-col">
            <div className="glass-card section-card">
              <div className="card-heading">
                <div className="card-heading-title">
                  <Flame size={17} />
                  <span>Performance by Difficulty</span>
                </div>
              </div>
              <div className="breakdown-list">
                {stats.byDifficulty.map((slice) => (
                  <div key={slice.key} className="breakdown-row">
                    <div className="breakdown-row-head">
                      <span>
                        {slice.label}{' '}
                        <small className="muted-caption">
                          ({slice.count} {slice.count === 1 ? 'run' : 'runs'})
                        </small>
                      </span>
                      <strong>
                        {slice.avgOverall !== null
                          ? `Avg ${slice.avgOverall} · Best ${slice.bestOverall}`
                          : 'No runs yet'}
                      </strong>
                    </div>
                    <div className="score-progress-track">
                      <span
                        className={`score-progress-fill fill-${scoreTone(slice.avgOverall)}`}
                        style={{ width: `${slice.avgOverall ?? 0}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>

            <div className="glass-card section-card">
              <div className="card-heading">
                <div className="card-heading-title">
                  <Layers size={17} />
                  <span>Performance by Experience Level</span>
                </div>
              </div>
              <div className="breakdown-list">
                {stats.byExperienceLevel.map((slice) => (
                  <div key={slice.key} className="breakdown-row">
                    <div className="breakdown-row-head">
                      <span>
                        {slice.label}{' '}
                        <small className="muted-caption">
                          ({slice.count} {slice.count === 1 ? 'run' : 'runs'})
                        </small>
                      </span>
                      <strong>
                        {slice.avgOverall !== null
                          ? `Avg ${slice.avgOverall} · Best ${slice.bestOverall}`
                          : 'No runs yet'}
                      </strong>
                    </div>
                    <div className="score-progress-track">
                      <span
                        className={`score-progress-fill fill-${scoreTone(slice.avgOverall)}`}
                        style={{ width: `${slice.avgOverall ?? 0}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>
        </>
      ) : null}
    </section>
  );
}
