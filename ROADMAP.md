# MockMate — AI Engineering Mock Interview Roadmap

> Turning a focused two-stage voice practice room into a full multi-round **AI Engineering interview simulator** with calibrated difficulty, structured scorecards, readiness tracking, and community leaderboards.

---

## Roadmap at a Glance

| Milestone | Status | Focus |
| --- | --- | --- |
| **Private web beta** | **Implemented, deployment pending (`mockmate.lupenox.dev`)** | [Auth0 and invitation setup](PRIVATE_BETA.md), server-side access checks across every private route, per-account SQLite files, admin credit access, room assignments, and two-user authorization tests |
| **Current Baseline** | **Live** | Classic 2-stage fallback (`self_introduction` → `past_experience`), Grok 4.7 web-search planning (`research.py`), SQLite persistence & 14-day caching (`db.py`, `frontend/lib/db.ts`), custom ElevenLabs voice support, admin-only provider credit monitor |
| **Phase 1 — Setup, Planning & Model Selector** | **Live** | Setup form (role, company, experience level/summary), optional `.pdf`/`.txt`/`.md` resume upload (`resume_parser.py`), Difficulty (`easy` → `grill_me`), Rounds (`1–4`), UI model/provider selector (**Groq**, **xAI Grok 4.7/4.6**, **Gemini 4 Neon/Carbon/Helium**) via `GET /api/providers`, and compact LiveKit participant JWT metadata |
| **Phase 2 — Multi-Round Engine** | **Live** | Plan-driven multi-round `DynamicInterviewStageAgent` hydrated from SQLite `InterviewPlan` (`models.py`), `advance_stage` tool transitions + guarded per-stage timeouts across 1–4 researched rounds, live data-channel progress bar (`mockmate.stage`), and verbatim live transcript capture (`interview_runs.transcript_json`) |
| **Phase 3 — Scorecard & History** | **Live** | Post-interview LLM-graded `InterviewScorecard` with 5 category sub-scores (`0–100`, backward-compatible with legacy scorecards), verbatim transcript grading & viewer, one-click prefilled **Drill Weakest Area**, spoken 2-sentence wrap-up, and `SavedInterviews` score history |
| **Phase 4 — Stats Dashboard** | **Live** | Per-account Progress & Interview Readiness stats dashboard (`GET /api/stats`) with SVG trend chart, weakest-skill tracker, difficulty/experience breakdowns, study streaks, weekly sessions, rounds completed, and validated JSON export/import (`/api/history/export`, `/api/history/import`) |
| **Phase 5 — Leaderboard** | **Live (Local-First Private Boards)** *(Opt-In Community Sync Planned)* | Per-account personal bests by difficulty/experience/round format, optional local display alias (`/api/settings`), Weekly & All-Time boards separating 1-round sprints from 4-round gauntlets, zero audio/transcripts; opt-in multi-host community sync left as a clear `TODO` |

---

## Current Baseline (Live Today)

MockMate ships a low-latency, real-time voice interview loop built with **LiveKit Agents** (`Silero VAD → Deepgram Nova-3 STT → Groq Llama 3.3 70B or xAI Grok 4.7 → ElevenLabs TTS`), a **Next.js** WebRTC frontend, and private per-account **SQLite** databases.

- **Grok 4.7 Web-Search Planning & Resume Parsing**: `research.py` (`python -m research --stdin-json`) queries xAI's `/v1/responses` API with server-side `web_search` and strict Pydantic v2 Structured Outputs (`ResearchedInterviewPlan`, with `json_repair` fallback) to research current hiring standards, recommended round counts, focus topics, sample questions, and evaluation criteria. Optional `.pdf`, `.txt`, `.md`, or pasted resumes are parsed in `resume_parser.py` to generate grounded `resume_highlights` and `resume_questions`.
- **Private persistence and 14-day cache.** Next.js and Python share the current member’s SQLite database. The web flow disables shared stage snapshots.
- **Dynamic Multi-Round Voice Runner + Classic Round 1 Fallback**:
  - **Dynamic Plan Mode (Live)**: When `planId` is present in compact LiveKit JWT metadata, `agent.py` hydrates the saved `InterviewPlan` from SQLite and runs `DynamicInterviewStageAgent` across 1–4 rounds and their stages, injecting `DIFFICULTY_MODIFIERS`, focus topics, sample questions, evaluation criteria, and resume follow-ups. Transitions pair the `advance_stage` `@function_tool` with guarded per-stage timeout watchers (`stage_bp.duration_seconds`), concluding with `_finalize_and_score_interview()` and `db.complete_run()`.
  - **Classic 2-Stage Fallback (Live)**: When no `planId` is provided, `SelfIntroductionAgent` (`60s` via `INTRO_TIMEOUT`) → `PastExperienceAgent` (`90s` via `PAST_TIMEOUT`) → `InterviewStage.COMPLETED` remains intact.
  - Patient turn handling (`2.0s–6.0s` fixed endpointing, disabled interruptions, disabled preemptive generation) lets candidates pause and structure answers without being cut off.
