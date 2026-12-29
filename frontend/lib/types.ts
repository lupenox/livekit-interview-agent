/**
 * Shared TypeScript Types for MockMate Frontend & API Routes
 *
 * Mirrors the Pydantic v2 models in `models.py` and SQLite tables in
 * `migrations/001_initial_schema.sql` verbatim so Python and Next.js
 * interoperate cleanly over SQLite and JSON.
 */

// ── API Credits Health Types ─────────────────────────────────────────────────

export type CreditStatus = 'ok' | 'low' | 'critical' | 'unavailable';

export type ProviderCredit = {
  provider: 'ElevenLabs' | 'Deepgram' | 'Groq';
  label: string;
  status: CreditStatus;
  remaining: number | null;
  limit: number | null;
  unit: string;
  percentRemaining: number | null;
  detail?: string;
};

export type CreditsResponse = {
  providers: ProviderCredit[];
  checkedAt: string;
};

// ── LiveKit Session & Token Types ────────────────────────────────────────────

export type ConnectionDetails = {
  serverUrl: string;
  participantToken: string;
  token: string;
  roomName: string;
  participantName: string;
  runId: string | null;
};

// ── Core Interview Enums (Exact Match with `models.py`) ──────────────────────

export type InterviewRound =
  | 'round_1_intro'
  | 'round_2_technical'
  | 'round_3_system_design'
  | 'round_4_behavioral';

export type InterviewStage =
  | 'self_introduction'
  | 'past_experience'
  | 'ml_fundamentals'
  | 'ai_system_design'
  | 'behavioral_deep_dive'
  | 'scoring_feedback'
  | 'completed';

export type Difficulty = 'easy' | 'medium' | 'hard' | 'grill_me';

export type ExperienceLevel =
  | 'intern'
  | 'new_grad'
  | 'entry_level'
  | 'junior'
  | 'mid_level'
  | 'senior';

export type RunStatus = 'in_progress' | 'completed' | 'abandoned';

export type LLMProviderId = 'groq' | 'grok' | 'gemini';

export type LLMModelOption = {
  id: string;
  label: string;
  note?: string;
};

export type LLMProviderCatalogItem = {
  id: LLMProviderId;
  label: string;
  configured: boolean;
  missingEnvHint: string | null;
  defaultModel: string;
  models: LLMModelOption[];
};

export type ProvidersCatalogResponse = {
  defaultProvider: LLMProviderId;
  defaultModel: string;
  providers: LLMProviderCatalogItem[];
};

export type StageProgressEvent = {
  type: 'stage_update';
  event: 'enter' | 'advance' | 'timeout' | 'scoring' | 'complete';
  current_round: number;
  total_rounds: number;
  round_title?: string;
  current_stage: InterviewStage | string;
  stage_title: string;
  stage_index?: number;
  total_stages_in_round?: number;
  status?: 'active' | 'scoring' | 'completed';
};

// ── Interview Plan & Blueprint Models (Exact Match with `models.py`) ─────────

export type StageBlueprint = {
  stage: InterviewStage;
  title: string;
  duration_seconds: number;
  focus_topics: string[];
  sample_questions: string[];
  evaluation_criteria: string[];
};

export type RoundBlueprint = {
  round_type: InterviewRound;
  title: string;
  rationale: string;
  stages: StageBlueprint[];
};

export type InterviewPlan = {
  id: string;
  cache_key: string;
  role: string;
  experience_level: ExperienceLevel;
  experience_summary: string;
  company: string | null;
  difficulty: Difficulty;
  recommended_rounds: number;
  market_requirements: string[];
  rounds: RoundBlueprint[];
  resume_highlights: string[];
  resume_questions: string[];
  sources: string[];
  created_at: string;
  expires_at: string;
};

export type CategoryScoreKey =
  | 'technical_depth'
  | 'ai_system_design'
  | 'communication_structure'
  | 'debugging_problem_solving'
  | 'ownership_impact';

export type CategoryScores = Record<CategoryScoreKey, number>;

export type InterviewScorecard = {
  overall_score: number;
  readiness_score: number;
  category_scores?: CategoryScores | null;
  strengths: string[];
  areas_to_improve: string[];
  next_steps: string[];
};

export type WeakestDrillTarget = {
  label: string;
  focusArea: string;
  categoryKey: CategoryScoreKey | null;
  score: number | null;
  preferredRoundType: InterviewRound | null;
};

export type TranscriptTurn = {
  role: 'user' | 'assistant';
  text: string;
  timestamp: string;
  round_index: number;
  stage: string;
  stage_title: string;
};

export type StageSummaryNote = {
  round_index: number;
  round_title: string;
  round_type: string;
  stage_index: number;
  stage: string;
  stage_title: string;
  ended_by: string;
  summary: string;
};

