# MockMate: AI Engineering Interview Simulator

MockMate runs real-time voice mock interviews for AI engineering roles. Research a tailored plan, practice out loud through one to four rounds in your browser, then review a saved scorecard. Past scorecards stay in your account history so you can compare practice sessions over time.

## How it works

- **Plan the interview.** Enter a target role, experience level, and optional company, experience summary, and résumé. Grok 4.7 researches current hiring standards and builds a multi-round blueprint you can preview before you start.
- **Tune the session.** On the plan preview, set difficulty (`easy` → `grill_me`) and how many researched rounds to run (`1–4`).
- **Practice out loud.** A LiveKit voice agent conducts the interview. It advances when a stage is complete, with per-stage timeouts so a stalled round cannot hang the session.
- **Review your results.** After the last selected round, the app grades a scorecard, speaks a short wrap-up, and saves the result to interview history.

The app uses a Next.js frontend, a Python worker built with LiveKit Agents, and a private SQLite database per beta member. Follow the [private beta setup](PRIVATE_BETA.md) to configure Auth0, invite testers and run the isolation tests.

If a session starts without a saved `planId`, the original two-stage interview (`self_introduction` → `past_experience`) still runs as a fallback. See the [roadmap](ROADMAP.md) for planned work such as a live stage progress bar, verbatim transcripts, category sub-scores, a stats dashboard, and a leaderboard.

---

## Voice Pipeline

```text
Candidate Microphone
        ↓
Next.js Frontend (WebRTC) or Local Console
        ↓
LiveKit Room (Audio + Compact Participant Metadata)
        ↓
Silero VAD (Speech Boundary Detection)
        ↓
Deepgram Nova-3 STT (Streaming Speech-to-Text)
        ↓
Groq or xAI Grok LLM (Stage-Scoped Agent + Function Tools)
        ↓
ElevenLabs TTS (Low-Latency Voice Synthesis)
        ↓
LiveKit Agent Audio Track
```

Plan research is separate from the spoken interview. `research.py` always calls xAI Grok 4.7 with live web search. The voice worker defaults to Groq and can switch to Grok with `LLM_PROVIDER`.

---

## Key Features

- **Researched multi-round plans.** `POST /api/plans` runs `python -m research --stdin-json`, which uses Grok 4.7 web search and strict Pydantic structured outputs to produce 1–4 rounds with focus topics, sample questions, evaluation criteria, and optional résumé follow-ups.
- **Plan preview and saved history.** Candidates inspect market requirements, cited sources, rounds, and stage durations, then reuse a cached plan from **Saved Interviews** with no repeat web-search cost. Identical normalized requests hit a 14-day SQLite cache.
- **Dynamic stage runner.** When `planId` is present, `agent.py` hydrates the saved `InterviewPlan` and runs `DynamicInterviewStageAgent`. Each stage injects difficulty style, experience level, company context, and résumé probes.
- **Dual transition control.** The LLM calls `advance_stage` when a stage has enough signal. A guarded timeout using that stage’s `duration_seconds` advances or concludes the session if the model never calls the tool. Prior timers are cancelled and invalidated on handoff.
- **Scorecard and history.** After the last selected round, the worker grades an `InterviewScorecard` (`overall_score`, `readiness_score`, strengths, areas to improve, next steps), persists it with `db.complete_run()`, and the UI polls `GET /api/runs?runId=...` until the scorecard is ready.
- **Swappable interview LLM.** `LLM_PROVIDER=groq` (default) or `grok` / `xai` selects the spoken-interview model. Optional `GROQ_MODEL` and `GROK_MODEL` overrides work without code edits.
- **Patient turn handling.** A `2.0s–6.0s` fixed endpointing window, disabled interruptions, and disabled preemptive generation let candidates pause and think without being cut off.
- **Admin-only API budget monitor.** `/api/credits` aggregates live quota health from ElevenLabs, Deepgram, and Groq without exposing provider keys to the browser.
- **Classic fallback.** With no `planId`, `SelfIntroductionAgent` (60s) hands off to `PastExperienceAgent` (90s).

---

## Project Structure