- **Swappable LLM Brains (`LLMProvider` + `LLM_PROVIDERS`)**: Data-driven `LLMProviderConfig` registry defaulting to Groq (`LLMProvider.GROQ`, `GROQ_API_KEY`, optional `GROQ_MODEL`) and supporting xAI Grok 4.7 (`LLMProvider.GROK`, `LLM_PROVIDER=grok` or `xai` alias, `XAI_API_KEY`/`GROK_API_KEY`, optional `GROK_MODEL`/`XAI_MODEL`) with Grok-specific spoken-interview guidance (`GROK_VOICE_BEHAVIOR_NOTE`).
- **Custom ElevenLabs Voice Support**: Optional `ELEVENLABS_VOICE_ID` and `ELEVENLABS_MODEL` environment variables (documented in `.env.example` and wired in `_build_session()`) let you drop in a custom interviewer voice or override the TTS model (`eleven_v4` by default) without editing Python code.
- **Live Provider Credit Monitor**: `GET /api/credits` and the in-interview `CreditsHealth` popover check ElevenLabs, Deepgram, and Groq quota health server-side without exposing API keys to the browser.

---

## Phase 1 — Interview Setup, Resume Upload, Sliders & Model Selector (Live)

> **Status:** **Live** for role/company/experience form, optional resume upload/paste, Difficulty & Rounds sliders, UI spoken-interview model/provider selector (**Groq**, **xAI Grok 4.7/4.6**, **Gemini 4 Neon/Carbon/Helium** via OpenAI-compatible API), and compact LiveKit JWT metadata.

The MockMate setup experience (`frontend/app/page.tsx` + `frontend/components/plan-preview.tsx`) lets candidates configure and research an interview blueprint tailored to the exact bar they are targeting:

### 1. Difficulty Slider (`Difficulty`) — Live

Controls how aggressively the interviewer probes edge cases, presses on trade-offs, challenges assumptions, and digs past vague answers (wired via `DIFFICULTY_MODIFIERS` in `models.py` and injected in `DynamicInterviewStageAgent`):

| Preset | Backend Value | Interviewer Behavior |
| --- | --- | --- |
| **Easy** | `"easy"` | Supportive warm-up; high-level conceptual follow-ups focused on clarity and core intuition. |
| **Medium** | `"medium"` | Realistic standard screen; asks for concrete examples, reasoning, and key metrics. |
| **Hard** | `"hard"` | High-bar technical loop; challenges assumptions, scale limits, failure modes, and vague claims. |
| **Grill Me** | `"grill_me"` | Bar-raiser stress test; relentlessly probes edge cases, latency/cost math, hand-wavy trade-offs, and production failure scenarios. |

### 2. Experience Level Selector (`ExperienceLevel`) & Optional Resume — Live

Calibrates question depth, expected system scope, ownership expectations, and the grading bar across six career levels, plus an optional experience summary, target company, and collapsible resume drawer (`.pdf`, `.txt`, `.md` upload or pasted text parsed by `resume_parser.py`):

- **Intern** (`"intern"`) — Core fundamentals, curiosity, clean debugging habits, and scoped project execution.
- **New Grad** (`"new_grad"`) — Solid ML/software foundations, structured problem solving, and learning velocity.
- **Entry Level** (`"entry_level"`) — Production basics, pipeline reliability, testing, and clear technical communication.
- **Junior** (`"junior"`) — Independent feature delivery, practical RAG/LLM trade-offs, and pragmatic debugging.
- **Mid Level** (`"mid_level"`) — End-to-end ownership, evaluation design, latency/cost optimization, and cross-team trade-offs.
- **Senior** (`"senior"`) — Architecture under ambiguity, failure-mode resilience, observability at scale, technical leadership, and business impact.

