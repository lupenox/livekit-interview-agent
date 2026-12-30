'use client';

/**
 * Researched Interview Plan Preview & Session Configurator
 *
 * Control Flow Map
 * ----------------
 * receive `plan` (fresh or cached) -> render market requirements, resume insights & cited sources
 *   -> user tunes Difficulty slider (`easy`..`grill_me`) and Rounds slider (`1..plan.rounds.length`)
 *   -> inspect included rounds, stages, durations & topics
 *   -> optionally trigger `onRefreshResearch()` (`forceRefresh: true`)
 *   -> click "Start Voice Interview" -> `onStartInterview()`
 */

import { useMemo } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  BookOpen,
  Building2,
  CheckCircle2,
  Clock,
  Cpu,
  Crosshair,
  ExternalLink,
  FileText,
  Flame,
  Globe,
  Layers,
  Loader2,
  Mic2,
  RefreshCw,
  Sliders,
  Sparkles,
  X,
} from 'lucide-react';

import {
  DIFFICULTY_LEVELS,
  DIFFICULTY_META,
  EXPERIENCE_LEVEL_LABELS,
  ROUND_TYPE_LABELS,
  type Difficulty,
  type InterviewPlan,
  type LLMProviderCatalogItem,
  type LLMProviderId,
} from '@/lib/types';

// ── Formatting Helpers ───────────────────────────────────────────────────────

function formatStageDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const mins = Math.floor(seconds / 60);
  const rem = seconds % 60;
  return rem === 0 ? `${mins}m` : `${mins}m ${rem}s`;
}

function formatTotalMinutes(totalSeconds: number): string {
  const mins = Math.max(1, Math.round(totalSeconds / 60));
  return `~${mins} min`;
}

function formatSourceLabel(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.replace(/^www\./, '');
    const pathPart = parsed.pathname === '/' ? '' : parsed.pathname.slice(0, 36);
    return `${host}${pathPart}${parsed.pathname.length > 36 ? '…' : ''}`;
  } catch {
    return rawUrl;
  }
}

function isSafeHttpUrl(rawUrl: string): boolean {
  return rawUrl.startsWith('https://') || rawUrl.startsWith('http://');
}

// ── Component ────────────────────────────────────────────────────────────────

type PlanPreviewProps = {
  plan: InterviewPlan;
  cached: boolean;
  participantName: string;
  onParticipantNameChange: (name: string) => void;
  difficulty: Difficulty;
  onDifficultyChange: (difficulty: Difficulty) => void;
  totalRounds: number;
  onTotalRoundsChange: (rounds: number) => void;
  startRoundIndex?: number;
  onStartRoundIndexChange?: (index: number) => void;
  focusArea?: string;
  onFocusAreaChange?: (value: string) => void;
  onClearDrillFocus?: () => void;
  providers: LLMProviderCatalogItem[];
  selectedProvider: LLMProviderId;
  selectedModel: string;
  onProviderChange: (provider: LLMProviderId) => void;
  onModelChange: (model: string) => void;
  isRefreshing: boolean;
  isStarting: boolean;
  error: string;
  onRefreshResearch: () => void;
  onStartInterview: () => void;
  onBackToForm: () => void;
};

