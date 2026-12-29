'use client';

/**
 * Saved Interviews & Score Progression History
 *
 * Control Flow Map
 * ----------------
 * mount / `refreshKey` bump -> fetch `GET /api/plans` -> render saved plan cards
 *   -> user clicks "Practice Again" -> `onSelectPlan(summary)` loads cached plan with 0 web-search cost
 *   -> user toggles "Score History" -> fetch `GET /api/runs?planId=<id>` -> render chronological attempts
 */

import { useCallback, useEffect, useState } from 'react';
import {
  Award,
  Building2,
  ChevronDown,
  ChevronUp,
  Crosshair,
  FileText,
  History,
  Loader2,
  MessageSquareText,
  Play,
  RefreshCw,
  TrendingUp,
} from 'lucide-react';

import {
  CATEGORY_SCORE_META,
  DIFFICULTY_META,
  EXPERIENCE_LEVEL_LABELS,
  getWeakestDrillTarget,
  type InterviewPlanSummary,
  type InterviewRunRecord,
  type WeakestDrillTarget,
} from '@/lib/types';

// ── Formatting Helpers ───────────────────────────────────────────────────────

function formatShortDate(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
}

function scoreTone(score: number | null): 'high' | 'mid' | 'low' | 'neutral' {
  if (score === null) return 'neutral';
  if (score >= 80) return 'high';
  if (score >= 60) return 'mid';
  return 'low';
}

// ── Component ────────────────────────────────────────────────────────────────

type SavedInterviewsProps = {
  refreshKey: number;
  activePlanId: string | null;
  onSelectPlan: (summary: InterviewPlanSummary) => void;
  onDrillWeakestArea?: (summary: InterviewPlanSummary, target: WeakestDrillTarget) => void;
};

