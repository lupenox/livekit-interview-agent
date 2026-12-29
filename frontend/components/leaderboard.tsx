'use client';

/**
 * Phase 5 — Personal Bests & Private Local-First Leaderboard
 *
 * Displays personal best records segmented by difficulty, experience tier, and
 * round count (separating 1-round sprints from 4-round gauntlets), weekly vs.
 * all-time boards, and an optional per-account display alias. Never displays
 * audio or transcripts.
 */

import { FormEvent, useCallback, useEffect, useState } from 'react';
import {
  Award,
  Check,
  Flame,
  Layers,
  Loader2,
  Medal,
  RefreshCw,
  Shield,
  Trophy,
  User,
} from 'lucide-react';

import {
  DIFFICULTY_LEVELS,
  DIFFICULTY_META,
  EXPERIENCE_LEVELS,
  EXPERIENCE_LEVEL_LABELS,
  type ConcreteRoundBucket,
  type Difficulty,
  type ExperienceLevel,
  type LeaderboardPeriod,
  type LeaderboardResponse,
  type RoundBucket,
} from '@/lib/types';

const ROUND_BUCKET_TABS: ReadonlyArray<{ id: RoundBucket; label: string }> = [
  { id: 'sprint_1', label: '1-Round Sprints' },
  { id: 'loop_2_3', label: '2–3 Round Loops' },
  { id: 'gauntlet_4', label: '4-Round Gauntlets' },
  { id: 'all', label: 'All Formats' },
];

const BUCKET_LABELS: Record<ConcreteRoundBucket, string> = {
  sprint_1: '1-Round Sprint',
  loop_2_3: '2–3 Round Loop',
  gauntlet_4: '4-Round Gauntlet',
};

function formatDateShort(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}

function scoreTone(score: number): 'high' | 'mid' | 'low' {
  if (score >= 80) return 'high';
  if (score >= 60) return 'mid';
  return 'low';
}