```text
livekit-interview-agent/
├── agent.py                              # LiveKit worker, dynamic multi-round runner, scorecard grading
├── models.py                             # Shared enums, plan blueprints, scorecard, LLM provider names
├── db.py                                 # SQLite persistence, 14-day plan cache, stage-data snapshot
├── research.py                           # Grok 4.7 web-search planner + `python -m research --stdin-json`
├── resume_parser.py                      # .pdf / .txt / .md / pasted résumé text extraction
├── requirements.txt                      # Python dependencies
├── migrations/
│   └── 001_initial_schema.sql            # Shared SQLite schema for Python and Next.js
├── tests/
│   ├── test_agent.py                     # Voice worker, stage handoff, and grading tests
│   └── test_models_db_research.py        # Models, SQLite, résumé parser, and research tests
├── frontend/                             # Next.js 16 + React 19 browser application
│   ├── app/
│   │   ├── page.tsx                      # Server-rendered Auth0 and invitation gate
│   │   ├── interview-app.tsx             # Research form, plan preview, live room, scorecard
│   │   └── api/
│   │       ├── plans/route.ts            # Research or list cached interview plans
│   │       ├── token/route.ts            # Mint LiveKit JWT, create interview run, compact metadata
│   │       ├── runs/route.ts             # Scorecards and per-plan attempt history
│   │       └── credits/route.ts          # Server-side provider quota/rate-limit health check
│   ├── components/
│   │   ├── plan-preview.tsx              # Difficulty/rounds controls and plan inspection
│   │   ├── interview-room.tsx            # LiveKit voice room and post-interview scorecard
│   │   ├── saved-interviews.tsx          # Cached plans, practice again, score history
│   │   └── credits-health.tsx            # In-interview API budget status popover
│   └── lib/
│       ├── types.ts                      # Shared TypeScript interfaces
│       └── db.ts                         # Node `node:sqlite` access to the same SQLite file
└── .github/workflows/
    ├── tests.yml                         # Python dependency, import, compile, and unit test CI
    └── frontend.yml                      # Next.js ESLint and production build CI
```

Python and Next.js open the same private database for the current member. The standalone CLI can still use `INTERVIEW_DB_PATH` and export a stage snapshot. The web flow keeps those legacy files separate.

---

## Quick Start

Use Python 3.11+ and Node.js 24 LTS or newer (the frontend reads SQLite through Node’s built-in `node:sqlite` module). Create the Python virtualenv at the repository root as `.venv`; `/api/plans` launches `.venv/bin/python`.

### 1. Required API Keys

Create a `.env` file in the repository root. Copy `.env.example` and fill in real values:

```env
LIVEKIT_URL=wss://your-livekit-project.livekit.cloud
LIVEKIT_API_KEY=your_livekit_api_key
LIVEKIT_API_SECRET=your_livekit_api_secret

# Spoken interview LLM: groq (default) or grok / xai
LLM_PROVIDER=groq
GROQ_API_KEY=your_groq_api_key
# GROQ_MODEL=llama-3.3-70b-versatile

# Required for plan research, and for the voice worker when LLM_PROVIDER=grok
XAI_API_KEY=your_xai_api_key
# GROK_MODEL=grok-4.7

DEEPGRAM_API_KEY=your_deepgram_api_key
ELEVENLABS_API_KEY=your_elevenlabs_api_key

# Optional voice overrides
# ELEVENLABS_VOICE_ID=
# ELEVENLABS_MODEL=eleven_v4

# INTERVIEW_DB_PATH=data/interviews.db
```

`XAI_API_KEY` is required for **Research & Build Interview Plan**, even when the spoken interview uses Groq. `GROK_API_KEY` is accepted as an alias for the xAI key.

### 2. Run the Python Voice Agent

```bash
python -m venv .venv
source .venv/bin/activate
pip install -r requirements.txt
python -m livekit.agents download-files

# Terminal-only console mode:
python agent.py console

# Development worker mode (for use with the Next.js frontend):
python agent.py dev
```

Console mode has no frontend `planId`, so it uses the classic two-stage fallback.

### 3. Run the Next.js Frontend

First configure [Auth0 and your invitation](PRIVATE_BETA.md). In a second terminal, preserve any existing environment file.

```bash
cd frontend
test -f .env.local || cp .env.example .env.local   # Set Auth0 and provider credentials
npm install
npm run dev
```

Keep the Python worker running. Open `http://localhost:3000`, sign in, activate your invitation and fill in the research form, click **Research & Build Interview Plan**, review the preview, then click **Start Voice Interview**.

The frontend research route reads `XAI_API_KEY` from the repository-root `.env` through the Python subprocess. `frontend/.env.local` still needs the LiveKit credentials and the ElevenLabs, Deepgram, and Groq keys used by `/api/credits`.

---

## Testing

Python tests use in-process LiveKit/provider stubs. They do not need network calls or API keys:

```bash
python -m unittest discover -s tests -v
```

You can also run each module directly:

```bash
python -m unittest -v tests.test_agent
python -m unittest -v tests.test_models_db_research
```

Run the frontend linter and production build:

```bash
cd frontend
npm run lint
npm run build
npm run test:beta
```

---

## Architecture & Interview Defense Guide

### 1. Why a Cascaded Pipeline (VAD → STT → LLM → TTS) Instead of End-to-End Speech-to-Speech?

