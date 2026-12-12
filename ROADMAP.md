# MockMate — AI Engineering Mock Interview Roadmap

> Turning a focused two-stage voice practice room into a full multi-round **AI Engineering interview simulator** with calibrated difficulty, structured scorecards, readiness tracking, and community leaderboards.

---

## Roadmap at a Glance

| Milestone | Status | Focus |
| --- | --- | --- |
| **Current Baseline** | **Live** | Classic 2-stage fallback (`self_introduction` → `past_experience`), Grok 4.7 web-search planning (`research.py`), SQLite persistence & 14-day caching (`db.py`, `frontend/lib/db.ts`), custom ElevenLabs voice support, live provider credit monitor |
| **Phase 1 — Setup & Planning** | **Live** *(UI model/provider selector Planned)* | Setup form (role, company, experience level/summary), optional `.pdf`/`.txt`/`.md` resume upload (`resume_parser.py`), Difficulty (`easy` → `grill_me`) & Rounds (`1–4`) sliders (`PlanPreview`), compact LiveKit participant JWT metadata |
| **Phase 2 — Multi-Round Engine** | **Live** *(live data-channel stage bar & verbatim live transcript capture Planned)* | Plan-driven multi-round `DynamicInterviewStageAgent` hydrated from SQLite `InterviewPlan` (`models.py`), `advance_stage` tool transitions + guarded per-stage timeouts across 1–4 researched rounds |
| **Phase 3 — Scorecard & History** | **Live** *(category sub-scores & verbatim live transcript capture Planned)* | Post-interview LLM-graded `InterviewScorecard` persisted via `db.complete_run()`, spoken 2-sentence wrap-up, `InterviewRoom` scorecard screen, and `SavedInterviews` score history & best/latest tracking |
| **Phase 4 — Stats Dashboard** | **Planned** | Progress & Interview Readiness stats dashboard (readiness trend charts, weakest-skill tracker, difficulty/experience breakdowns, study streaks) built atop local SQLite `interview_runs` history |
| **Phase 5 — Leaderboard** | **Planned** | Fun personal bests & opt-in community leaderboard segmented by difficulty, experience tier, and round count |

---

## Current Baseline (Live Today)

MockMate ships a low-latency, real-time voice interview loop built with **LiveKit Agents** (`Silero VAD → Deepgram Nova-3 STT → Groq Llama 3.3 70B or xAI Grok 4.7 → ElevenLabs TTS`), a **Next.js** WebRTC frontend, and a shared local **SQLite** database:

- **Grok 4.7 Web-Search Planning & Resume Parsing**: `research.py` (`python -m research --stdin-json`) queries xAI's `/v1/responses` API with server-side `web_search` and strict Pydantic v2 Structured Outputs (`ResearchedInterviewPlan`, with `json_repair` fallback) to research current hiring standards, recommended round counts, focus topics, sample questions, and evaluation criteria. Optional `.pdf`, `.txt`, `.md`, or pasted resumes are parsed in `resume_parser.py` to generate grounded `resume_highlights` and `resume_questions`.
- **Shared SQLite Persistence & 14-Day Plan Cache**: `migrations/001_initial_schema.sql`, `db.py` (Python `sqlite3`), and `frontend/lib/db.ts` (Node `node:sqlite`) share one WAL-mode SQLite database (`INTERVIEW_DB_PATH`, default `data/interviews.db`). Identical normalized role/level/company/resume requests hit the 14-day cache with zero repeat web-search cost, export an active snapshot to `data/stage-data.json`, and power the **Saved Interviews** library (`GET/POST /api/plans`, `GET /api/runs`).
- **Dynamic Multi-Round Voice Runner + Classic Round 1 Fallback**:
  - **Dynamic Plan Mode (Live)**: When `planId` is present in compact LiveKit JWT metadata, `agent.py` hydrates the saved `InterviewPlan` from SQLite and runs `DynamicInterviewStageAgent` across 1–4 rounds and their stages, injecting `DIFFICULTY_MODIFIERS`, focus topics, sample questions, evaluation criteria, and resume follow-ups. Transitions pair the `advance_stage` `@function_tool` with guarded per-stage timeout watchers (`stage_bp.duration_seconds`), concluding with `_finalize_and_score_interview()` and `db.complete_run()`.
  - **Classic 2-Stage Fallback (Live)**: When no `planId` is provided, `SelfIntroductionAgent` (`60s` via `INTRO_TIMEOUT`) → `PastExperienceAgent` (`90s` via `PAST_TIMEOUT`) → `InterviewStage.COMPLETED` remains intact.
  - Patient turn handling (`2.0s–6.0s` fixed endpointing, disabled interruptions, disabled preemptive generation) lets candidates pause and structure answers without being cut off.