### 3. Round Count Selector (`1–4` Rounds) — Live

Lets candidates pick anywhere from a quick **1-round sprint** up to the researched plan's full **4-round back-to-back loop** (`totalRounds`), updating the active rounds/stages and estimated session duration live on `PlanPreview`.

### 4. Room & Participant Metadata Contract — Live

`POST /api/token` (`frontend/app/api/token/route.ts`) creates an `in_progress` row in SQLite `interview_runs` and embeds strictly compact (`< 1 KiB`) metadata inside the LiveKit participant JWT:

```json
{
  "targetRole": "AI Engineer",
  "planId": "plan-uuid",
  "runId": "run-uuid",
  "difficulty": "hard",
  "experienceLevel": "mid_level",
  "totalRounds": 4,
  "company": "Anthropic"
}
```

At startup, `agent.py` parses and validates these fields via `_extract_session_config()`, hydrates the full `InterviewPlan` from SQLite via `_load_plan_from_db(plan_id)` (falling back cleanly to the classic Round 1 flow if omitted or missing), populates `InterviewContext`, and launches `DynamicInterviewStageAgent`.

---

## Phase 2 — Multi-Round AI Engineering Interview Stages (Live)

> **Status:** **Live** for `DynamicInterviewStageAgent` dynamic multi-round execution, `advance_stage` tool transitions, guarded per-stage timeouts, live LiveKit data-channel round/stage progress bar (`mockmate.stage`), and verbatim live transcript capture.

`DynamicInterviewStageAgent` in `agent.py` executes any 1–4 round `InterviewPlan` researched by Grok 4.7, reusing `BaseInterviewStageAgent` for guarded stage timers (`InterviewContext.transition_to()` + `cancel_timeout()`) while `INTERVIEW_ROUNDS` in `models.py` defines the canonical 4-round blueprint:

### 4-Round Blueprint (`INTERVIEW_ROUNDS`)

| Round | Enum (`InterviewRound`) | Stage Enum(s) (`InterviewStage`) | AI Engineering Focus |
| --- | --- | --- | --- |
| **Round 1** | `InterviewRound.INTRO` | `InterviewStage.SELF_INTRO` (`self_introduction`) → `InterviewStage.PAST_EXPERIENCE` (`past_experience`) | *(Live)* Warm opening, career narrative, and deep dive into a flagship past project, challenges, learnings, and measurable impact. |
| **Round 2** | `InterviewRound.TECHNICAL` | `InterviewStage.ML_FUNDAMENTALS` (`ml_fundamentals`) | *(Live via `DynamicInterviewStageAgent`)* **AI/ML & LLM Technical Fundamentals**: RAG chunking & retrieval trade-offs, embeddings & vector search, structured prompting & tool calling, offline/online evals, async Python concurrency, and debugging flaky LLM pipelines. |
| **Round 3** | `InterviewRound.SYSTEM_DESIGN` | `InterviewStage.AI_SYSTEM_DESIGN` (`ai_system_design`) | *(Live via `DynamicInterviewStageAgent`)* **AI System Design**: Agentic workflows & state management, latency/token/cost budgets, prompt & output guardrails, tracing & observability, caching/fallbacks, and scaling production voice/text AI systems. |
| **Round 4** | `InterviewRound.BEHAVIORAL` | `InterviewStage.BEHAVIORAL_DEEP_DIVE` (`behavioral_deep_dive`) → `InterviewStage.SCORING_FEEDBACK` (`scoring_feedback`) | *(Live via `DynamicInterviewStageAgent`)* **Behavioral & Hiring Manager**: Production incidents & postmortems, navigating ambiguity, ownership & accountability, pragmatic trade-offs, and cross-functional collaboration calibrated to `experience_level`, concluding with `InterviewStage.SCORING_FEEDBACK` after the final selected round. |

### Stage Transition & Round-to-Round Handoff Flow

