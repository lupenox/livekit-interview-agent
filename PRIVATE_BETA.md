# MockMate private beta

This branch adds an invitation gate to the web application. No Auth0 tenant, real credentials, invitations, DNS or deployment are included. Anyone may see the welcome page and create an Auth0 account. Only an approved, verified account can use MockMate. For an unlisted preview, keep the host private until the checks below pass.

## First sign-in

1. Create a dedicated **Regular Web Application** in Auth0. Use Universal Login and a trusted Auth0 database connection with email verification. Disable other connections unless you trust how they verify email. Require MFA for administrators. Keep the tenant and keys for development and production separate.
2. In the Auth0 application settings, use the exact addresses below. Choose the production hostname you actually control. The example is a placeholder. Avoid wildcard callbacks.
3. Populate the fields from `frontend/.env.example` in the server's private environment or your local `frontend/.env.local`. Use the bare hostname for `AUTH0_DOMAIN`. Set `AUTH0_CLIENT_ID` and `AUTH0_CLIENT_SECRET` from the Auth0 application. Generate a new `AUTH0_SECRET` with `openssl rand -hex 32` and store it directly in the secret manager. Set `APP_BASE_URL` to the origin without a trailing slash. Never expose these secrets in chat, logs, client bundles or Git. Use a new secret if changing tenants.
4. Install the dependencies in the README, including the root `.venv` and frontend `npm ci`. Run the CLI below once for your own address. This also initializes the private directory and registry.
5. Run the frontend and the voice worker. Open the site and choose **Create account**. Use the approved email address. Confirm the verification email, then sign out and back in to refresh the session. Choose **Activate invitation**. Later visits use **Sign in**.

| Setting | Local | Planned production (`mockmate.lupenox.dev`) |
| --- | --- | --- |
| APP_BASE_URL | `http://localhost:3000` | `https://mockmate.lupenox.dev` |
| Allowed Callback URLs | `http://localhost:3000/auth/callback` | `https://mockmate.lupenox.dev/auth/callback` |
| Allowed Logout URLs | `http://localhost:3000` | `https://mockmate.lupenox.dev` |
| Allowed Web Origins | `http://localhost:3000` | `https://mockmate.lupenox.dev` |

## Admit or remove a tester

Run these commands at the repository root as the application service user on the private host. Replace the example addresses. The CLI changes only the local access registry. It never sends email. Send the ordinary site URL directly to the person you approved. There is no shared beta password or reusable invitation link.

```bash
# Approve your own account with access to the provider balance panel.
.venv/bin/python beta_access.py invite owner@example.com --admin

# Approve a tester for 48 hours. An activated account stays active until revoked.
.venv/bin/python beta_access.py invite tester@example.com

# End a pending invitation or block a member.
.venv/bin/python beta_access.py revoke tester@example.com

# Restore only a previously activated, revoked identity.
.venv/bin/python beta_access.py restore tester@example.com
```

Reissue an unclaimed invitation with `invite`. Claiming it binds the registry row to the configured issuer and the exact Auth0 subject. Another login with the same email cannot reclaim it. A changed email requires operator review. Use the local revoke command when closing access, even if you also disable a user in Auth0. New API checks deny access immediately. In-flight work and data already displayed can remain. The worker checks at ten-second intervals and requests shutdown after revocation or a two-hour limit. Revocation does not erase history. The admin flag grants provider balances only.

## Storage and deployment boundary

- Use **one trusted Linux host** with a private, persistent local volume for Next.js, the research subprocess, and the LiveKit worker. Run them as the same dedicated OS user. Use Node 24 LTS and Python 3.11 or later. Run `npm run build` and `npm start` from `frontend/`, and `.venv/bin/python agent.py start` at the repository root for production. Keep development servers and the worker off the public internet. The existing start script is for development.
- Set `MOCKMATE_PRIVATE_DIR` to the same absolute directory in both processes, outside the web root. Use a new directory with mode 0700 and a private umask such as 077. The development default is `data/private-beta`. The registry file is `access.sqlite`. Each member gets a separate SQLite database in a server-generated UUID directory. Client input cannot select a directory. The research subprocess uses that database and omits the stage snapshot.
- A persistent filesystem is essential. A static portfolio site can link to the app. An ephemeral or replicated serverless filesystem cannot serve as this shared backend. For multiple hosts, migrate the registry and member data to a managed database with enforced row-level policies and non-owner runtime roles before scaling.
- The old `data/interviews.db` and `data/stage-data.json` stay offline and untouched. No member inherits them. If you later migrate old data, back it up and establish ownership before copying records. The 14-day cache lifetime affects reuse, not deletion.
- Isolated SQLite files do not add encryption or protect against a compromised server. Use encrypted disks and backups, restricted operator access and a tested restore process. Keep storage, database sidecars, logs, secrets and backups out of static directories, build artifacts and version control. Decide on retention, deletion and a privacy notice before collecting real résumés.
- Terminate HTTPS at a trusted proxy. Do not cache personalized pages, auth routes or APIs. Preserve the exact origin. Reject oversized uploads before buffering and rate-limit by network source. Configure provider spending limits. The built-in hourly limits are six research submissions (including cache hits) and twelve room starts per member. These limits are per UTC clock hour, not a billing guarantee.
- Use a dedicated LiveKit project. Run only this version of the worker there. A five-minute join token grants microphone publication and subscription for a single room. Server-side assignments separately bind the room, participant and plan/run pair. The app disables SDK session recording. Audio and submitted text still reach the configured voice, speech and model services. Review their retention settings. Avoid sensitive data during testing.