export type InterviewRunRecord = {
  id: string;
  plan_id: string;
  difficulty: Difficulty;
  status: RunStatus;
  overall_score: number | null;
  readiness_score: number | null;
  scorecard: InterviewScorecard | null;
  transcript_summary: string;
  transcript?: TranscriptTurn[];
  stage_summaries?: StageSummaryNote[];
  started_at: string;
  completed_at: string | null;
  llm_provider?: string | null;
  llm_model?: string | null;
  total_rounds?: number;
  rounds_completed?: number;
  focus_area?: string | null;
  rubric_version?: string;
};

export type InterviewPlanSummary = {
  id: string;
  cacheKey: string;
  role: string;
  experienceLevel: ExperienceLevel;
  experienceSummary: string;
  company: string | null;
  difficulty: Difficulty;
  recommendedRounds: number;
  sources: string[];
  createdAt: string;
  expiresAt: string;
  hasResume: boolean;
  runCount: number;
  completedCount: number;
  bestOverallScore: number | null;
  bestReadinessScore: number | null;
  latestScore: number | null;
  plan: InterviewPlan;
};

export type ResearchPlanResponse = {
  plan: InterviewPlan;
  cached: boolean;
};

// ── Phase 4 Stats Dashboard & History Export/Import Types ────────────────────

export type StatsTrendPoint = {
  runId: string;
  planId: string;
  date: string;
  role: string;
  company: string | null;
  difficulty: Difficulty;
  experienceLevel: ExperienceLevel;
  overallScore: number;
  readinessScore: number;
};

export type CategoryAggregate = {
  key: CategoryScoreKey;
  label: string;
  averageScore: number;
  sampleCount: number;
};

export type RecurringAreaItem = {
  area: string;
  count: number;
};

export type ScoreSliceBreakdown<TKey extends string> = {
  key: TKey;
  label: string;
  count: number;
  avgOverall: number | null;
  avgReadiness: number | null;
  bestOverall: number | null;
};

export type StatsDashboardData = {
  totalSessions: number;
  completedSessions: number;
  sessionsThisWeek: number;
  roundsCompleted: number;
  currentStreakDays: number;
  longestStreakDays: number;
  averageOverallScore: number | null;
  averageReadinessScore: number | null;
  trend: StatsTrendPoint[];
  categoryAverages: CategoryAggregate[];
  recurringAreas: RecurringAreaItem[];
  byDifficulty: ScoreSliceBreakdown<Difficulty>[];
  byExperienceLevel: ScoreSliceBreakdown<ExperienceLevel>[];
};

export type HistoryExportBundle = {
  schemaVersion: 1;
  exportedAt: string;
  settings: {
    displayAlias: string | null;
  };
  plans: InterviewPlan[];
  runs: InterviewRunRecord[];
};

export type HistoryImportResult = {
  importedPlans: number;
  importedRuns: number;
  updatedSettings: boolean;
};

// ── Phase 5 Personal Bests & Private Leaderboard Types ───────────────────────

export type LeaderboardPeriod = 'weekly' | 'all_time';

export type RoundBucket = 'all' | 'sprint_1' | 'loop_2_3' | 'gauntlet_4';

export type ConcreteRoundBucket = Exclude<RoundBucket, 'all'>;

export type LeaderboardEntry = {
  rank: number;
  runId: string;
  alias: string;
  role: string;
  company: string | null;
  difficulty: Difficulty;
  experienceLevel: ExperienceLevel;
  roundCount: number;
  roundBucket: ConcreteRoundBucket;
  overallScore: number;
  readinessScore: number;
  rubricVersion: string;
  completedAt: string;
  badges: string[];
};

export type PersonalBestBucketRecord = {
  difficulty: Difficulty;
  experienceLevel: ExperienceLevel;
  roundBucket: ConcreteRoundBucket;
  bestOverall: number;
  bestReadiness: number;
  attempts: number;
};

export type PersonalBestsSummary = {
  highestOverall: LeaderboardEntry | null;
  bestGrillMe: LeaderboardEntry | null;
  bestFourRoundGauntlet: LeaderboardEntry | null;
  bestOneRoundSprint: LeaderboardEntry | null;
  longestStreakDays: number;
  byBucket: PersonalBestBucketRecord[];
};

export type LeaderboardResponse = {
  scope: 'private_local';
  period: LeaderboardPeriod;
  roundBucket: RoundBucket;
  displayAlias: string;
  personalBests: PersonalBestsSummary;
  entries: LeaderboardEntry[];
  communitySyncAvailable: false;
};

// ── UI Display Metadata Helpers ──────────────────────────────────────────────

export const DIFFICULTY_LEVELS: readonly Difficulty[] = [
  'easy',
  'medium',
  'hard',
  'grill_me',
] as const;