```text
Setup UI & PlanPreview (planId, runId, targetRole, difficulty, experienceLevel, totalRounds: 1–4)
        ↓  (Compact LiveKit participant JWT metadata -> hydrate InterviewPlan from SQLite)
Round 1..N — DynamicInterviewStageAgent(round_index, stage_index)
  Stage s (duration_seconds) ──[advance_stage tool OR timeout watcher]──▶ Next stage / next round
        ↓  (after final stage of selected rounds)
Wrap-Up & Evaluation
  _finalize_and_score_interview(): InterviewStage.SCORING_FEEDBACK
    -> LLM grade InterviewScorecard -> db.complete_run() -> 2-sentence spoken wrap-up
    -> InterviewStage.COMPLETED
```

- **Guarded Transitions (Live)**: Every stage and round boundary reuses `InterviewContext.transition_to()` and checks `(round_index, stage_index)` so stale timers never fire after handoff.
- **Stage Notes & Spoken Wrap-Up (Live)**: Each `advance_stage` call or stage timeout appends structured stage notes to `InterviewContext.transcript`, and `_finalize_and_score_interview()` grades the session before delivering a concise 2-sentence spoken wrap-up.
- **Live Room Progress Bar (Live)**: `agent.py` emits secret-free LiveKit data-channel state updates (`mockmate.stage`: `current_round`, `total_rounds`, `current_stage`, `stage_title`, `event`) so `frontend/components/interview-room.tsx` renders a live round/stage progress bar alongside the voice visualizer while keeping client `canPublishData: false`.
- **Verbatim Live Transcript Capture (Live)**: `AgentSession` `conversation_item_added` events capture turn-by-turn user/assistant text (never audio) into `interview_runs.transcript_json`, preserving stage summaries in `stage_summaries_json` and `transcript_summary`, and feeding verbatim transcripts to the scorecard grader.

---

## Phase 3 — Post-Interview Scorecard & Saved History (Live)

> **Status:** **Live** for LLM-graded `InterviewScorecard` with 5 category sub-scores (`0–100`), verbatim transcript viewer, one-click prefilled **Drill Weakest Area**, SQLite persistence (`db.complete_run()`), and `SavedInterviews` score history.

### Structured Rubric (`InterviewScorecard`) — Live

`_grade_interview_transcript()` in `agent.py` evaluates completed dynamic sessions using the active LLM provider (`Groq`, `Grok`, or `Gemini 4`, with `json_repair` parsing and `build_placeholder_scorecard()` as a deterministic fallback):

- **Overall Score (`overall_score`) — Live**: `0–100` composite session score.
- **Interview Readiness Score (`readiness_score`) — Live**: `0–100` hire-bar readiness signal calibrated to the selected difficulty and experience tier.
- **Category Breakdown (`category_scores`) — Live**: Granular `0–100` sub-scores across **Technical Depth**, **AI System Design & Trade-offs**, **Communication & Structure**, **Debugging & Problem Solving**, and **Ownership & Impact** (legacy scorecards without `category_scores` continue to render cleanly).
- **Strengths (`strengths`) — Live**: Specific high-signal strengths observed during the interview.
- **Concrete "What to Work On" (`areas_to_improve`) — Live**: Direct, actionable technical or communication gaps.
- **Practice Drills & Next Steps (`next_steps`) — Live**: Targeted follow-up drills and suggested next study steps, paired with one-click **Drill Weakest Area** (opens an editable, prefilled 1-round `PlanPreview` targeting the lowest category or top area to improve).

### Completion Screen & Saved Interviews Delivery — Live

- After the final selected round concludes, `agent.py` enters `InterviewStage.SCORING_FEEDBACK`, grades the interview, persists the `InterviewScorecard` and summary to SQLite via `db.complete_run()`, transitions to `InterviewStage.COMPLETED`, and delivers a concise 2-sentence spoken wrap-up.
- `frontend/components/interview-room.tsx` transitions on disconnect to `PostInterviewScorecard`, polls `GET /api/runs?runId=...` until grading completes, and displays headline scores, improvement delta vs. previous best, strengths, areas to improve, next steps, and session summary with **Practice Again** and **Back to Planner** actions.
- `frontend/components/saved-interviews.tsx` lists cached SQLite plans (`GET /api/plans`) with attempt counts, best/latest scores, one-click zero-cost **Practice Again**, and expandable per-plan **Score History** (`GET /api/runs?planId=...`).