- **Modularity & Cost Control**: Separating Silero VAD, Deepgram Nova-3 STT, a Groq or Grok LLM, and ElevenLabs TTS lets each step use a specialist provider at a lower per-minute cost than monolithic speech-to-speech APIs.
- **Deterministic Tool & State Control**: Mock interviews need strict stage transitions and predictable turn-taking. LiveKit’s OpenAI-compatible `openai.LLM` plugin talks to Groq or xAI, and `GROQ_MODEL` / `GROK_MODEL` can be swapped through environment variables.
- **Research vs. Conversation Split**: Plan research needs live web search and a strict JSON schema, so it always goes through Grok 4.7 `/v1/responses`. The spoken interview can stay on Groq for latency, or switch to Grok with `LLM_PROVIDER`.

### 2. Why Stage-Scoped Agents Instead of One Giant System Prompt?

- **Smaller Context & Sharper Adherence**: A single mega-prompt that covers introduction, technical depth, system design, behavioral probing, and wrap-up often causes the model to jump ahead.
- **Dynamic Plan Mode**: `DynamicInterviewStageAgent` rebuilds instructions for the current researched stage only: round position, focus topics, sample questions, evaluation criteria, difficulty style, and résumé probes. The only transition tool on that agent is `advance_stage`.
- **Classic Fallback Isolation**: When no plan is loaded, `SelfIntroductionAgent` only has `move_to_past_experience`, and `PastExperienceAgent` only has `conclude_interview`. Handing off via `return next_agent, transition_message` swaps both the system instructions and the available toolset atomically.

### 3. How Do You Prevent Race Conditions Between LLM Function Tools and Stage Timeouts?

- **The Problem**: Each stage starts `asyncio.create_task(self._timeout_watcher(timeout))` on entry so the interview cannot stall if the LLM never calls the transition tool. If the candidate finishes early, an uncancelled timer could wake up later and trigger a duplicate transition.
- **Two-Layer Defense in `BaseInterviewStageAgent`**:
  1. **Explicit Task Cancellation**: `InterviewContext.cancel_timeout()` cancels the active `asyncio.Task` whenever a new stage starts or a tool transition occurs.
  2. **State & Timestamp Verification (`_is_timer_still_valid`)**: `_timeout_watcher` snapshots `expected_start = self.ctx.stage_start_time`. Upon waking, it verifies that the current stage still matches, `self.ctx.stage_start_time == expected_start`, and the full duration has elapsed.
- **Dynamic Runner Extra Check**: `DynamicInterviewStageAgent` also requires `(round_index, stage_index)` to be unchanged, so a stale timer cannot fire after a round or stage handoff. Dynamic timeouts come from each stage’s researched `duration_seconds`. The classic fallback still uses 60s and 90s.

### 4. Why Are Interruptions and Preemptive Generation Disabled?

- In casual voice chatbots, aggressive endpointing (~0.5s) feels snappy. In a **mock interview**, candidates frequently pause for 2–4 seconds to structure a STAR-method answer.
- Setting `EndpointingOptions(mode="fixed", min_delay=2.0, max_delay=6.0)`, `InterruptionOptions(enabled=False)`, and `preemptive_generation={"enabled": False}` prevents the interviewer from talking over a thinking candidate or generating speculative replies on half-finished thoughts.

### 5. How Does the Frontend Start a Session and Keep Secrets Off the Browser?

- **Compact JWT Metadata**: `POST /api/token` creates an `in_progress` SQLite run when a `planId` is present, then mints a five-minute LiveKit `AccessToken`. Metadata stays under 1 KiB and includes `targetRole`, `planId`, `runId`, `difficulty`, `experienceLevel`, `totalRounds`, and optional `company`. The Python worker hydrates the full plan from SQLite with `_extract_session_config()` and `_load_plan_from_db()`.
- **Research Stays on the Server**: `/api/plans` validates the form, then spawns `.venv/bin/python -m research --stdin-json`. The xAI key stays in the repository-root `.env`.
- **Fault-Isolated Credit Checks**: `GET /api/credits` queries ElevenLabs, Deepgram, and Groq in parallel on the server (`Promise.all` wrapped in `safeProvider`). Provider API keys never leave the server, and a `403 Forbidden` (for example, a Deepgram key scoped only for transcription) degrades to `"unavailable"` without blocking the interview or the other providers.

### 6. How Are Plans Cached and Scorecards Saved?

- **Cache Key**: `db.make_cache_key()` hashes normalized role, experience level, experience summary, company, and résumé text. A matching unexpired plan is reused for 14 days unless the candidate requests a refresh.
- **Shared Database**: Python `sqlite3` and Next.js `node:sqlite` apply the same `migrations/*.sql` files and store plans, résumé summaries, and runs in WAL mode.
- **Grading**: `_grade_interview_transcript()` scores from per-stage summaries plus recent `session.history` turns when available, then `db.complete_run()` writes the scorecard. If grading fails, `build_placeholder_scorecard()` still returns a deterministic fallback so the session can close.