export const DIFFICULTY_META: Record<
  Difficulty,
  { label: string; shortLabel: string; description: string; tone: 'easy' | 'medium' | 'hard' | 'grill' }
> = {
  easy: {
    label: 'Easy',
    shortLabel: 'Warm-up',
    description:
      'Supportive, encouraging pacing with core fundamentals and gentle hints if you get stuck.',
    tone: 'easy',
  },
  medium: {
    label: 'Medium',
    shortLabel: 'Industry Bar',
    description:
      'Realistic industry interview standard with constructive follow-ups on trade-offs and examples.',
    tone: 'medium',
  },
  hard: {
    label: 'Hard',
    shortLabel: 'High Bar',
    description:
      'Minimal hand-holding — probes edge cases, failure modes, scalability, and unstated assumptions.',
    tone: 'hard',
  },
  grill_me: {
    label: 'Grill Me',
    shortLabel: 'Stress Test',
    description:
      'Intense bar-raiser drill that pushes back on hand-waving and demands concrete numbers and depth.',
    tone: 'grill',
  },
};

export const EXPERIENCE_LEVELS: ReadonlyArray<{
  value: ExperienceLevel;
  label: string;
  hint: string;
}> = [
  { value: 'intern', label: 'Intern', hint: '0 yrs / Student' },
  { value: 'new_grad', label: 'New Grad', hint: 'Recent graduate' },
  { value: 'entry_level', label: 'Entry Level', hint: '0–1 yrs' },
  { value: 'junior', label: 'Junior', hint: '1–2 yrs' },
  { value: 'mid_level', label: 'Mid Level', hint: '3–5 yrs' },
  { value: 'senior', label: 'Senior', hint: '5+ yrs' },
];

export const EXPERIENCE_LEVEL_LABELS: Record<ExperienceLevel, string> = {
  intern: 'Intern',
  new_grad: 'New Grad',
  entry_level: 'Entry Level',
  junior: 'Junior',
  mid_level: 'Mid Level',
  senior: 'Senior',
};

export const ROUND_TYPE_LABELS: Record<InterviewRound, string> = {
  round_1_intro: 'Intro & Background',
  round_2_technical: 'Technical Deep Dive',
  round_3_system_design: 'System Design',
  round_4_behavioral: 'Behavioral',
};

export const CATEGORY_SCORE_META: ReadonlyArray<{
  key: CategoryScoreKey;
  label: string;
  shortLabel: string;
  preferredRoundType: InterviewRound;
}> = [
  {
    key: 'technical_depth',
    label: 'Technical Depth',
    shortLabel: 'Technical',
    preferredRoundType: 'round_2_technical',
  },
  {
    key: 'ai_system_design',
    label: 'AI System Design & Trade-offs',
    shortLabel: 'System Design',
    preferredRoundType: 'round_3_system_design',
  },
  {
    key: 'communication_structure',
    label: 'Communication & Structure',
    shortLabel: 'Communication',
    preferredRoundType: 'round_1_intro',
  },
  {
    key: 'debugging_problem_solving',
    label: 'Debugging & Problem Solving',
    shortLabel: 'Debugging',
    preferredRoundType: 'round_2_technical',
  },
  {
    key: 'ownership_impact',
    label: 'Ownership & Impact',
    shortLabel: 'Ownership',
    preferredRoundType: 'round_4_behavioral',
  },
];

export function getWeakestDrillTarget(
  scorecard: InterviewScorecard | null | undefined,
): WeakestDrillTarget | null {
  if (!scorecard) return null;

  const topArea = scorecard.areas_to_improve.find((item) => item.trim().length > 0)?.trim() ?? null;
  const categories = scorecard.category_scores;

  if (categories) {
    let lowestMeta = CATEGORY_SCORE_META[0];
    let lowestScore = Number.POSITIVE_INFINITY;
    for (const meta of CATEGORY_SCORE_META) {
      const value = categories[meta.key];
      if (typeof value === 'number' && Number.isFinite(value) && value < lowestScore) {
        lowestScore = value;
        lowestMeta = meta;
      }
    }
    if (Number.isFinite(lowestScore)) {
      const focusArea = topArea
        ? `${lowestMeta.label} — ${topArea}`.slice(0, 180)
        : lowestMeta.label;
      return {
        label: lowestMeta.label,
        focusArea,
        categoryKey: lowestMeta.key,
        score: Math.round(lowestScore),
        preferredRoundType: lowestMeta.preferredRoundType,
      };
    }
  }

  if (topArea) {
    return {
      label: topArea.length > 44 ? `${topArea.slice(0, 41)}…` : topArea,
      focusArea: topArea.slice(0, 180),
      categoryKey: null,
      score: null,
      preferredRoundType: null,
    };
  }

  return null;
}