export function SavedInterviews({
  refreshKey,
  activePlanId,
  onSelectPlan,
  onDrillWeakestArea,
}: SavedInterviewsProps) {
  const [plans, setPlans] = useState<InterviewPlanSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [expandedPlanId, setExpandedPlanId] = useState<string | null>(null);
  const [expandedTranscriptRunId, setExpandedTranscriptRunId] = useState<string | null>(null);
  const [runsByPlan, setRunsByPlan] = useState<Record<string, InterviewRunRecord[]>>({});
  const [loadingRunsPlanId, setLoadingRunsPlanId] = useState<string | null>(null);

  const fetchPlans = useCallback(async () => {
    try {
      const response = await fetch('/api/plans', { cache: 'no-store' });
      const data = (await response.json()) as { plans?: InterviewPlanSummary[]; error?: string };
      if (!response.ok) {
        throw new Error(data.error || 'Could not load saved interview plans.');
      }
      setPlans(data.plans ?? []);
      setError(null);
    } catch (caughtError) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : 'Could not load saved interview plans.',
      );
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    const timer = window.setTimeout(() => void fetchPlans(), 0);
    return () => window.clearTimeout(timer);
  }, [fetchPlans, refreshKey]);

  const loadRunsForPlan = useCallback(async (planId: string) => {
    setLoadingRunsPlanId(planId);
    try {
      const response = await fetch(`/api/runs?planId=${encodeURIComponent(planId)}`, {
        cache: 'no-store',
      });
      const data = (await response.json()) as { runs?: InterviewRunRecord[] };
      if (response.ok) {
        setRunsByPlan((prev) => ({ ...prev, [planId]: data.runs ?? [] }));
      }
    } finally {
      setLoadingRunsPlanId((current) => (current === planId ? null : current));
    }
  }, []);

  // Re-fetch expanded plan's runs whenever refreshKey changes (e.g. after finishing an interview)
  useEffect(() => {
    if (!expandedPlanId) return;
    const timer = window.setTimeout(() => void loadRunsForPlan(expandedPlanId), 0);
    return () => window.clearTimeout(timer);
  }, [expandedPlanId, refreshKey, loadRunsForPlan]);

  function toggleHistory(planId: string) {
    if (expandedPlanId === planId) {
      setExpandedPlanId(null);
      return;
    }
    setExpandedPlanId(planId);
    void loadRunsForPlan(planId);
  }

  return (
    <section className="saved-section" aria-label="Saved interview plans">
      <div className="saved-section-header">
        <div>
          <div className="eyebrow">Your interview library</div>
          <h2>Saved Interviews</h2>
          <p className="saved-subtitle">
            Re-practice any researched role instantly from cache — zero repeat web search wait or
            API cost.
          </p>
        </div>

        <button
          type="button"
          className="ghost-button"
          onClick={() => void fetchPlans()}
          disabled={loading}
        >
          <RefreshCw size={15} className={loading ? 'spin-icon' : undefined} />
          <span>Refresh</span>
        </button>
      </div>

      {error ? <p className="error-message">{error}</p> : null}

      {loading ? (
        <div className="glass-card saved-empty">
          <Loader2 size={20} className="spin-icon" />
          <span>Loading saved interviews…</span>
        </div>
      ) : plans.length === 0 ? (
        <div className="glass-card saved-empty">
          <History size={20} />
          <span>
            No saved plans yet. Research a target role above to generate and cache your first
            multi-round interview blueprint.
          </span>
        </div>
      ) : (
        <div className="saved-grid">
          {plans.map((summary) => {
            const isSelected = summary.id === activePlanId;
            const isExpanded = expandedPlanId === summary.id;
            const runs = runsByPlan[summary.id] ?? [];
            const loadingRuns = loadingRunsPlanId === summary.id;
            const bestTone = scoreTone(summary.bestOverallScore);

            return (
              <article
                key={summary.id}
                className={`glass-card saved-card ${isSelected ? 'saved-card-active' : ''}`}
              >
                <div className="saved-card-top">
                  <div className="saved-card-identity">
                    <h3>{summary.role}</h3>
                    <div className="badge-row">
                      <span className="meta-pill">
                        {EXPERIENCE_LEVEL_LABELS[summary.experienceLevel] ??
                          summary.experienceLevel}
                      </span>
                      {summary.company ? (
                        <span className="meta-pill meta-pill-accent">
                          <Building2 size={13} />
                          {summary.company}
                        </span>
                      ) : null}
                      {summary.hasResume ? (
                        <span className="meta-pill meta-pill-emerald">
                          <FileText size={13} />
                          Resume
                        </span>
                      ) : null}
                      <span className="meta-pill">
                        {summary.recommendedRounds}{' '}
                        {summary.recommendedRounds === 1 ? 'round' : 'rounds'}
                      </span>
                    </div>
                  </div>

                  {summary.bestOverallScore !== null ? (
                    <div className={`score-badge score-${bestTone}`}>
                      <Award size={14} />
                      <span>Best {summary.bestOverallScore}</span>
                    </div>
                  ) : null}
                </div>

                {summary.experienceSummary ? (
                  <p className="saved-summary-text">{summary.experienceSummary}</p>
                ) : null}

                <div className="saved-stats-row">
                  <span>
                    {summary.runCount} {summary.runCount === 1 ? 'attempt' : 'attempts'}
                    {summary.completedCount > 0 ? ` (${summary.completedCount} scored)` : ''}
                  </span>
                  {summary.latestScore !== null ? (
                    <span className="latest-score-inline">
                      <TrendingUp size={13} />
                      Latest: <strong>{summary.latestScore}/100</strong>
                    </span>
                  ) : null}
                  <span>Saved {formatShortDate(summary.createdAt)}</span>
                </div>

                <div className="saved-card-actions">
                  <button
                    type="button"
                    className="practice-again-button"
                    onClick={() => onSelectPlan(summary)}
                  >
                    <Play size={14} />
                    <span>{isSelected ? 'Currently Open' : 'Practice Again'}</span>
                  </button>

                  {summary.runCount > 0 ? (
                    <button
                      type="button"
                      className="ghost-button history-toggle"
                      onClick={() => toggleHistory(summary.id)}
                      aria-expanded={isExpanded}
                    >
                      <History size={14} />
                      <span>Score History</span>
                      {isExpanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                    </button>
                  ) : null}
                </div>

                {isExpanded ? (
                  <div className="runs-history-panel">
                    {loadingRuns ? (
                      <div className="runs-history-status">
                        <Loader2 size={15} className="spin-icon" />
                        <span>Loading attempt history…</span>
                      </div>
                    ) : runs.length === 0 ? (
                      <div className="runs-history-status">No attempts recorded yet.</div>
                    ) : (
                      <ul className="runs-list">
                        {runs.map((run) => {
                          const diffMeta = DIFFICULTY_META[run.difficulty];
                          const overall = run.scorecard?.overall_score ?? run.overall_score;
                          const readiness = run.scorecard?.readiness_score ?? run.readiness_score;
                          return (
                            <li key={run.id} className="run-row">
                              <div className="run-row-meta">
                                <span className={`difficulty-pill difficulty-${diffMeta?.tone ?? 'medium'}`}>
                                  {diffMeta?.label ?? run.difficulty}
                                </span>
                                <span className={`run-status-pill run-status-${run.status}`}>
                                  {run.status.replace('_', ' ')}
                                </span>
                                <span className="run-date">
                                  {formatShortDate(run.completed_at ?? run.started_at)}
                                </span>
                              </div>

                              {overall !== null ? (
                                <div className="run-row-scores">
                                  <span className={`score-chip score-${scoreTone(overall)}`}>
                                    Overall {overall}/100
                                  </span>
                                  {readiness !== null ? (
                                    <span className="score-chip score-neutral">
                                      Readiness {readiness}/100
                                    </span>
                                  ) : null}
                                </div>
                              ) : null}

                              {run.scorecard?.category_scores ? (
                                <div className="run-category-chips">
                                  {CATEGORY_SCORE_META.map((meta) => {
                                    const val = run.scorecard?.category_scores?.[meta.key];
                                    if (typeof val !== 'number') return null;
                                    return (
                                      <span
                                        key={meta.key}
                                        className={`score-chip score-${scoreTone(val)}`}
                                      >
                                        {meta.shortLabel} {Math.round(val)}
                                      </span>
                                    );
                                  })}
                                </div>
                              ) : null}

                              {run.scorecard && run.scorecard.strengths.length > 0 ? (
                                <p className="run-highlight">
                                  Strength: {run.scorecard.strengths[0]}
                                </p>
                              ) : null}

                              {run.focus_area ? (
                                <p className="run-highlight">Drill focus: {run.focus_area}</p>
                              ) : null}

                              <div className="run-row-actions">
                                {run.transcript && run.transcript.length > 0 ? (
                                  <button
                                    type="button"
                                    className="ghost-button run-mini-button"
                                    onClick={() =>
                                      setExpandedTranscriptRunId((current) =>
                                        current === run.id ? null : run.id,
                                      )
                                    }
                                  >
                                    <MessageSquareText size={13} />
                                    <span>
                                      {expandedTranscriptRunId === run.id
                                        ? 'Hide Transcript'
                                        : `Transcript (${run.transcript.length})`}
                                    </span>
                                  </button>
                                ) : null}

                                {(() => {
                                  const target = getWeakestDrillTarget(run.scorecard);
                                  if (!target || !onDrillWeakestArea) return null;
                                  return (
                                    <button
                                      type="button"
                                      className="practice-again-button run-mini-button"
                                      onClick={() => onDrillWeakestArea(summary, target)}
                                    >
                                      <Crosshair size={13} />
                                      <span>Drill: {target.label}</span>
                                    </button>
                                  );
                                })()}
                              </div>

                              {expandedTranscriptRunId === run.id &&
                              run.transcript &&
                              run.transcript.length > 0 ? (
                                <ol className="transcript-turns-list transcript-turns-compact">
                                  {run.transcript.map((turn, idx) => (
                                    <li
                                      key={`${run.id}-${idx}`}
                                      className={`transcript-turn transcript-turn-${turn.role}`}
                                    >
                                      <div className="transcript-turn-meta">
                                        <strong>
                                          {turn.role === 'user' ? 'You' : 'Interviewer'}
                                        </strong>
                                        {turn.stage_title ? (
                                          <span>
                                            R{turn.round_index} · {turn.stage_title}
                                          </span>
                                        ) : null}
                                      </div>
                                      <p>{turn.text}</p>
                                    </li>
                                  ))}
                                </ol>
                              ) : null}
                            </li>
                          );
                        })}
                      </ul>
                    )}
                  </div>
                ) : null}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