---

## Phase 4 — Progress & Interview Readiness Stats Board (Live)

Built from the signed-in member's isolated SQLite database (`GET /api/stats`, `GET /api/history/export`, `POST /api/history/import`) with strict server-side validation and fresh UUID allocation on import:

- **Interview Readiness Trend *(Live)***: Inline SVG dual-line chart plotting `readiness_score` and `overall_score` across completed sessions over time.
- **Weakest-Skill Tracker *(Live)***: Ranks lowest category sub-score averages alongside recurring `areas_to_improve` themes.
- **Difficulty & Experience Breakdown *(Live)***: Slices historical scores by `Difficulty` (`Easy` → `Grill Me`) and `ExperienceLevel` (`Intern` → `Senior`).
- **Study Streak & Practice Momentum *(Live)***: Tracks current and longest daily study streaks, sessions completed in the last 7 days, and total rounds completed.
- **Per-Account JSON Export/Import *(Live)***: Exports plans, runs, and display alias without secrets or audio; imports validate schemas strictly and allocate fresh server-generated UUIDs.

---

## Phase 5 — Personal Bests & Private Leaderboard (Live Local-First; Opt-In Community Sync Planned)

- **Personal Bests *(Live)***: Celebrates personal records per difficulty, experience tier, and round format—highest overall score, best *Grill Me* run, best 4-round gauntlet, best 1-round sprint, and longest study streak.
- **Private Local-First Boards *(Live)***: `GET /api/leaderboard` and `PATCH /api/settings` provide an optional per-account display alias, Weekly & All-Time boards, and separate tabs for **1-Round Sprints**, **2–3 Round Loops**, and **4-Round Gauntlets**, tagged with rubric version and strictly omitting audio and transcripts.
- **Opt-In Community Leaderboard *(Planned / TODO)***: Deferred cleanly behind a documented `TODO(community-leaderboard)` seam until multi-host managed DB migration is in place.

---

## Backend Placeholder Map

Architecture status across `models.py`, `db.py`, `resume_parser.py`, `research.py`, `agent.py`, and Next.js routes (`frontend/lib/db.ts`, `frontend/app/api/*`):

| Roadmap Phase | Symbol / Module / Env Var | Status & Role |
| --- | --- | --- |
| **Baseline & Phase 1 (LLM)** | `LLMProvider` (`GROQ`, `GROK`, `GEMINI`), `LLM_PROVIDER_ALIASES` (`models.py`); `LLM_PROVIDERS` (`agent.py`); `GET /api/providers` (`frontend/lib/providers.ts`) | **Live** — Supports Groq, xAI Grok (`grok-4.7`, `grok-4.6`), and Google Gemini 4 (`gemini-4-neon`, `gemini-4-carbon`, `gemini-helium` via OpenAI-compat API) with UI selection, missing-key checks, per-run persistence, and `.env` fallback. |
| **Phase 2–3 Extensions** | `STAGE_PROGRESS_TOPIC`, `_publish_stage_progress()`, `_attach_transcript_listeners()`, `TranscriptTurn`, `StageSummaryNote`, `CategoryScores`, `focus_area` / `start_round_index` | **Live** — Reliable LiveKit data-channel progress bar (`mockmate.stage`), verbatim turn-by-turn text transcript capture (zero audio), 5-category scorecards (backward-compatible), transcript viewer, and prefilled 1-round **Drill Weakest Area**. |
| **Phase 4–5 (Analytics & Boards)** | `migrations/002_roadmap_features.sql`, `GET /api/stats`, `GET /api/history/export`, `POST /api/history/import`, `GET /api/leaderboard`, `GET/PATCH /api/settings`, `StatsDashboard`, `Leaderboard` | **Live (Per-Account Private)** — Full local-first stats dashboard, validated JSON export/import with fresh UUID allocation, personal bests, optional display alias, and segmented Weekly/All-Time boards (opt-in community sync marked `TODO`). |

#Logans Notes

- ~~Add selection for choosing models (e.g., Grok: 4.7, 4.6 etc. Gemini 4: Neon, Carbon, Helium)~~ — **Live** (deprecated Argon omitted per decision).