export function Leaderboard({ refreshKey }: { refreshKey: number }) {
  const [period, setPeriod] = useState<LeaderboardPeriod>('weekly');
  const [roundBucket, setRoundBucket] = useState<RoundBucket>('sprint_1');
  const [difficultyFilter, setDifficultyFilter] = useState<Difficulty | 'all'>('all');
  const [levelFilter, setLevelFilter] = useState<ExperienceLevel | 'all'>('all');

  const [data, setData] = useState<LeaderboardResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const [aliasInput, setAliasInput] = useState('');
  const [aliasInitialized, setAliasInitialized] = useState(false);
  const [savingAlias, setSavingAlias] = useState(false);
  const [aliasMessage, setAliasMessage] = useState<string | null>(null);

  const loadLeaderboard = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        period,
        roundBucket,
        difficulty: difficultyFilter,
        experienceLevel: levelFilter,
      });
      const response = await fetch(`/api/leaderboard?${params.toString()}`, {
        cache: 'no-store',
      });
      const payload = (await response.json()) as LeaderboardResponse & { error?: string };
      if (!response.ok) {
        throw new Error(payload.error || 'Could not load leaderboard.');
      }
      setData(payload);
      if (!aliasInitialized) {
        setAliasInput(payload.displayAlias === 'You' ? '' : payload.displayAlias);
        setAliasInitialized(true);
      }
      setError(null);
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : 'Could not load leaderboard.');
    } finally {
      setLoading(false);
    }
  }, [period, roundBucket, difficultyFilter, levelFilter, aliasInitialized]);

  useEffect(() => {
    const timer = window.setTimeout(() => void loadLeaderboard(), 0);
    return () => window.clearTimeout(timer);
  }, [loadLeaderboard, refreshKey]);

  async function handleSaveAlias(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSavingAlias(true);
    setAliasMessage(null);
    setError(null);
    try {
      const response = await fetch('/api/settings', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ displayAlias: aliasInput }),
      });
      const payload = (await response.json()) as { displayAlias?: string; error?: string };
      if (!response.ok) {
        throw new Error(payload.error || 'Unable to save display alias.');
      }
      setAliasInput(payload.displayAlias ?? '');
      setAliasMessage(
        payload.displayAlias
          ? `Display alias updated to "${payload.displayAlias}".`
          : 'Display alias cleared.',
      );
      await loadLeaderboard();
    } catch (caughtError) {
      setError(caughtError instanceof Error ? caughtError.message : 'Unable to save alias.');
    } finally {
      setSavingAlias(false);
    }
  }

  const bests = data?.personalBests;

  return (
    <section className="dashboard-shell" aria-label="Personal bests and private leaderboard">
      <div className="saved-section-header">
        <div>
          <div className="eyebrow">Private Local-First Boards</div>
          <h2>Personal Bests &amp; Leaderboard</h2>
          <p className="saved-subtitle">
            Track your top runs separately across 1-round sprints and 4-round gauntlets. Scores
            only — audio and transcripts are never exposed here.
          </p>
        </div>

        <button
          type="button"
          className="ghost-button"
          onClick={() => void loadLeaderboard()}
          disabled={loading}
        >
          <RefreshCw size={15} className={loading ? 'spin-icon' : undefined} />
          <span>Refresh</span>
        </button>
      </div>

      {/* ── Optional Local Display Alias ── */}
      <form className="glass-card alias-bar" onSubmit={handleSaveAlias}>
        <div className="alias-bar-copy">
          <div className="card-heading-title">
            <User size={16} />
            <span>Optional Local Display Alias</span>
          </div>
          <small className="muted-caption">
            Stored privately in your account for your personal board. Never shares transcripts or
            audio.
          </small>
        </div>

        <div className="alias-bar-controls">
          <input
            value={aliasInput}
            onChange={(event) => setAliasInput(event.target.value)}
            maxLength={40}
            placeholder="e.g. NeuralWolf (optional)"
            aria-label="Local display alias"
          />
          <button type="submit" className="secondary-button" disabled={savingAlias}>
            <Check size={15} />
            <span>{savingAlias ? 'Saving…' : 'Save Alias'}</span>
          </button>
        </div>
      </form>

      {aliasMessage ? <div className="delta-banner delta-up">{aliasMessage}</div> : null}
      {error ? <p className="error-message">{error}</p> : null}

      {loading && !data ? (
        <div className="glass-card saved-empty">
          <Loader2 size={20} className="spin-icon" />
          <span>Loading your personal bests…</span>
        </div>
      ) : data && bests ? (
        <>
          {/* ── Personal Bests Cards ── */}
          <div className="stats-kpi-grid">
            <div className="glass-card kpi-card">
              <div className="kpi-label">
                <Trophy size={15} />
                <span>Highest Overall</span>
              </div>
              <strong
                className={`kpi-value ${
                  bests.highestOverall
                    ? `score-text-${scoreTone(bests.highestOverall.overallScore)}`
                    : ''
                }`}
              >
                {bests.highestOverall ? `${bests.highestOverall.overallScore}/100` : '—'}
              </strong>
              <span className="kpi-sub">
                {bests.highestOverall
                  ? `${bests.highestOverall.role} · ${DIFFICULTY_META[bests.highestOverall.difficulty].label}`
                  : 'Complete a scored session'}
              </span>
            </div>

            <div className="glass-card kpi-card">
              <div className="kpi-label">
                <Flame size={15} />
                <span>Best Grill Me</span>
              </div>
              <strong
                className={`kpi-value ${
                  bests.bestGrillMe
                    ? `score-text-${scoreTone(bests.bestGrillMe.overallScore)}`
                    : ''
                }`}
              >
                {bests.bestGrillMe ? `${bests.bestGrillMe.overallScore}/100` : '—'}
              </strong>
              <span className="kpi-sub">
                {bests.bestGrillMe
                  ? `${bests.bestGrillMe.roundCount}R · ${bests.bestGrillMe.role}`
                  : 'Try a Grill Me stress test'}
              </span>
            </div>

            <div className="glass-card kpi-card">
              <div className="kpi-label">
                <Layers size={15} />
                <span>Best 4-Round Gauntlet</span>
              </div>
              <strong
                className={`kpi-value ${
                  bests.bestFourRoundGauntlet
                    ? `score-text-${scoreTone(bests.bestFourRoundGauntlet.overallScore)}`
                    : ''
                }`}
              >
                {bests.bestFourRoundGauntlet
                  ? `${bests.bestFourRoundGauntlet.overallScore}/100`
                  : '—'}
              </strong>
              <span className="kpi-sub">
                {bests.bestFourRoundGauntlet
                  ? `${bests.bestFourRoundGauntlet.role} · Readiness ${bests.bestFourRoundGauntlet.readinessScore}`
                  : 'Complete a full 4-round loop'}
              </span>
            </div>

            <div className="glass-card kpi-card">
              <div className="kpi-label">
                <Award size={15} />
                <span>Best 1-Round Sprint</span>
              </div>
              <strong
                className={`kpi-value ${
                  bests.bestOneRoundSprint
                    ? `score-text-${scoreTone(bests.bestOneRoundSprint.overallScore)}`
                    : ''
                }`}
              >
                {bests.bestOneRoundSprint ? `${bests.bestOneRoundSprint.overallScore}/100` : '—'}
              </strong>
              <span className="kpi-sub">
                Longest streak: {bests.longestStreakDays}{' '}
                {bests.longestStreakDays === 1 ? 'day' : 'days'}
              </span>
            </div>
          </div>

          {/* ── Segmented Board Controls & Rankings ── */}
          <div className="glass-card section-card">
            <div className="leaderboard-controls">
              <div className="provider-tabs" role="tablist" aria-label="Round format board">
                {ROUND_BUCKET_TABS.map((tab) => (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={roundBucket === tab.id}
                    className={`provider-tab ${roundBucket === tab.id ? 'provider-tab-active' : ''}`}
                    onClick={() => setRoundBucket(tab.id)}
                  >
                    {tab.label}
                  </button>
                ))}
              </div>

              <div className="leaderboard-filter-row">
                <div className="nav-view-tabs" role="tablist" aria-label="Timeframe">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={period === 'weekly'}
                    className={`nav-tab-button ${period === 'weekly' ? 'nav-tab-active' : ''}`}
                    onClick={() => setPeriod('weekly')}
                  >
                    Weekly
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={period === 'all_time'}
                    className={`nav-tab-button ${period === 'all_time' ? 'nav-tab-active' : ''}`}
                    onClick={() => setPeriod('all_time')}
                  >
                    All-Time
                  </button>
                </div>

                <select
                  value={difficultyFilter}
                  onChange={(event) =>
                    setDifficultyFilter(event.target.value as Difficulty | 'all')
                  }
                  aria-label="Filter by difficulty"
                  className="leaderboard-select"
                >
                  <option value="all">All difficulties</option>
                  {DIFFICULTY_LEVELS.map((diff) => (
                    <option key={diff} value={diff}>
                      {DIFFICULTY_META[diff].label}
                    </option>
                  ))}
                </select>

                <select
                  value={levelFilter}
                  onChange={(event) =>
                    setLevelFilter(event.target.value as ExperienceLevel | 'all')
                  }
                  aria-label="Filter by experience level"
                  className="leaderboard-select"
                >
                  <option value="all">All levels</option>
                  {EXPERIENCE_LEVELS.map((lvl) => (
                    <option key={lvl.value} value={lvl.value}>
                      {lvl.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {data.entries.length === 0 ? (
              <div className="stats-empty-chart">
                No completed runs match this board yet. Finish a{' '}
                {roundBucket === 'all'
                  ? 'mock interview'
                  : ROUND_BUCKET_TABS.find((t) => t.id === roundBucket)?.label.toLowerCase()}{' '}
                to claim the #1 spot.
              </div>
            ) : (
              <ol className="leaderboard-list">
                {data.entries.map((entry) => {
                  const diffMeta = DIFFICULTY_META[entry.difficulty];
                  return (
                    <li key={entry.runId} className="leaderboard-row">
                      <div className="leaderboard-rank">
                        <Medal size={16} />
                        <strong>#{entry.rank}</strong>
                      </div>

                      <div className="leaderboard-entry-main">
                        <div className="leaderboard-entry-title">
                          <strong>{entry.alias}</strong>
                          <span>{entry.role}</span>
                          {entry.company ? <span className="meta-pill meta-pill-accent">{entry.company}</span> : null}
                        </div>

                        <div className="badge-row">
                          <span className={`difficulty-pill difficulty-${diffMeta.tone}`}>
                            {diffMeta.label}
                          </span>
                          <span className="meta-pill">
                            {EXPERIENCE_LEVEL_LABELS[entry.experienceLevel]}
                          </span>
                          <span className="meta-pill">{BUCKET_LABELS[entry.roundBucket]}</span>
                          <span className="meta-pill">Rubric {entry.rubricVersion}</span>
                          {entry.badges.map((badge) => (
                            <span key={badge} className="meta-pill meta-pill-emerald">
                              {badge}
                            </span>
                          ))}
                        </div>
                      </div>

                      <div className="leaderboard-entry-scores">
                        <strong className={`score-text-${scoreTone(entry.overallScore)}`}>
                          {entry.overallScore}/100
                        </strong>
                        <small>Readiness {entry.readinessScore}</small>
                        <small>{formatDateShort(entry.completedAt)}</small>
                      </div>
                    </li>
                  );
                })}
              </ol>
            )}
          </div>

          {/* ── Personal Records Matrix by Difficulty / Level / Round Bucket ── */}
          {bests.byBucket.length > 0 ? (
            <div className="glass-card section-card">
              <div className="card-heading">
                <div className="card-heading-title">
                  <Trophy size={17} />
                  <span>Personal Bests by Tier</span>
                </div>
                <small className="muted-caption">Difficulty × Experience × Round Format</small>
              </div>
              <div className="bucket-records-grid">
                {bests.byBucket.map((rec) => (
                  <div
                    key={`${rec.difficulty}-${rec.experienceLevel}-${rec.roundBucket}`}
                    className="bucket-record-card"
                  >
                    <div className="badge-row">
                      <span
                        className={`difficulty-pill difficulty-${DIFFICULTY_META[rec.difficulty].tone}`}
                      >
                        {DIFFICULTY_META[rec.difficulty].label}
                      </span>
                      <span className="meta-pill">
                        {EXPERIENCE_LEVEL_LABELS[rec.experienceLevel]}
                      </span>
                    </div>
                    <div className="bucket-record-meta">{BUCKET_LABELS[rec.roundBucket]}</div>
                    <div className="bucket-record-score">
                      <strong className={`score-text-${scoreTone(rec.bestOverall)}`}>
                        Best {rec.bestOverall}/100
                      </strong>
                      <small>
                        Readiness {rec.bestReadiness} · {rec.attempts}{' '}
                        {rec.attempts === 1 ? 'run' : 'runs'}
                      </small>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          ) : null}

          <aside className="session-note">
            <Shield size={18} />
            <div>
              <strong>Private Beta Local-First Board</strong>
              <span>
                Your personal records live strictly in your isolated account database. Opt-in
                community leaderboard sync is planned as a future multi-host feature and will only
                ever share aggregate scores—never audio or transcripts.
              </span>
            </div>
          </aside>
        </>
      ) : null}
    </section>
  );
}