## Verification

Use a disposable environment without production credentials. The local tests use synthetic sessions from the Auth0 SDK, a loopback Next.js process, temporary SQLite files and test providers. They do not complete an external Auth0 callback or live microphone interview.

```bash
.venv/bin/python -m unittest discover -s tests
cd frontend
npm ci
npm run lint
npm run build
npm run test:beta
npm audit --omit=dev
```

Before going live, use two disposable addresses and a third uninvited account in separate browsers. Confirm verification, activation, logout, re-login, privacy of both saved histories, and revocation. Start and complete a real short voice interview and confirm only its owner sees the resulting scorecard. Check classic mode, reconnection and provider limits. Restart both processes and verify the correct history survives.

## Hosting preparation (`mockmate.lupenox.dev`)

MockMate is prepared for single-host private beta hosting at **`https://mockmate.lupenox.dev`** (not yet deployed). Before pointing DNS or opening traffic:

1. **Dedicated Linux host & private storage:**
   - Provision one Linux host with a persistent volume (e.g., `/var/lib/mockmate/private-beta`, owned by a dedicated `mockmate` OS user with `chmod 0700` and `umask 077`).
   - Set `MOCKMATE_PRIVATE_DIR=/var/lib/mockmate/private-beta` identically in both the Next.js service and the Python worker service.
2. **Auth0 production tenant:**
   - Create a dedicated production Regular Web Application (separate from local dev), enable Universal Login + database email verification, require MFA for admins, and configure the exact `https://mockmate.lupenox.dev` URLs in the table above (no wildcards).
   - Generate a fresh 64-hex `AUTH0_SECRET` via `openssl rand -hex 32` directly in the host secret manager.
3. **Environment variables:**
   - **Next.js (`frontend` service env / `frontend/.env.local`):** `AUTH0_DOMAIN`, `AUTH0_CLIENT_ID`, `AUTH0_CLIENT_SECRET`, `AUTH0_SECRET`, `APP_BASE_URL=https://mockmate.lupenox.dev`, `MOCKMATE_PRIVATE_DIR`, `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `ELEVENLABS_API_KEY`, `DEEPGRAM_API_KEY`, `GROQ_API_KEY` (and optional `XAI_API_KEY`, `GEMINI_API_KEY`, `LLM_PROVIDER`, `GROQ_MODEL`, `GROK_MODEL`, `GEMINI_MODEL`).
   - **Python worker & research subprocess (root `.env` / worker service env):** `MOCKMATE_PRIVATE_DIR`, `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`, `DEEPGRAM_API_KEY`, `ELEVENLABS_API_KEY`, `XAI_API_KEY` (required for plan research and Grok voice), `GROQ_API_KEY` (default voice provider), and optional `GEMINI_API_KEY` (required when selecting Gemini 4 Neon/Carbon/Helium in the UI).
4. **Two long-running services on the same host (under `mockmate` user):**
   - Frontend: `cd frontend && npm ci && npm run build && npm start` (bound to `127.0.0.1:3000` behind TLS reverse proxy).
   - Worker: `.venv/bin/python agent.py start` at repository root (after `.venv/bin/python -m livekit.agents download-files`).
5. **Reverse proxy (Caddy/Nginx):**
   - Terminate TLS for `mockmate.lupenox.dev`, forward `Host`/`X-Forwarded-Proto` cleanly without caching `/`, `/auth/*`, or `/api/*`, enforce request body size limits (<= 15 MiB on `/api/plans`, <= 5 MiB on `/api/history/import`), and apply IP rate limiting.
6. **Initialize owner invite & smoke-test privately:**
   - Run `.venv/bin/python beta_access.py invite <your-email> --admin` as the `mockmate` service user before inviting testers.
   - Verify sign-up, email verification, activation, model switching (Groq/Grok/Gemini), live stage progress bar, verbatim transcript + category scorecard, Drill Weakest Area, Stats export/import, Leaderboard isolation, and revocation using two disposable test accounts before opening to beta testers.

## When merging new features

Keep `frontend/app/page.tsx` as the server gate and merge planner changes into `frontend/app/interview-app.tsx`. Call `requireMember(request)` inside every new private route. Pass the returned member to database helpers. Keep transcript views, drills, imports, exports, stats, personal bests, history and cache per member. A display alias never authorizes a request. Never send the member object or private path to the browser. Validate imported data, allocate new IDs and disregard any supplied ownership or file locations. Keep credit details admin-only. Extend the two-user tests for every new route and worker write.

For reference, see the [Auth0 Next.js quickstart](https://auth0.com/docs/quickstart/webapp/nextjs), [Next.js authentication guide](https://nextjs.org/docs/app/guides/authentication), [OWASP multi-tenant guidance](https://cheatsheetseries.owasp.org/cheatsheets/Multi_Tenant_Security_Cheat_Sheet.html) and [LiveKit access grants](https://docs.livekit.io/frontends/reference/tokens-grants/).