- **Swappable LLM Brains (`LLMProvider` + `LLM_PROVIDERS`)**: Data-driven `LLMProviderConfig` registry defaulting to Groq (`LLMProvider.GROQ`, `GROQ_API_KEY`, optional `GROQ_MODEL`) and supporting xAI Grok 4.7 (`LLMProvider.GROK`, `LLM_PROVIDER=grok` or `xai` alias, `XAI_API_KEY`/`GROK_API_KEY`, optional `GROK_MODEL`/`XAI_MODEL`) with Grok-specific spoken-interview guidance (`GROK_VOICE_BEHAVIOR_NOTE`).
- **Custom ElevenLabs Voice Support**: Optional `ELEVENLABS_VOICE_ID` and `ELEVENLABS_MODEL` environment variables (documented in `.env.example` and wired in `_build_session()`) let you drop in a custom interviewer voice or override the TTS model (`eleven_v4` by default) without editing Python code.
- **Live Provider Credit Monitor**: `GET /api/credits` and the in-interview `CreditsHealth` popover check ElevenLabs, Deepgram, and Groq quota health server-side without exposing API keys to the browser.

---

## Phase 1 — Interview Setup, Resume Upload & Sliders (Live)

> **Status:** **Live** for role/company/experience form, optional resume upload/paste, Difficulty & Rounds sliders (`PlanPreview`), and compact LiveKit JWT metadata. **Planned:** UI model/provider selector (see `#Logans Notes`).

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

## Phase 2 — Multi-Round AI Engineering Interview Stages (Live; Live UI Enhancements Planned)

> **Status:** **Live** for `DynamicInterviewStageAgent` dynamic multi-round execution, `advance_stage` tool transitions, and guarded per-stage timeouts. **Planned:** LiveKit data-channel live stage/round progress bar in `InterviewRoom` and verbatim live transcript capture.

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
- **Live Room Progress Bar (Planned)**: Emit lightweight LiveKit data-channel state updates (`current_round`, `total_rounds`, `current_stage`) so `frontend/components/interview-room.tsx` can render a live round/stage progress bar alongside the voice visualizer.
- **Verbatim Live Transcript Capture (Planned)**: Stream and persist complete turn-by-turn user/assistant STT/TTS transcripts into `interview_runs.transcript_json` (today grading uses per-stage summaries plus recent `session.history` turns when available).

---

## Phase 3 — Post-Interview Scorecard & Saved History (Live; Rubric Expansion Planned)

> **Status:** **Live** for LLM-graded `InterviewScorecard`, SQLite persistence (`db.complete_run()`), `InterviewRoom` post-interview scorecard screen, and `SavedInterviews` score history. **Planned:** Granular category breakdown sub-scores, verbatim transcript viewer, and one-click "Drill Weakest Area" presets.

### Structured Rubric (`InterviewScorecard`) — Live

`_grade_interview_transcript()` in `agent.py` evaluates completed dynamic sessions using the active LLM provider (`Groq` or `Grok`, with `json_repair` parsing and `build_placeholder_scorecard()` as a deterministic fallback):

- **Overall Score (`overall_score`) — Live**: `0–100` composite session score.
- **Interview Readiness Score (`readiness_score`) — Live**: `0–100` hire-bar readiness signal calibrated to the selected difficulty and experience tier.
- **Strengths (`strengths`) — Live**: Specific high-signal strengths observed during the interview.
- **Concrete "What to Work On" (`areas_to_improve`) — Live**: Direct, actionable technical or communication gaps.
- **Practice Drills & Next Steps (`next_steps`) — Live**: Targeted follow-up drills and suggested next study steps.
- **Category Breakdown *(Planned)***: Granular sub-scores across **Technical Depth**, **AI System Design & Trade-offs**, **Communication & Structure**, **Debugging & Problem Solving**, and **Ownership & Impact**.

