'use client';

/**
 * MockMate Interview Planner & Voice Session Entry Page
 *
 * Control Flow Map
 * ----------------
 * 1. Landing / Research Mode:
 *    - Structured Research Form (Name, Role, Experience Level, Experience Summary,
 *      optional Company, collapsible optional Resume upload/paste)
 *    - Submit -> `POST /api/plans` (multipart when file attached, JSON otherwise)
 *      -> Grok 4.7 web-search plan cached in SQLite -> transitions to Plan Preview
 *    - `<SavedInterviews />` lists cached SQLite plans -> 1-click "Practice Again"
 *      loads cached plan instantly into Plan Preview (0 web search cost)
 *
 * 2. Plan Preview Mode (`<PlanPreview />`):
 *    - Inspect market requirements, cited sources, resume highlights, rounds & stages
 *    - Tune Difficulty slider (`easy`..`grill_me`) & Rounds selector (`1..N`)
 *    - Optional "Refresh Web Research" (`forceRefresh: true`)
 *    - Click "Start Voice Interview" -> `POST /api/token` (compact metadata + SQLite run row)
 *      -> enters `<InterviewRoom />`
 *
 * 3. Live Interview & Post-Interview Scorecard (`<InterviewRoom />`):
 *    - Voice interview via LiveKit -> on disconnect polls `GET /api/runs?runId=...`
 *      -> displays Scorecard + improvement delta -> "Practice Again" returns to Plan Preview
 */

import { ChangeEvent, FormEvent, useEffect, useRef, useState } from 'react';
import {
  AudioLines,
  BarChart3,
  BrainCircuit,
  ChevronDown,
  ChevronUp,
  FileText,
  Globe,
  Loader2,
  Mic2,
  Search,
  Sparkles,
  Trophy,
  Upload,
  X,
} from 'lucide-react';

import { InterviewRoom } from '@/components/interview-room';
import { Leaderboard } from '@/components/leaderboard';
import { PlanPreview } from '@/components/plan-preview';
import { SavedInterviews } from '@/components/saved-interviews';
import { StatsDashboard } from '@/components/stats-dashboard';
import {
  EXPERIENCE_LEVELS,
  type ConnectionDetails,
  type Difficulty,
  type ExperienceLevel,
  type InterviewPlan,
  type InterviewPlanSummary,
  type LLMProviderCatalogItem,
  type LLMProviderId,
  type ProvidersCatalogResponse,
  type ResearchPlanResponse,
  type WeakestDrillTarget,
} from '@/lib/types';

