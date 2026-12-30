# MockMate frontend

Next.js frontend for the LiveKit AI mock interview agent.

## What Next.js does here

Next.js renders the MockMate UI and hosts the server routes that talk to SQLite, LiveKit, and the Python research CLI:

- Research or reuse an interview plan (`/api/plans`)
- Mint a LiveKit participant token and create an interview run (`/api/token`)
- Load scorecards and attempt history (`/api/runs`)
- Check provider credit health (`/api/credits`)

It does not replace the Python interview agent. Spoken interview control, stage transitions, and scorecard grading live in `agent.py`. Plan research lives in `research.py`. Both processes use a separate database for each beta member. Follow the [Auth0 and invitation setup](../PRIVATE_BETA.md) first.

The UI flow is:

1. Fill in name, role, experience level, optional company, experience summary, and optional résumé.
2. Click **Research & Build Interview Plan**.
3. Review the researched rounds, set difficulty and round count, then click **Start Voice Interview**.
4. After the call ends, poll the scorecard and optionally **Practice Again** from saved history.

## Setup

Python research is launched from the repository-root virtualenv, so create `.venv` and install Python dependencies before using the planner. See the root [README](../README.md) for the full stack setup.

From the repository root:

```bash
cd frontend
test -f .env.local || cp .env.example .env.local
npm install
npm run dev
```

Use Node.js 24 LTS or newer. The API routes open SQLite with Node’s built-in `node:sqlite` module.

Fill `.env.local` with the LiveKit credentials and the provider keys used by the in-interview budget monitor:

```env
LIVEKIT_URL=wss://your-project.livekit.cloud
LIVEKIT_API_KEY=your_api_key
LIVEKIT_API_SECRET=your_api_secret
ELEVENLABS_API_KEY=your_elevenlabs_api_key
DEEPGRAM_API_KEY=your_deepgram_api_key
GROQ_API_KEY=your_groq_api_key
```

All provider credentials are used only by Next.js server routes. Never prefix these secret variables with `NEXT_PUBLIC_`.

Plan research does **not** read `XAI_API_KEY` from `frontend/.env.local`. `/api/plans` spawns `<repo>/.venv/bin/python -m research --stdin-json`, and that process loads the repository-root `.env`.

Keep the Python worker running in a separate terminal from the repository root:

```bash
source .venv/bin/activate
python agent.py dev
```

Then open `http://localhost:3000`, sign in, activate your invitation, research or reopen a saved plan, and start the voice interview.

## API routes

| Route | Role |
| --- | --- |
| `GET /api/providers` | List supported spoken-interview providers/models (`Groq`, `xAI Grok 4.7/4.6`, `Gemini 4 Neon/Carbon/Helium`) and boolean server key readiness (never secrets) |
| `GET /api/plans` | List saved plans with attempt counts and best/latest scores for the signed-in member |
| `POST /api/plans` | Research a new plan, or return a 14-day cached plan. Accepts JSON or multipart form data with an optional `.pdf` / `.txt` / `.md` résumé (10 MB max). Pass `forceRefresh: true` to skip the cache. |
| `POST /api/token` | Verify plan & provider key availability, create an `in_progress` run (with selected model & optional drill focus), and return a five-minute mic-only LiveKit token (`canPublishData: false`) with compact metadata (`< 1 KiB`) |
| `GET /api/runs?runId=` | Fetch one run/scorecard (including category sub-scores and verbatim transcript) for the signed-in member |
| `GET /api/runs?planId=` | List attempts for one saved plan owned by the signed-in member |
| `GET /api/stats` | Readiness & overall trends, weakest-skill tracker, difficulty/experience breakdowns, study streak, weekly sessions, and rounds completed |
| `GET /api/history/export` | Download the signed-in member's plans, runs, and display alias as JSON (zero secrets or audio) |
| `POST /api/history/import` | Validate and import a JSON history bundle into the signed-in member's DB using fresh server-generated UUIDs |
| `GET /api/leaderboard` | Personal bests and segmented Weekly/All-Time local-first boards (1-round sprints vs. 4-round gauntlets; never audio or transcripts) |
| `GET/PATCH /api/settings` | Read or update the signed-in member's optional local display alias |
| `GET /api/credits` | Administrator-only provider quota health |

`/api/plans` requires `.venv/bin/python` at the repository root. If that interpreter is missing, research fails with a clear server error.

## API budget monitor

For administrators, the interview header includes an API budget menu that refreshes once per minute through the server-side `/api/credits` endpoint. It displays:

- ElevenLabs characters remaining in the current subscription period
- Deepgram project balance
- Groq daily-request and per-minute token headroom when Groq returns rate-limit headers

The indicator turns amber when percentage-based capacity drops below 25% and red below 10%. Deepgram uses configurable amount thresholds:

```env
DEEPGRAM_LOW_BALANCE=5
DEEPGRAM_CRITICAL_BALANCE=1
```

Set `DEEPGRAM_PROJECT_ID` when the API key has access to multiple projects and the first returned project is not the one used by the agent.

The credits route currently reports Groq rate-limit headroom. It does not query xAI usage, even when the spoken interview is running on Grok.

## Validation

```bash
npm run lint
npm run build
npm run test:beta
```

## Architecture

```text
Browser / Next.js UI
        ↓
/api/plans  →  .venv Python research CLI  →  Grok 4.7 web search  →  SQLite plan cache
/api/token  →  SQLite interview run  →  LiveKit JWT with compact metadata
        ↓
Temporary LiveKit room
        ↓
Python LiveKit interview agent
        ↓
Deepgram STT → Groq or Grok LLM → ElevenLabs TTS
        ↓
Scorecard persisted to SQLite  →  /api/runs  →  post-interview UI
```

## Production note

All interview routes check active beta membership. Keep the Next.js server, research subprocess and voice worker on one host with private persistent storage. Read [the deployment checklist](../PRIVATE_BETA.md) before opening access.