export function PlanPreview({
  plan,
  cached,
  participantName,
  onParticipantNameChange,
  difficulty,
  onDifficultyChange,
  totalRounds,
  onTotalRoundsChange,
  startRoundIndex = 0,
  onStartRoundIndexChange,
  focusArea = '',
  onFocusAreaChange,
  onClearDrillFocus,
  providers,
  selectedProvider,
  selectedModel,
  onProviderChange,
  onModelChange,
  isRefreshing,
  isStarting,
  error,
  onRefreshResearch,
  onStartInterview,
  onBackToForm,
}: PlanPreviewProps) {
  const maxRounds = Math.max(1, plan.rounds.length);
  const clampedStartIndex = Math.max(0, Math.min(maxRounds - 1, startRoundIndex));
  const remainingRounds = Math.max(1, maxRounds - clampedStartIndex);
  const effectiveRounds = Math.max(1, Math.min(remainingRounds, totalRounds));
  const difficultyIndex = Math.max(0, DIFFICULTY_LEVELS.indexOf(difficulty));
  const difficultyInfo = DIFFICULTY_META[difficulty];
  const activeProviderEntry =
    providers.find((item) => item.id === selectedProvider) ?? providers[0] ?? null;

  const { totalDurationSeconds, totalStages } = useMemo(() => {
    const included = plan.rounds.slice(clampedStartIndex, clampedStartIndex + effectiveRounds);
    let duration = 0;
    let stages = 0;
    for (const round of included) {
      for (const stage of round.stages) {
        duration += stage.duration_seconds;
        stages += 1;
      }
    }
    return { totalDurationSeconds: duration, totalStages: stages };
  }, [plan.rounds, clampedStartIndex, effectiveRounds]);

  const hasResumeInsights =
    plan.resume_highlights.length > 0 || plan.resume_questions.length > 0;
  const safeSources = plan.sources.filter(isSafeHttpUrl);

  return (
    <section className="plan-preview-shell">
      {/* ── Top Action & Identity Header ── */}
      <div className="plan-top-bar">
        <button type="button" className="ghost-button" onClick={onBackToForm}>
          <ArrowLeft size={16} />
          <span>New research</span>
        </button>

        <div className="plan-top-actions">
          <span className={`status-badge ${cached ? 'badge-cached' : 'badge-fresh'}`}>
            <Sparkles size={13} />
            {cached ? 'Loaded from your history' : 'Fresh Grok 4.7 research'}
          </span>

          <button
            type="button"
            className="secondary-button"
            onClick={onRefreshResearch}
            disabled={isRefreshing || isStarting}
          >
            <RefreshCw size={15} className={isRefreshing ? 'spin-icon' : undefined} />
            <span>{isRefreshing ? 'Refreshing web search…' : 'Refresh Web Research'}</span>
          </button>
        </div>
      </div>

      {/* ── Hero Summary Banner ── */}
      <header className="glass-card plan-header-card">
        <div className="plan-header-main">
          <div className="eyebrow">Researched Interview Blueprint</div>
          <h2 className="plan-title">{plan.role}</h2>

          <div className="badge-row">
            <span className="meta-pill">
              {EXPERIENCE_LEVEL_LABELS[plan.experience_level] ?? plan.experience_level}
            </span>
            {plan.company ? (
              <span className="meta-pill meta-pill-accent">
                <Building2 size={14} />
                {plan.company}
              </span>
            ) : null}
            {plan.experience_summary ? (
              <span className="meta-pill">{plan.experience_summary}</span>
            ) : null}
            {hasResumeInsights ? (
              <span className="meta-pill meta-pill-emerald">
                <FileText size={14} />
                Resume tailored
              </span>
            ) : null}
          </div>
        </div>

        <div className="plan-header-metrics">
          <div className="metric-box">
            <span className="metric-label">Recommended</span>
            <strong className="metric-value">
              {plan.recommended_rounds} {plan.recommended_rounds === 1 ? 'round' : 'rounds'}
            </strong>
          </div>
          <div className="metric-box">
            <span className="metric-label">Selected loop</span>
            <strong className="metric-value">
              {effectiveRounds} {effectiveRounds === 1 ? 'round' : 'rounds'} · {totalStages} stages
            </strong>
          </div>
          <div className="metric-box">
            <span className="metric-label">Estimated time</span>
            <strong className="metric-value">{formatTotalMinutes(totalDurationSeconds)}</strong>
          </div>
        </div>
      </header>

      {/* ── Focused Drill Banner (when launched from Drill Weakest Area) ── */}
      {focusArea.trim() ? (
        <div className="glass-card drill-focus-banner">
          <div className="drill-focus-header">
            <div className="card-heading-title">
              <Crosshair size={17} />
              <span>Focused Drill Mode (1-Round Preset · Editable)</span>
            </div>
            {onClearDrillFocus ? (
              <button
                type="button"
                className="ghost-button run-mini-button"
                onClick={onClearDrillFocus}
              >
                <X size={14} />
                <span>Clear Drill Focus</span>
              </button>
            ) : null}
          </div>

          <div className="drill-focus-controls">
            <label className="compact-label drill-focus-input">
              <span>Targeted weakness / drill focus</span>
              <input
                value={focusArea}
                onChange={(event) => onFocusAreaChange?.(event.target.value)}
                maxLength={180}
                placeholder="e.g. AI System Design & Trade-offs — latency math"
              />
            </label>

            {plan.rounds.length > 1 && onStartRoundIndexChange ? (
              <label className="compact-label">
                <span>Starting round</span>
                <select
                  value={clampedStartIndex}
                  onChange={(event) => onStartRoundIndexChange(Number(event.target.value))}
                  aria-label="Starting round for focused drill"
                >
                  {plan.rounds.map((round, index) => (
                    <option key={`${round.round_type}-${index}`} value={index}>
                      Round {index + 1}: {round.title}
                    </option>
                  ))}
                </select>
              </label>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* ── Interactive Controls: Difficulty Slider + Rounds Selector ── */}
      <div className="controls-grid">
        <div className="glass-card control-card">
          <div className="card-heading">
            <div className="card-heading-title">
              <Flame size={17} />
              <span>Interviewer Difficulty</span>
            </div>
            <span className={`difficulty-pill difficulty-${difficultyInfo.tone}`}>
              {difficultyInfo.label} · {difficultyInfo.shortLabel}
            </span>
          </div>

          <div className="slider-wrap">
            <input
              type="range"
              min={0}
              max={DIFFICULTY_LEVELS.length - 1}
              step={1}
              value={difficultyIndex}
              aria-label="Interview difficulty"
              className={`range-slider range-${difficultyInfo.tone}`}
              onChange={(event) => {
                const idx = Number(event.target.value);
                const next = DIFFICULTY_LEVELS[idx];
                if (next) onDifficultyChange(next);
              }}
            />

            <div className="slider-stops" role="radiogroup" aria-label="Difficulty presets">
              {DIFFICULTY_LEVELS.map((level) => {
                const info = DIFFICULTY_META[level];
                const isActive = level === difficulty;
                return (
                  <button
                    key={level}
                    type="button"
                    role="radio"
                    aria-checked={isActive}
                    className={`slider-stop ${isActive ? `slider-stop-active stop-${info.tone}` : ''}`}
                    onClick={() => onDifficultyChange(level)}
                  >
                    {info.label}
                  </button>
                );
              })}
            </div>
          </div>

          <p className="control-description">{difficultyInfo.description}</p>
        </div>

        <div className="glass-card control-card">
          <div className="card-heading">
            <div className="card-heading-title">
              <Sliders size={17} />
              <span>Rounds to Practice</span>
            </div>
            <span className="meta-pill">
              {effectiveRounds} of {maxRounds} {maxRounds === 1 ? 'round' : 'rounds'}
            </span>
          </div>

          {maxRounds > 1 ? (
            <div className="slider-wrap">
              <input
                type="range"
                min={1}
                max={maxRounds}
                step={1}
                value={effectiveRounds}
                aria-label="Number of interview rounds"
                className="range-slider range-rounds"
                onChange={(event) => onTotalRoundsChange(Number(event.target.value))}
              />
              <div className="slider-stops">
                {plan.rounds.map((round, index) => {
                  const count = index + 1;
                  const isActive = count === effectiveRounds;
                  const isRecommended = count === plan.recommended_rounds;
                  return (
                    <button
                      key={`${round.round_type}-${index}`}
                      type="button"
                      className={`slider-stop ${isActive ? 'slider-stop-active stop-medium' : ''}`}
                      onClick={() => onTotalRoundsChange(count)}
                    >
                      {count}R{isRecommended ? ' ★' : ''}
                    </button>
                  );
                })}
              </div>
            </div>
          ) : (
            <div className="single-round-note">
              This role blueprint is focused into 1 streamlined round.
            </div>
          )}

          <p className="control-description">
            Estimated voice session: <strong>{formatTotalMinutes(totalDurationSeconds)}</strong>{' '}
            across <strong>{totalStages}</strong> structured{' '}
            {totalStages === 1 ? 'stage' : 'stages'}. Starred count (★) marks Grok&apos;s
            recommended loop depth.
          </p>
        </div>
      </div>

      {/* ── Spoken Interview Model & Provider Selector ── */}
      {providers.length > 0 ? (
        <div className="glass-card model-selector-card">
          <div className="card-heading">
            <div className="card-heading-title">
              <Cpu size={17} />
              <span>Spoken Interview Model</span>
            </div>
            <span
              className={`meta-pill ${
                activeProviderEntry?.configured ? 'meta-pill-emerald' : 'meta-pill-warning'
              }`}
            >
              {activeProviderEntry?.configured ? 'Ready' : 'API key missing'}
            </span>
          </div>

          <div className="provider-tabs" role="radiogroup" aria-label="Voice interview LLM provider">
            {providers.map((provider) => {
              const isSelected = provider.id === selectedProvider;
              return (
                <button
                  key={provider.id}
                  type="button"
                  role="radio"
                  aria-checked={isSelected}
                  className={`provider-tab ${isSelected ? 'provider-tab-active' : ''} ${
                    !provider.configured ? 'provider-tab-unconfigured' : ''
                  }`}
                  onClick={() => onProviderChange(provider.id)}
                >
                  <span
                    className={`provider-dot ${
                      provider.configured ? 'provider-dot-ready' : 'provider-dot-missing'
                    }`}
                    aria-hidden="true"
                  />
                  <span>{provider.label}</span>
                </button>
              );
            })}
          </div>

          {activeProviderEntry ? (
            <div className="model-selector-row">
              <label className="model-select-label">
                <span>Model</span>
                <select
                  value={selectedModel}
                  onChange={(event) => onModelChange(event.target.value)}
                  aria-label="Spoken interview model"
                >
                  {activeProviderEntry.models.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.label}
                      {model.note ? ` — ${model.note}` : ''} ({model.id})
                    </option>
                  ))}
                </select>
              </label>
              <p className="control-description model-selector-hint">
                Controls the live voice interviewer and scorecard grader for this run. Plan
                research stays on Grok 4.7 web search.
              </p>
            </div>
          ) : null}

          {activeProviderEntry && !activeProviderEntry.configured ? (
            <div className="provider-missing-banner" role="alert">
              <AlertTriangle size={16} />
              <span>
                <strong>{activeProviderEntry.label}</strong> requires{' '}
                <code>{activeProviderEntry.missingEnvHint}</code> on the server. Add it to{' '}
                <code>.env</code> or select a configured provider before starting.
              </span>
            </div>
          ) : null}
        </div>
      ) : null}

      {/* ── Rounds & Stages Breakdown ── */}
      <div className="glass-card section-card">
        <div className="card-heading">
          <div className="card-heading-title">
            <Layers size={17} />
            <span>Interview Loop Breakdown</span>
          </div>
          <small className="muted-caption">
            {clampedStartIndex > 0
              ? `Starting at Round ${clampedStartIndex + 1} (${effectiveRounds} ${effectiveRounds === 1 ? 'round' : 'rounds'} active)`
              : `First ${effectiveRounds} ${effectiveRounds === 1 ? 'round' : 'rounds'} active in this session`}
          </small>
        </div>

        <div className="rounds-list">
          {plan.rounds.map((round, roundIndex) => {
            const included =
              roundIndex >= clampedStartIndex && roundIndex < clampedStartIndex + effectiveRounds;
            const roundDuration = round.stages.reduce((sum, st) => sum + st.duration_seconds, 0);
            return (
              <article
                key={`${round.round_type}-${roundIndex}`}
                className={`round-card ${included ? 'round-included' : 'round-excluded'}`}
              >
                <div className="round-card-header">
                  <div>
                    <div className="round-kicker">
                      <span className="round-number">Round {roundIndex + 1}</span>
                      <span className="round-type-tag">
                        {ROUND_TYPE_LABELS[round.round_type] ?? round.round_type}
                      </span>
                      {!included ? <span className="excluded-tag">Skipped</span> : null}
                    </div>
                    <h3>{round.title}</h3>
                    <p className="round-rationale">{round.rationale}</p>
                  </div>
                  <div className="round-duration-pill">
                    <Clock size={14} />
                    <span>{formatTotalMinutes(roundDuration)}</span>
                  </div>
                </div>

                <div className="stages-grid">
                  {round.stages.map((stage, stageIndex) => (
                    <div key={`${stage.stage}-${stageIndex}`} className="stage-item">
                      <div className="stage-item-header">
                        <strong>{stage.title}</strong>
                        <span className="stage-duration">
                          {formatStageDuration(stage.duration_seconds)}
                        </span>
                      </div>

                      {stage.focus_topics.length > 0 ? (
                        <div className="topic-chips">
                          {stage.focus_topics.map((topic, idx) => (
                            <span key={`${topic}-${idx}`} className="topic-chip">
                              {topic}
                            </span>
                          ))}
                        </div>
                      ) : null}

                      {stage.sample_questions.length > 0 ? (
                        <ul className="stage-questions">
                          {stage.sample_questions.slice(0, 2).map((question, idx) => (
                            <li key={`${idx}-${question.slice(0, 24)}`}>{question}</li>
                          ))}
                        </ul>
                      ) : null}
                    </div>
                  ))}
                </div>
              </article>
            );
          })}
        </div>
      </div>

      {/* ── Market Requirements & Tailored Resume Insights ── */}
      <div className={`insights-grid ${hasResumeInsights ? 'insights-two-col' : ''}`}>
        <div className="glass-card section-card">
          <div className="card-heading">
            <div className="card-heading-title">
              <BookOpen size={17} />
              <span>Researched Market Requirements</span>
            </div>
            <small className="muted-caption">{plan.market_requirements.length} expectations</small>
          </div>

          <ul className="insight-list">
            {plan.market_requirements.map((item, idx) => (
              <li key={`${idx}-${item.slice(0, 24)}`}>
                <CheckCircle2 size={15} />
                <span>{item}</span>
              </li>
            ))}
          </ul>
        </div>

        {hasResumeInsights ? (
          <div className="glass-card section-card">
            <div className="card-heading">
              <div className="card-heading-title">
                <FileText size={17} />
                <span>Tailored to Your Resume</span>
              </div>
              <small className="muted-caption">Personalized probes</small>
            </div>

            {plan.resume_highlights.length > 0 ? (
              <div className="resume-subsection">
                <h4>Key Highlights Referenced</h4>
                <ul className="insight-list">
                  {plan.resume_highlights.map((item, idx) => (
                    <li key={`${idx}-${item.slice(0, 24)}`}>
                      <Sparkles size={15} />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}

            {plan.resume_questions.length > 0 ? (
              <div className="resume-subsection">
                <h4>Targeted Resume Follow-Ups</h4>
                <ul className="insight-list insight-list-subtle">
                  {plan.resume_questions.map((item, idx) => (
                    <li key={`${idx}-${item.slice(0, 24)}`}>
                      <ArrowRight size={14} />
                      <span>{item}</span>
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </div>
        ) : null}
      </div>

      {/* ── Cited Sources ── */}
      {safeSources.length > 0 ? (
        <div className="glass-card section-card">
          <div className="card-heading">
            <div className="card-heading-title">
              <Globe size={17} />
              <span>Cited Web Sources</span>
            </div>
            <small className="muted-caption">{safeSources.length} references</small>
          </div>

          <div className="sources-list">
            {safeSources.map((url) => (
              <a
                key={url}
                href={url}
                target="_blank"
                rel="noopener noreferrer"
                className="source-link"
              >
                <span>{formatSourceLabel(url)}</span>
                <ExternalLink size={13} />
              </a>
            ))}
          </div>
        </div>
      ) : null}

      {/* ── Start Voice Interview Launch Bar ── */}
      <div className="glass-card launch-bar">
        <div className="launch-candidate">
          <label className="compact-label">
            <span>Candidate name</span>
            <input
              value={participantName}
              onChange={(event) => onParticipantNameChange(event.target.value)}
              maxLength={60}
              placeholder="Your name"
            />
          </label>
          <div className="launch-summary">
            <Mic2 size={16} />
            <span>
              Ready for <strong>{difficultyInfo.label}</strong> ·{' '}
              <strong>
                {effectiveRounds} {effectiveRounds === 1 ? 'round' : 'rounds'}
              </strong>{' '}
              ({formatTotalMinutes(totalDurationSeconds)})
            </span>
          </div>
        </div>

        <div className="launch-cta-col">
          {error ? <p className="error-message launch-error">{error}</p> : null}
          <button
            type="button"
            className="primary-button launch-button"
            disabled={
              isStarting ||
              isRefreshing ||
              !participantName.trim() ||
              Boolean(activeProviderEntry && !activeProviderEntry.configured)
            }
            onClick={onStartInterview}
          >
            {isStarting ? (
              <>
                <Loader2 size={18} className="spin-icon" />
                <span>Connecting voice room…</span>
              </>
            ) : (
              <>
                <span>{focusArea.trim() ? 'Start Focused Drill' : 'Start Voice Interview'}</span>
                <ArrowRight size={19} />
              </>
            )}
          </button>
        </div>
      </div>
    </section>
  );
}
