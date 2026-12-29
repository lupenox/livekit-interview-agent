'use client';

/**
 * LiveKit Interview Room & Post-Interview Scorecard UI
 *
 * Control Flow Map
 * ----------------
 * Phase 1 (`live`):
 *   mount `LiveKitRoom` -> display role, company, difficulty & round badges
 *   -> tick elapsed timer -> render `<BarVisualizer />`, `<CreditsHealth />`, `<ControlBar />`
 *   -> user ends call or room disconnects -> if `connection.runId` exists, enter Phase 2 (`scorecard`)
 *
 * Phase 2 (`scorecard`):
 *   poll `GET /api/runs?runId=<id>` while `status === 'in_progress'` (up to 10 polls / ~20s)
 *   -> render Post-Interview Scorecard (overall, readiness, delta vs. prior best, strengths,
 *      areas to improve, next steps) with "Practice Again" and "Back to Planner" actions
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  BarVisualizer,
  ControlBar,
  LiveKitRoom,
  RoomAudioRenderer,
  useVoiceAssistant,
} from '@livekit/components-react';
import {
  ArrowLeft,
  ArrowRight,
  Award,
  Building2,
  CheckCircle2,
  Flame,
  Layers,
  Loader2,
  RefreshCw,
  RotateCcw,
  ShieldCheck,
  Sparkles,
  Target,
  TimerReset,
  TrendingUp,
} from 'lucide-react';

import { CreditsHealth } from './credits-health';
import {
  DIFFICULTY_META,
  EXPERIENCE_LEVEL_LABELS,
  type ConnectionDetails,
  type Difficulty,
  type ExperienceLevel,
  type InterviewRunRecord,
} from '@/lib/types';

export type { ConnectionDetails };

// ── Constants & Formatting Helpers ───────────────────────────────────────────

const STATUS_COPY: Record<string, string> = {
  disconnected: 'Connecting to interviewer…',
  connecting: 'Connecting to interviewer…',
  initializing: 'Preparing the interview…',
  listening: 'Listening — take your time',
  thinking: 'Considering your answer…',
  speaking: 'Interviewer is speaking',
  failed: 'Connection needs attention',
};

const DEFAULT_STATUS_COPY = 'Interview in progress';
const SCORECARD_POLL_INTERVAL_MS = 2000;
const SCORECARD_MAX_POLLS = 10;

function formatElapsed(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60).toString().padStart(2, '0');
  const seconds = (totalSeconds % 60).toString().padStart(2, '0');
  return `${minutes}:${seconds}`;
}

function clampScore(score: number): number {
  return Math.max(0, Math.min(100, Math.round(score)));
}

function scoreTone(score: number): 'high' | 'mid' | 'low' {
  if (score >= 80) return 'high';
  if (score >= 60) return 'mid';
  return 'low';
}

// ── Props ────────────────────────────────────────────────────────────────────

type InterviewRoomProps = {
  admin?: boolean;
  connection: ConnectionDetails;
  targetRole: string;
  company?: string | null;
  difficulty?: Difficulty;
  experienceLevel?: ExperienceLevel;
  totalRounds?: number;
  previousBestScore?: number | null;
  onPracticeAgain?: () => void;
  onLeave: () => void;
};

type InterviewExperienceProps = {
  admin: boolean;
  targetRole: string;
  company?: string | null;
  difficulty: Difficulty;
  experienceLevel?: ExperienceLevel;
  totalRounds: number;
  onEndCall: () => void;
};

// ── Main Room Wrapper (Live Call -> Scorecard Handoff) ───────────────────────

export function InterviewRoom({
  admin = false,
  connection,
  targetRole,
  company = null,
  difficulty = 'medium',
  experienceLevel,
  totalRounds = 1,
  previousBestScore = null,
  onPracticeAgain,
  onLeave,
}: InterviewRoomProps) {
  const [phase, setPhase] = useState<'live' | 'scorecard'>('live');

  const handleDisconnect = useCallback(() => {
    if (connection.runId) {
      setPhase('scorecard');
    } else {
      onLeave();
    }
  }, [connection.runId, onLeave]);

  if (phase === 'scorecard' && connection.runId) {
    return (
      <PostInterviewScorecard
        runId={connection.runId}
        targetRole={targetRole}
        company={company}
        difficulty={difficulty}
        totalRounds={totalRounds}
        previousBestScore={previousBestScore}
        onPracticeAgain={onPracticeAgain ?? onLeave}
        onLeave={onLeave}
      />
    );
  }

  return (
    <LiveKitRoom
      token={connection.participantToken || connection.token}
      serverUrl={connection.serverUrl}
      connect
      audio
      video={false}
      onDisconnected={handleDisconnect}
      data-lk-theme="default"
      className="livekit-shell"
    >
      <InterviewExperience
        admin={admin}
        targetRole={targetRole}
        company={company}
        difficulty={difficulty}
        experienceLevel={experienceLevel}
        totalRounds={totalRounds}
        onEndCall={handleDisconnect}
      />
      <RoomAudioRenderer />
    </LiveKitRoom>
  );
}

// ── Active Interview Stage ───────────────────────────────────────────────────

function InterviewExperience({
  admin,
  targetRole,
  company,
  difficulty,
  experienceLevel,
  totalRounds,
  onEndCall,
}: InterviewExperienceProps) {
  const { state, audioTrack } = useVoiceAssistant();
  const [elapsedSeconds, setElapsedSeconds] = useState(0);

  useEffect(() => {
    const timer = window.setInterval(() => setElapsedSeconds((seconds) => seconds + 1), 1000);
    return () => window.clearInterval(timer);
  }, []);

  const elapsed = formatElapsed(elapsedSeconds);
  const statusMessage = STATUS_COPY[state] ?? DEFAULT_STATUS_COPY;
  const difficultyMeta = DIFFICULTY_META[difficulty];

  return (
    <main className="interview-layout">
      <header className="interview-header">
        <div className="interview-header-identity">
          <div className="eyebrow">Live voice interview</div>
          <h1>{targetRole}</h1>
          <div className="badge-row room-badge-row">
            {company ? (
              <span className="meta-pill meta-pill-accent">
                <Building2 size={13} />
                {company}
              </span>
            ) : null}
            {experienceLevel ? (
              <span className="meta-pill">
                {EXPERIENCE_LEVEL_LABELS[experienceLevel] ?? experienceLevel}
              </span>
            ) : null}
            <span className={`difficulty-pill difficulty-${difficultyMeta.tone}`}>
              <Flame size={13} />
              {difficultyMeta.label}
            </span>
            <span className="meta-pill">
              <Layers size={13} />
              {totalRounds} {totalRounds === 1 ? 'round' : 'rounds'}
            </span>
          </div>
        </div>

        <div className="interview-header-actions">
          {admin ? <CreditsHealth /> : null}
          <div className="timer-pill">
            <TimerReset size={17} />
            {elapsed}
          </div>
        </div>
      </header>

      <section className="interviewer-card" aria-live="polite">
        <div className={`avatar-orbit avatar-${state}`}>
          <div className="avatar-core">
            <Sparkles size={36} />
          </div>
        </div>
        <div className="stage-label">AI Interviewer</div>
        <h2>{statusMessage}</h2>
        <p>Answer naturally. The interviewer will wait through short pauses before replying.</p>
        <div className="visualizer-frame">
          <BarVisualizer
            state={state}
            barCount={7}
            trackRef={audioTrack}
            options={{ minHeight: 8 }}
          />
        </div>
      </section>

      <aside className="session-note">
        <ShieldCheck size={19} />
        <div>
          <strong>Private practice room</strong>
          <span>
            When the interview wraps up (or when you end the call), your scorecard is saved
            automatically to your interview history.
          </span>
        </div>
      </aside>

      <footer className="control-dock">
        <ControlBar
          controls={{
            microphone: true,
            camera: false,
            screenShare: false,
            chat: false,
            leave: false,
          }}
          variation="minimal"
        />
        <button className="end-button" type="button" onClick={onEndCall}>
          End interview
        </button>
      </footer>
    </main>
  );
}

// ── Post-Interview Scorecard View ────────────────────────────────────────────

type PostInterviewScorecardProps = {
  runId: string;
  targetRole: string;
  company?: string | null;
  difficulty: Difficulty;
  totalRounds: number;
  previousBestScore: number | null;
  onPracticeAgain: () => void;
  onLeave: () => void;
};

function PostInterviewScorecard({
  runId,
  targetRole,
  company,
  difficulty,
  totalRounds,
  previousBestScore,
  onPracticeAgain,
  onLeave,
}: PostInterviewScorecardProps) {
  const [run, setRun] = useState<InterviewRunRecord | null>(null);
  const [polling, setPolling] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const attemptsRef = useRef(0);

  const fetchRunOnce = useCallback(async (): Promise<boolean> => {
    try {
      const response = await fetch(`/api/runs?runId=${encodeURIComponent(runId)}`, {
        cache: 'no-store',
      });
      const data = (await response.json()) as { run?: InterviewRunRecord | null; error?: string };
      if (!response.ok) {
        throw new Error(data.error || 'Could not retrieve your interview scorecard.');
      }
      const nextRun = data.run ?? null;
      setRun(nextRun);
      setError(null);
      return Boolean(nextRun && (nextRun.status === 'completed' || nextRun.scorecard));
    } catch (caughtError) {
      setError(
        caughtError instanceof Error
          ? caughtError.message
          : 'Could not retrieve your interview scorecard.',
      );
      return false;
    }
  }, [runId]);

  useEffect(() => {
    let cancelled = false;
    let timeoutId: number | null = null;
    attemptsRef.current = 0;

    async function poll() {
      if (cancelled) return;
      attemptsRef.current += 1;
      const done = await fetchRunOnce();
      if (cancelled) return;

      if (done || attemptsRef.current >= SCORECARD_MAX_POLLS) {
        setPolling(false);
        return;
      }

      timeoutId = window.setTimeout(() => void poll(), SCORECARD_POLL_INTERVAL_MS);
    }

    timeoutId = window.setTimeout(() => void poll(), 350);
    return () => {
      cancelled = true;
      if (timeoutId !== null) window.clearTimeout(timeoutId);
    };
  }, [fetchRunOnce]);

  async function handleManualRefresh() {
    setPolling(true);
    await fetchRunOnce();
    setPolling(false);
  }

  const scorecard = run?.scorecard ?? null;
  const difficultyMeta = DIFFICULTY_META[difficulty];

  const overallScore = scorecard ? clampScore(scorecard.overall_score) : null;
  const readinessScore = scorecard ? clampScore(scorecard.readiness_score) : null;
  const delta =
    overallScore !== null && previousBestScore !== null
      ? overallScore - previousBestScore
      : null;

  return (
    <main className="landing-shell scorecard-shell">
      <nav className="top-nav">
        <button type="button" className="ghost-button" onClick={onLeave}>
          <ArrowLeft size={16} />
          <span>Back to planner</span>
        </button>
        <div className="badge-row">
          <span className={`difficulty-pill difficulty-${difficultyMeta.tone}`}>
            {difficultyMeta.label}
          </span>
          <span className="meta-pill">
            {totalRounds} {totalRounds === 1 ? 'round' : 'rounds'}
          </span>
        </div>
      </nav>

      <section className="glass-card scorecard-hero">
        <div className="eyebrow">Post-Interview Evaluation</div>
        <h1>{targetRole}</h1>
        {company ? <p className="scorecard-company">{company}</p> : null}

        {error ? <p className="error-message">{error}</p> : null}

        {scorecard && overallScore !== null && readinessScore !== null ? (
          <>
            <div className="scorecard-scores-grid">
              <div className="score-stat-card">
                <div className="score-stat-header">
                  <span>Overall Score</span>
                  <Award size={18} />
                </div>
                <div className={`score-big-value score-text-${scoreTone(overallScore)}`}>
                  {overallScore}
                  <small>/100</small>
                </div>
                <div className="score-progress-track">
                  <span
                    className={`score-progress-fill fill-${scoreTone(overallScore)}`}
                    style={{ width: `${overallScore}%` }}
                  />
                </div>
              </div>

              <div className="score-stat-card">
                <div className="score-stat-header">
                  <span>Interview Readiness</span>
                  <Target size={18} />
                </div>
                <div className={`score-big-value score-text-${scoreTone(readinessScore)}`}>
                  {readinessScore}
                  <small>/100</small>
                </div>
                <div className="score-progress-track">
                  <span
                    className={`score-progress-fill fill-${scoreTone(readinessScore)}`}
                    style={{ width: `${readinessScore}%` }}
                  />
                </div>
              </div>
            </div>

            {delta !== null ? (
              <div
                className={`delta-banner ${
                  delta > 0 ? 'delta-up' : delta < 0 ? 'delta-down' : 'delta-flat'
                }`}
              >
                <TrendingUp size={16} />
                <span>
                  {delta > 0
                    ? `+${delta} points above your previous best (${previousBestScore}/100)!`
                    : delta < 0
                      ? `${delta} points vs. your previous best (${previousBestScore}/100) — keep sharpening!`
                      : `Matched your previous best score (${previousBestScore}/100).`}
                </span>
              </div>
            ) : null}

            <div className="scorecard-feedback-grid">
              <div className="feedback-panel feedback-strengths">
                <h3>
                  <CheckCircle2 size={17} />
                  <span>Strengths</span>
                </h3>
                <ul>
                  {scorecard.strengths.length > 0 ? (
                    scorecard.strengths.map((item, idx) => (
                      <li key={`${idx}-${item.slice(0, 20)}`}>{item}</li>
                    ))
                  ) : (
                    <li>Completed the practice session cleanly.</li>
                  )}
                </ul>
              </div>

              <div className="feedback-panel feedback-improve">
                <h3>
                  <Target size={17} />
                  <span>Areas to Improve</span>
                </h3>
                <ul>
                  {scorecard.areas_to_improve.length > 0 ? (
                    scorecard.areas_to_improve.map((item, idx) => (
                      <li key={`${idx}-${item.slice(0, 20)}`}>{item}</li>
                    ))
                  ) : (
                    <li>Keep drilling edge cases and quantifying impact.</li>
                  )}
                </ul>
              </div>

              <div className="feedback-panel feedback-next">
                <h3>
                  <ArrowRight size={17} />
                  <span>Next Steps</span>
                </h3>
                <ul>
                  {scorecard.next_steps.length > 0 ? (
                    scorecard.next_steps.map((item, idx) => (
                      <li key={`${idx}-${item.slice(0, 20)}`}>{item}</li>
                    ))
                  ) : (
                    <li>Re-run this plan on a higher difficulty to lock in gains.</li>
                  )}
                </ul>
              </div>
            </div>

            {run?.transcript_summary ? (
              <div className="transcript-summary-box">
                <strong>Session Summary</strong>
                <p>{run.transcript_summary}</p>
              </div>
            ) : null}
          </>
        ) : (
          <div className="scorecard-waiting">
            {polling ? (
              <>
                <Loader2 size={28} className="spin-icon" />
                <h3>Finalizing your interview scorecard…</h3>
                <p>
                  Waiting for the interviewer agent to grade your responses and write the scorecard
                  to your account.
                </p>
              </>
            ) : (
              <>
                <Sparkles size={26} />
                <h3>Session ended before grading finished</h3>
                <p>
                  If you left early before the final wrap-up stage, no completed scorecard was saved
                  for this attempt. You can check again or jump right back in.
                </p>
                <button
                  type="button"
                  className="secondary-button"
                  onClick={() => void handleManualRefresh()}
                >
                  <RefreshCw size={15} />
                  <span>Check Scorecard Again</span>
                </button>
              </>
            )}
          </div>
        )}

        <div className="scorecard-actions">
          <button type="button" className="primary-button" onClick={onPracticeAgain}>
            <RotateCcw size={17} />
            <span>Practice Again</span>
          </button>
          <button type="button" className="secondary-button" onClick={onLeave}>
            <ArrowLeft size={16} />
            <span>Back to Planner</span>
          </button>
        </div>
      </section>
    </main>
  );
}