type ActiveSession = {
  connection: ConnectionDetails;
  targetRole: string;
  company: string | null;
  difficulty: Difficulty;
  experienceLevel: ExperienceLevel;
  totalRounds: number;
  llmModel: string | null;
  focusArea: string | null;
  previousBestScore: number | null;
};

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function InterviewApp({ admin }: { admin: boolean }) {
  // ── Research Form State ──
  const [participantName, setParticipantName] = useState('');
  const [targetRole, setTargetRole] = useState('AI Engineer');
  const [experienceLevel, setExperienceLevel] = useState<ExperienceLevel>('entry_level');
  const [experienceSummary, setExperienceSummary] = useState('');
  const [company, setCompany] = useState('');
  const [resumeExpanded, setResumeExpanded] = useState(false);
  const [resumeText, setResumeText] = useState('');
  const [resumeFile, setResumeFile] = useState<File | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  // ── Active Plan & Configuration State ──
  const [activePlan, setActivePlan] = useState<InterviewPlan | null>(null);
  const [activePlanCached, setActivePlanCached] = useState(false);
  const [activePlanBestScore, setActivePlanBestScore] = useState<number | null>(null);
  const [selectedDifficulty, setSelectedDifficulty] = useState<Difficulty>('medium');
  const [selectedRounds, setSelectedRounds] = useState<number>(2);
  const [startRoundIndex, setStartRoundIndex] = useState<number>(0);
  const [focusArea, setFocusArea] = useState<string>('');
  const [providersCatalog, setProvidersCatalog] = useState<LLMProviderCatalogItem[]>([]);
  const [selectedProvider, setSelectedProvider] = useState<LLMProviderId>('groq');
  const [selectedModel, setSelectedModel] = useState<string>('llama-3.3-70b-versatile');

  useEffect(() => {
    let active = true;
    async function loadProviders() {
      try {
        const response = await fetch('/api/providers', { cache: 'no-store' });
        if (!response.ok) return;
        const data = (await response.json()) as ProvidersCatalogResponse;
        if (!active || !Array.isArray(data.providers) || data.providers.length === 0) return;
        setProvidersCatalog(data.providers);
        setSelectedProvider(data.defaultProvider);
        setSelectedModel(data.defaultModel);
      } catch {
        // Leave fallback defaults if catalog fetch fails transiently
      }
    }
    void loadProviders();
    return () => {
      active = false;
    };
  }, []);

  function handleProviderChange(providerId: LLMProviderId) {
    setSelectedProvider(providerId);
    setLaunchError('');
    const entry = providersCatalog.find((item) => item.id === providerId);
    if (entry) {
      setSelectedModel(entry.defaultModel);
    }
  }

  // ── Async Status & Session State ──
  const [isResearching, setIsResearching] = useState(false);
  const [isRefreshingPlan, setIsRefreshingPlan] = useState(false);
  const [isStartingRoom, setIsStartingRoom] = useState(false);
  const [researchError, setResearchError] = useState('');
  const [launchError, setLaunchError] = useState('');
  const [savedRefreshKey, setSavedRefreshKey] = useState(0);
  const [activeTab, setActiveTab] = useState<'planner' | 'stats' | 'leaderboard'>('planner');
  const [activeSession, setActiveSession] = useState<ActiveSession | null>(null);

  // ── Research API Call (Fresh or Force-Refreshed) ──

  async function requestInterviewPlan(options: {
    role: string;
    level: ExperienceLevel;
    summary: string;
    targetCompany: string;
    difficulty: Difficulty;
    includeFormResume: boolean;
    forceRefresh: boolean;
  }) {
    const cleanRole = options.role.trim();
    if (!cleanRole) {
      throw new Error('Please enter a target role.');
    }

    let response: Response;
    if (options.includeFormResume && resumeFile) {
      const formData = new FormData();
      formData.set('role', cleanRole);
      formData.set('experienceLevel', options.level);
      formData.set('experienceSummary', options.summary.trim());
      if (options.targetCompany.trim()) {
        formData.set('company', options.targetCompany.trim());
      }
      formData.set('difficulty', options.difficulty);
      if (resumeText.trim()) {
        formData.set('resumeText', resumeText.trim());
      }
      formData.set('resumeFile', resumeFile);
      formData.set('forceRefresh', String(options.forceRefresh));

      response = await fetch('/api/plans', {
        method: 'POST',
        body: formData,
      });
    } else {
      response = await fetch('/api/plans', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          role: cleanRole,
          experienceLevel: options.level,
          experienceSummary: options.summary.trim(),
          company: options.targetCompany.trim() || null,
          difficulty: options.difficulty,
          resumeText: options.includeFormResume ? resumeText.trim() || null : null,
          forceRefresh: options.forceRefresh,
        }),
      });
    }

    const body = (await response.json()) as Partial<ResearchPlanResponse> & { error?: string };
    if (!response.ok || !body.plan) {
      throw new Error(body.error || 'Unable to research an interview plan right now.');
    }

    return body as ResearchPlanResponse;
  }

  async function handleResearchSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setResearchError('');
    setLaunchError('');
    setIsResearching(true);

    try {
      const result = await requestInterviewPlan({
        role: targetRole,
        level: experienceLevel,
        summary: experienceSummary,
        targetCompany: company,
        difficulty: selectedDifficulty,
        includeFormResume: true,
        forceRefresh: false,
      });

      setActivePlan(result.plan);
      setActivePlanCached(Boolean(result.cached));
      setActivePlanBestScore(null);
      setSelectedDifficulty(result.plan.difficulty);
      setSelectedRounds(
        Math.max(1, Math.min(result.plan.rounds.length, result.plan.recommended_rounds)),
      );
      setStartRoundIndex(0);
      setFocusArea('');
      setSavedRefreshKey((prev) => prev + 1);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } catch (caughtError) {
      setResearchError(
        caughtError instanceof Error
          ? caughtError.message
          : 'Unable to research an interview plan.',
      );
    } finally {
      setIsResearching(false);
    }
  }

  async function handleRefreshActivePlan() {
    if (!activePlan) return;
    setLaunchError('');
    setIsRefreshingPlan(true);

    try {
      const result = await requestInterviewPlan({
        role: activePlan.role,
        level: activePlan.experience_level,
        summary: activePlan.experience_summary,
        targetCompany: activePlan.company ?? '',
        difficulty: selectedDifficulty,
        includeFormResume: false,
        forceRefresh: true,
      });

      setActivePlan(result.plan);
      setActivePlanCached(false);
      setSelectedRounds(
        Math.max(1, Math.min(result.plan.rounds.length, result.plan.recommended_rounds)),
      );
      setSavedRefreshKey((prev) => prev + 1);
    } catch (caughtError) {
      setLaunchError(
        caughtError instanceof Error
          ? caughtError.message
          : 'Unable to refresh web research right now.',
      );
    } finally {
      setIsRefreshingPlan(false);
    }
  }

  function handleSelectSavedPlan(summary: InterviewPlanSummary) {
    setResearchError('');
    setLaunchError('');
    setActivePlan(summary.plan);
    setActivePlanCached(true);
    setActivePlanBestScore(summary.bestOverallScore);
    setSelectedDifficulty(summary.plan.difficulty);
    setSelectedRounds(
      Math.max(1, Math.min(summary.plan.rounds.length, summary.plan.recommended_rounds)),
    );
    setStartRoundIndex(0);
    setFocusArea('');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function openPrefilledDrillPreview(
    plan: InterviewPlan,
    target: WeakestDrillTarget,
    bestScore: number | null,
  ) {
    const matchedRoundIndex = target.preferredRoundType
      ? plan.rounds.findIndex((round) => round.round_type === target.preferredRoundType)
      : -1;
    setActiveSession(null);
    setResearchError('');
    setLaunchError('');
    setActivePlan(plan);
    setActivePlanCached(true);
    setActivePlanBestScore(bestScore);
    setSelectedRounds(1);
    setStartRoundIndex(matchedRoundIndex >= 0 ? matchedRoundIndex : 0);
    setFocusArea(target.focusArea);
    setActiveTab('planner');
    setSavedRefreshKey((prev) => prev + 1);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  async function handleStartVoiceInterview() {
    if (!activePlan) return;
    setLaunchError('');
    setIsStartingRoom(true);

    try {
      const clampedStart = Math.max(0, Math.min(activePlan.rounds.length - 1, startRoundIndex));
      const remainingRounds = Math.max(1, activePlan.rounds.length - clampedStart);
      const roundsToRun = Math.max(1, Math.min(remainingRounds, selectedRounds));
      const cleanFocus = focusArea.trim() || undefined;
      const response = await fetch('/api/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          participantName: participantName.trim() || 'Candidate',
          targetRole: activePlan.role,
          planId: activePlan.id,
          difficulty: selectedDifficulty,
          experienceLevel: activePlan.experience_level,
          totalRounds: roundsToRun,
          startRoundIndex: clampedStart > 0 ? clampedStart : undefined,
          focusArea: cleanFocus,
          company: activePlan.company ?? undefined,
          llmProvider: providersCatalog.length > 0 ? selectedProvider : undefined,
          llmModel: providersCatalog.length > 0 ? selectedModel : undefined,
        }),
      });

      const body = (await response.json()) as Partial<ConnectionDetails> & { error?: string };
      if (!response.ok || !(body.participantToken || body.token) || !body.serverUrl) {
        throw new Error(body.error || 'Unable to start the voice interview.');
      }

      const tokenValue = body.participantToken ?? body.token ?? '';
      setActiveSession({
        connection: {
          serverUrl: body.serverUrl,
          participantToken: tokenValue,
          token: tokenValue,
          roomName: body.roomName ?? '',
          participantName: body.participantName ?? participantName.trim(),
          runId: body.runId ?? null,
        },
        targetRole: activePlan.role,
        company: activePlan.company,
        difficulty: selectedDifficulty,
        experienceLevel: activePlan.experience_level,
        totalRounds: roundsToRun,
        llmModel: providersCatalog.length > 0 ? selectedModel : null,
        focusArea: cleanFocus ?? null,
        previousBestScore: activePlanBestScore,
      });
    } catch (caughtError) {
      setLaunchError(
        caughtError instanceof Error
          ? caughtError.message
          : 'Unable to start the voice interview.',
      );
    } finally {
      setIsStartingRoom(false);
    }
  }

  function handleResumeFileChange(event: ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0] ?? null;
    setResumeFile(file);
  }

  function clearResumeFile() {
    setResumeFile(null);
    if (fileInputRef.current) {
      fileInputRef.current.value = '';
    }
  }

  // ── Active Voice Room / Post-Interview Scorecard ──

  if (activeSession) {
    return (
      <InterviewRoom
        admin={admin}
        connection={activeSession.connection}
        targetRole={activeSession.targetRole}
        company={activeSession.company}
        difficulty={activeSession.difficulty}
        experienceLevel={activeSession.experienceLevel}
        totalRounds={activeSession.totalRounds}
        llmModel={activeSession.llmModel}
        focusArea={activeSession.focusArea}
        previousBestScore={activeSession.previousBestScore}
        onPracticeAgain={() => {
          setActiveSession(null);
          setLaunchError('');
          setSavedRefreshKey((prev) => prev + 1);
        }}
        onDrillWeakestArea={
          activePlan
            ? (target) => openPrefilledDrillPreview(activePlan, target, activePlanBestScore)
            : undefined
        }
        onLeave={() => {
          setActiveSession(null);
          setActivePlan(null);
          setFocusArea('');
          setStartRoundIndex(0);
          setLaunchError('');
          setSavedRefreshKey((prev) => prev + 1);
        }}
      />
    );
  }

  const hasResumeAttached = Boolean(resumeFile || resumeText.trim());

  return (
    <main className="landing-shell">
      <nav className="top-nav">
        <div className="brand-mark">
          <Mic2 size={20} />
          <span>MockMate</span>
        </div>

        <div className="nav-view-tabs" role="tablist" aria-label="MockMate sections">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'planner'}
            className={`nav-tab-button ${activeTab === 'planner' ? 'nav-tab-active' : ''}`}
            onClick={() => setActiveTab('planner')}
          >
            <Mic2 size={15} />
            <span>Planner</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'stats'}
            className={`nav-tab-button ${activeTab === 'stats' ? 'nav-tab-active' : ''}`}
            onClick={() => setActiveTab('stats')}
          >
            <BarChart3 size={15} />
            <span>Stats</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === 'leaderboard'}
            className={`nav-tab-button ${activeTab === 'leaderboard' ? 'nav-tab-active' : ''}`}
            onClick={() => setActiveTab('leaderboard')}
          >
            <Trophy size={15} />
            <span>Leaderboard</span>
          </button>
        </div>

        <a href="/auth/logout" className="prototype-pill">Sign out</a>
      </nav>

      {activeTab === 'stats' ? (
        <StatsDashboard
          refreshKey={savedRefreshKey}
          onHistoryImported={() => setSavedRefreshKey((prev) => prev + 1)}
        />
      ) : activeTab === 'leaderboard' ? (
        <Leaderboard refreshKey={savedRefreshKey} />
      ) : activePlan ? (
        <PlanPreview
          plan={activePlan}
          cached={activePlanCached}
          participantName={participantName}
          onParticipantNameChange={setParticipantName}
          difficulty={selectedDifficulty}
          onDifficultyChange={setSelectedDifficulty}
          totalRounds={selectedRounds}
          onTotalRoundsChange={setSelectedRounds}
          startRoundIndex={startRoundIndex}
          onStartRoundIndexChange={setStartRoundIndex}
          focusArea={focusArea}
          onFocusAreaChange={setFocusArea}
          onClearDrillFocus={() => {
            setFocusArea('');
            setStartRoundIndex(0);
          }}
          providers={providersCatalog}
          selectedProvider={selectedProvider}
          selectedModel={selectedModel}
          onProviderChange={handleProviderChange}
          onModelChange={setSelectedModel}
          isRefreshing={isRefreshingPlan}
          isStarting={isStartingRoom}
          error={launchError}
          onRefreshResearch={() => void handleRefreshActivePlan()}
          onStartInterview={() => void handleStartVoiceInterview()}
          onBackToForm={() => {
            setActivePlan(null);
            setLaunchError('');
          }}
        />
      ) : (
        <section className="hero-grid planner-hero-grid">
          <div className="hero-copy">
            <div className="eyebrow">Real-time researched interview prep</div>
            <h1>
              Practice out loud.
              <br />
              <span>Match the real bar.</span>
            </h1>
            <p className="hero-description">
              Grok 4.7 researches current hiring loops and role requirements live on the web,
              builds a tailored multi-round voice interview blueprint, and tracks your score
              progression across practice runs in your account.
            </p>

            <div className="feature-row">
              <div>
                <Globe size={17} />
                <span>Live web-researched rubrics</span>
              </div>
              <div>
                <AudioLines size={17} />
                <span>Natural multi-round voice call</span>
              </div>
              <div>
                <BrainCircuit size={17} />
                <span>Easy → Grill Me difficulty</span>
              </div>
            </div>
          </div>

          <form className="setup-card research-form" onSubmit={handleResearchSubmit}>
            <div className="setup-heading">
              <span>Build your interview plan</span>
              <small>Private history</small>
            </div>

            <div className="form-row-two">
              <label>
                Candidate name
                <input
                  value={participantName}
                  onChange={(event) => setParticipantName(event.target.value)}
                  required
                  maxLength={60}
                  placeholder="Your first name"
                />
              </label>

              <label>
                Target role
                <input
                  value={targetRole}
                  onChange={(event) => setTargetRole(event.target.value)}
                  required
                  maxLength={120}
                  placeholder="AI Engineer"
                />
              </label>
            </div>

            <div className="field-group">
              <span className="field-label">Experience level</span>
              <div className="level-selector-grid" role="radiogroup" aria-label="Experience level">
                {EXPERIENCE_LEVELS.map((level) => {
                  const selected = experienceLevel === level.value;
                  return (
                    <button
                      key={level.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={`level-option ${selected ? 'level-option-active' : ''}`}
                      onClick={() => setExperienceLevel(level.value)}
                    >
                      <strong>{level.label}</strong>
                      <span>{level.hint}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            <div className="form-row-two">
              <label>
                Experience summary
                <input
                  value={experienceSummary}
                  onChange={(event) => setExperienceSummary(event.target.value)}
                  maxLength={300}
                  placeholder="e.g. No experience, 1–2 years, CS senior"
                />
              </label>

              <label>
                <span>
                  Target company <span className="optional-tag">(optional)</span>
                </span>
                <input
                  value={company}
                  onChange={(event) => setCompany(event.target.value)}
                  maxLength={100}
                  placeholder="e.g. Anthropic, Stripe, OpenAI"
                />
              </label>
            </div>

            {/* ── Collapsible Optional Resume Section ── */}
            <div className="resume-drawer">
              <button
                type="button"
                className="resume-drawer-toggle"
                onClick={() => setResumeExpanded((open) => !open)}
                aria-expanded={resumeExpanded}
              >
                <span className="resume-toggle-left">
                  <FileText size={16} />
                  <span>Personalize with Resume</span>
                  <span className="optional-tag">(optional)</span>
                </span>

                <span className="resume-toggle-right">
                  {hasResumeAttached ? (
                    <span className="attached-pill">
                      {resumeFile ? resumeFile.name : `${resumeText.trim().length} chars`}
                    </span>
                  ) : null}
                  {resumeExpanded ? <ChevronUp size={16} /> : <ChevronDown size={16} />}
                </span>
              </button>

              {resumeExpanded ? (
                <div className="resume-drawer-body">
                  <div className="resume-upload-row">
                    <input
                      ref={fileInputRef}
                      id="resume-file-input"
                      type="file"
                      accept=".pdf,.txt,.md"
                      className="sr-only-input"
                      onChange={handleResumeFileChange}
                    />
                    <label htmlFor="resume-file-input" className="upload-drop-label">
                      <Upload size={16} />
                      <span>
                        {resumeFile
                          ? `${resumeFile.name} (${formatFileSize(resumeFile.size)})`
                          : 'Upload .pdf, .txt, or .md resume'}
                      </span>
                    </label>
                    {resumeFile ? (
                      <button
                        type="button"
                        className="icon-clear-button"
                        onClick={clearResumeFile}
                        aria-label="Remove uploaded resume"
                      >
                        <X size={15} />
                      </button>
                    ) : null}
                  </div>

                  <label className="resume-textarea-label">
                    Or paste resume text / project highlights
                    <textarea
                      rows={4}
                      value={resumeText}
                      onChange={(event) => setResumeText(event.target.value)}
                      placeholder="Paste your projects, coursework, internships, or skills so the interviewer asks grounded follow-up questions…"
                    />
                  </label>
                </div>
              ) : null}
            </div>

            {isResearching ? (
              <div className="research-loading-banner" role="status" aria-live="polite">
                <Loader2 size={18} className="spin-icon" />
                <div>
                  <strong>Grok 4.7 is researching live hiring standards…</strong>
                  <span>
                    Searching 2025–2026 interview loops, role expectations, and structuring rounds.
                    This typically takes 10–30 seconds on a first search.
                  </span>
                </div>
              </div>
            ) : null}

            <small style={{ color: 'var(--muted)', lineHeight: 1.5 }}>
              Your plan and results are saved to your account. Résumé text goes to xAI for
              research. Voice and AI providers process your interview. Leave out sensitive details.
            </small>

            {researchError ? <p className="error-message">{researchError}</p> : null}

            <button className="primary-button" type="submit" disabled={isResearching}>
              {isResearching ? (
                <>
                  <Sparkles size={18} />
                  <span>Researching with Grok 4.7…</span>
                </>
              ) : (
                <>
                  <Search size={18} />
                  <span>Research &amp; Build Interview Plan</span>
                </>
              )}
            </button>
          </form>
        </section>
      )}

      {activeTab === 'planner' ? (
        <SavedInterviews
          refreshKey={savedRefreshKey}
          activePlanId={activePlan?.id ?? null}
          onSelectPlan={handleSelectSavedPlan}
          onDrillWeakestArea={(summary, target) =>
            openPrefilledDrillPreview(summary.plan, target, summary.bestOverallScore)
          }
        />
      ) : null}

      <section className="proof-strip">
        <span>Grok 4.7 Web Search</span>
        <span>LiveKit WebRTC</span>
        <span>Deepgram STT</span>
        <span>ElevenLabs TTS</span>
        <span>Personal history</span>
      </section>
    </main>
  );
}
