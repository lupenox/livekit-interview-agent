# MockMate frontend

Next.js frontend for the LiveKit AI mock interview agent.

## What Next.js does here

Next.js renders the MockMate UI and hosts the server routes that talk to SQLite, LiveKit, and the Python research CLI:

- Research or reuse an interview plan (`/api/plans`)
- Mint a LiveKit participant token and create an interview run (`/api/token`)
- Load scorecards and attempt history (`/api/runs`)
- Check provider credit health (`/api/credits`)

It does not replace the Python interview agent. Spoken interview control, stage transitions, and scorecard grading live in `agent.py`. Plan research lives in `research.py`. Both processes share `data/interviews.db` with this app through `frontend/lib/db.ts`.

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
cp .env.example .env.local
npm install
npm run dev
```

Use Node.js 22 or newer. The API routes open SQLite with Node’s built-in `node:sqlite` module.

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

Then open `http://localhost:3000`, research or reopen a saved plan, and start the voice interview.

## API routes

| Route | Role |
| --- | --- |
| `GET /api/plans` | List saved plans with attempt counts and best/latest scores |
| `POST /api/plans` | Research a new plan, or return a 14-day cached plan. Accepts JSON or multipart form data with an optional `.pdf` / `.txt` / `.md` résumé (10 MB max). Pass `forceRefresh: true` to skip the cache. |
| `POST /api/token` | Verify the plan, create an `in_progress` run, and return a 90-minute LiveKit token with compact metadata (`planId`, `runId`, role, difficulty, experience level, rounds, company) |
| `GET /api/runs?runId=` | Fetch one run/scorecard. The post-interview screen polls this until grading finishes. |
| `GET /api/runs?planId=` | List attempts for one saved plan |
| `GET /api/credits` | Server-side ElevenLabs, Deepgram, and Groq quota health |

`/api/plans` requires `.venv/bin/python` at the repository root. If that interpreter is missing, research fails with a clear server error.

## API budget monitor

The interview header includes an API budget menu that refreshes once per minute through the server-side `/api/credits` endpoint. It displays:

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

The token and plan routes are suitable for local development and portfolio demos. Add authentication and rate limiting before exposing them as a public service. `/api/plans` shells out to a local Python process and writes to a local SQLite file, so it is not a multi-tenant production planner as currently built. The credits route does not expose secret keys, but it does expose account usage information and should also be protected for a public deployment.