### Completion Screen & Saved Interviews Delivery — Live

- After the final selected round concludes, `agent.py` enters `InterviewStage.SCORING_FEEDBACK`, grades the interview, persists the `InterviewScorecard` and summary to SQLite via `db.complete_run()`, transitions to `InterviewStage.COMPLETED`, and delivers a concise 2-sentence spoken wrap-up.
- `frontend/components/interview-room.tsx` transitions on disconnect to `PostInterviewScorecard`, polls `GET /api/runs?runId=...` until grading completes, and displays headline scores, improvement delta vs. previous best, strengths, areas to improve, next steps, and session summary with **Practice Again** and **Back to Planner** actions.
- `frontend/components/saved-interviews.tsx` lists cached SQLite plans (`GET /api/plans`) with attempt counts, best/latest scores, one-click zero-cost **Practice Again**, and expandable per-plan **Score History** (`GET /api/runs?planId=...`).

---

## Phase 4 — Progress & Interview Readiness Stats Board (Planned)

Build a dedicated analytics dashboard on top of MockMate's **already-live local SQLite history** (`interview_plans` and `interview_runs` in `data/interviews.db`) while preserving the frictionless **"no account required"** experience:

- **Local Session History Foundation *(Live)***: Completed `InterviewScorecard` records, difficulty, and attempt history are already persisted locally in SQLite and viewable per plan in `SavedInterviews`. *(Planned: JSON export/import and cross-plan analytics queries.)*
- **Interview Readiness Trend *(Planned)***: Chart `readiness_score` and `overall_score` across sessions over time so candidates can see tangible progress leading up to real loops.
- **Weakest-Skill Tracker *(Planned)***: Aggregate recurring `areas_to_improve` tags and lowest rubric categories across recent sessions to spotlight the highest-leverage topic to practice next.
- **Difficulty & Experience Breakdown *(Planned)***: Slice historical scores by `Difficulty` (`Easy` → `Grill Me`) and `ExperienceLevel` (`Intern` → `Senior`) to reveal exactly where performance dips as the bar rises.
- **Study Streak & Practice Momentum *(Planned)***: Track consecutive practice days, weekly session goals, total rounds completed, and out-loud speaking minutes logged.

---

## Phase 5 — Fun Leaderboard (Planned)

Keep mock interview prep motivating and replayable with lighthearted competition and milestone achievements:

- **Personal Bests**: Celebrate personal records per round type, difficulty preset, and experience tier—highest overall score, best *Grill Me* survival run, cleanest full 4-round gauntlet, and longest study streak.
- **Opt-In Community Leaderboard**: Strictly opt-in (display alias + aggregate score metadata only; **never** audio or transcripts), segmented cleanly by **difficulty**, **experience tier**, and **round count**:
  - Playful brackets and badges such as *Survived "Grill Me" — Mid-Level AI Engineer*, *Full 4-Round Gauntlet — Senior AI Engineer*, *RAG & Evals Specialist — Entry Level*, and *7-Day Voice Prep Streak*.
- **Fairness & Anti-Noise Guardrails**: Keep 1-round sprints separate from full 4-round loops, tag scores with rubric version, and show weekly boards alongside all-time highs so anyone jumping in has a fresh ladder to climb.

---

## Backend Placeholder Map

Architecture status across `models.py`, `db.py`, `resume_parser.py`, `research.py`, `agent.py`, and Next.js routes (`frontend/lib/db.ts`, `frontend/app/api/*`):

| Roadmap Phase | Symbol / Module / Env Var | Status & Role |
| --- | --- | --- |
| **Baseline (LLM)** | `LLMProvider` (`GROQ`, `GROK`), `LLM_PROVIDER_ALIASES` (`models.py`); `LLMProviderConfig`, `LLM_PROVIDERS`, `GROK_VOICE_BEHAVIOR_NOTE` (`agent.py`) | **Live** — Data-driven `StrEnum` + frozen config registry backing `LLM_PROVIDER=groq\|grok` (plus `xai` alias), env key/model overrides (`GROQ_API_KEY`/`GROQ_MODEL`, `XAI_API_KEY`/`GROK_API_KEY`, `GROK_MODEL`/`XAI_MODEL`), and Grok voice guidance. |
| **Baseline (Voice)** | `ELEVENLABS_VOICE_ID`, `ELEVENLABS_MODEL` (`agent.py`) | **Live** — Optional `.env` overrides read in `_build_session()` for custom ElevenLabs voice ID and TTS model selection (`eleven_v4` default). |
| **Baseline (Classic Fallback)** | `InterviewStage` (`SELF_INTRO`, `PAST_EXPERIENCE`, `COMPLETED`), `SelfIntroductionAgent`, `PastExperienceAgent` (`agent.py`) | **Live** — Preserved 2-stage Round 1 voice fallback (`60s` → `90s`) when no `planId` is passed in session metadata. |
| **Research & Resume** | `research_interview_plan()`, `python -m research --stdin-json` (`research.py`); `extract_resume_text()` (`resume_parser.py`); `ResearchedInterviewPlan`, `InterviewPlan`, `RoundBlueprint`, `StageBlueprint` (`models.py`) | **Live** — Grok 4.7 `/v1/responses` live web search with strict Pydantic v2 Structured Outputs, `json_repair` fallback, `.pdf`/`.txt`/`.md` resume parsing, cited URL extraction, and `data/stage-data.json` snapshots. |
| **SQLite Persistence & Cache** | `migrations/001_initial_schema.sql`, `INTERVIEW_DB_PATH`, `db.py`, `frontend/lib/db.ts`, `GET/POST /api/plans`, `GET /api/runs`, `SavedInterviews` | **Live** — Shared WAL-mode SQLite persistence (`interview_plans`, `interview_resumes`, `interview_runs`), 14-day SHA-256 plan caching, zero-cost cached re-practice, and per-plan score history. |
| **Phase 1 (Setup & Sliders)** | `Difficulty`, `DIFFICULTY_MODIFIERS`, `ExperienceLevel` (`models.py`); `_extract_session_config()` (`agent.py`); `POST /api/token`; `HomePage` + `PlanPreview` sliders | **Live** — Role/company/experience setup form, optional resume upload/paste, Difficulty (`easy` → `grill_me`) & Rounds (`1–4`) sliders, and compact (`< 1 KiB`) LiveKit JWT metadata. |
| **Phase 2 (Dynamic Multi-Round)** | `InterviewRound`, `InterviewStage` (`ML_FUNDAMENTALS`, `AI_SYSTEM_DESIGN`, `BEHAVIORAL_DEEP_DIVE`), `INTERVIEW_ROUNDS` (`models.py`); `InterviewContext`, `DynamicInterviewStageAgent`, `advance_stage` (`agent.py`) | **Live** — Plan-driven multi-round runner hydrating SQLite `InterviewPlan`s, injecting difficulty modifiers and resume probes, advancing via `advance_stage` tool or guarded per-stage timeout watchers. |
| **Phase 3 (Scorecard)** | `InterviewStage.SCORING_FEEDBACK`, `InterviewScorecard` (`models.py`); `_grade_interview_transcript()`, `_finalize_and_score_interview()`, `build_placeholder_scorecard()` (`agent.py`); `PostInterviewScorecard` (`interview-room.tsx`) | **Live** — End-of-interview LLM grading persisted via `db.complete_run()` (with `build_placeholder_scorecard()` deterministic fallback), spoken 2-sentence wrap-up, and polled scorecard screen with delta vs. previous best. |
| **Upcoming (Phase 1–3 Extensions)** | Verbatim live transcript capture, LiveKit data-channel live stage progress bar, UI model/provider selector, category rubric sub-scores | **Planned** — Not yet wired; current sessions grade from stage summaries + available `session.history` turns, display room-level badges, and pick `LLM_PROVIDER` via `.env`. |
| **Phase 4–5 (Analytics & Social)** | Stats Dashboard (trend charts, weakest-skill tracker, breakdowns, streaks) & Opt-In Community Leaderboard | **Planned** — Future frontend & aggregation layers built on top of existing SQLite `interview_runs` history. |

#Logans Notes

-Add selection for choosing models (e.g., Grok: 4.7, 4.6 etc. Gemini 4: Neon, Argon, Carbon etc.)
