// Local integration only. Auth0's official test helper supplies synthetic SDK sessions.
// Starts its own production build on loopback and creates a new temporary registry.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { generateSessionCookie } from '@auth0/nextjs-auth0/testing';

test('private beta with two isolated accounts', { timeout: 75000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'mockmate-test-'));
  const repo = resolve('..');
  const python = join(repo, '.venv', 'bin', 'python');
  const socket = createServer();
  socket.listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const origin = 'http://127.0.0.1:' + port;
  const secret = randomBytes(32).toString('hex');
  const env = {
    PATH: process.env.PATH, HOME: process.env.HOME, NODE_ENV: 'production',
    NEXT_TELEMETRY_DISABLED: '1', APP_BASE_URL: origin,
    AUTH0_DOMAIN: 'mockmate-test.invalid', AUTH0_CLIENT_ID: 'test-only',
    AUTH0_CLIENT_SECRET: 'test-only', AUTH0_SECRET: secret,
    MOCKMATE_PRIVATE_DIR: dir, LIVEKIT_API_KEY: 'test-only',
    LIVEKIT_API_SECRET: randomBytes(32).toString('hex'),
    LIVEKIT_URL: 'wss://local-test.invalid', XAI_API_KEY: 'local-test-only',
    GROQ_API_KEY: 'local-test-only', MOCKMATE_DISABLE_ROOT_DOTENV: '1',
    INTERVIEW_DB_PATH: join(dir, 'legacy.db'),
  };
  const py = (...args) => execFileSync(python, args, { cwd: repo, env, encoding: 'utf8' });
  for (const name of ['alice', 'bob', 'expired']) py('beta_access.py', 'invite', name + '@example.invalid');
  const registry = new DatabaseSync(join(dir, 'access.sqlite'));
  const server = spawn(process.execPath,
    ['node_modules/next/dist/bin/next', 'start', '-H', '127.0.0.1', '-p', String(port)],
    { env, stdio: ['ignore', 'ignore', 'inherit'] });
  t.after(async () => {
    registry.close();
    if (server.exitCode === null && server.signalCode === null) {
      const done = once(server, 'exit');
      server.kill();
      await done;
    }
    rmSync(dir, { recursive: true, force: true });
  });
  for (let wait = 0; wait < 100; wait++) {
    if (server.exitCode !== null) throw Error('Beta server did not start.');
    try { await fetch(origin); break; } catch { await delay(100); }
  }

  async function user(name, verified = true, subject = name) {
    const value = await generateSessionCookie({
      user: { sub: 'auth0|' + subject, email: name + '@example.invalid', email_verified: verified },
    }, { secret });
    return 'mockmateLocal=' + value;
  }

  async function call(path, cookie, expected, data, site = origin, methodOverride) {
    const headers = { origin: site };
    if (cookie) headers.cookie = cookie;
    if (data !== undefined) headers['content-type'] = 'application/json';
    const result = await fetch(origin + path, {
      headers, redirect: 'manual',
      method: methodOverride ?? (data === undefined ? 'GET' : 'POST'),
      body: data === undefined ? undefined : JSON.stringify(data),
    });
    assert.equal(result.status, expected, path + ' returned ' + result.status);
    return result;
  }

  const alice = await user('alice');
  const bob = await user('bob');
  const outsider = await user('other');
  const activate = '/api/beta/activate';
  const plans = '/api/plans';
  const runs = '/api/runs';
  const token = '/api/token';
  const key = name => registry.prepare('SELECT id FROM members WHERE email=?')
    .get(name + '@example.invalid').id;

  await t.test('welcome screen and access checks precede application work', async () => {
    const page = await (await call('/', null, 200)).text();
    assert.match(page, /\/auth\/login\?screen_hint=signup/);
    assert.doesNotMatch(page, /Build your interview plan/);
    for (const path of [plans, runs, '/api/credits', '/api/providers', '/api/stats', '/api/history/export', '/api/leaderboard', '/api/settings']) {
      await call(path, null, 401);
      await call(path, outsider, 403);
    }
    for (const path of [plans, token, activate, '/api/history/import']) await call(path, null, 401, {});
    for (const path of [plans, token, '/api/history/import']) await call(path, outsider, 403, {});
    await call('/api/settings', null, 401, { displayAlias: 'Anon' }, origin, 'PATCH');
    await call('/api/settings', outsider, 403, { displayAlias: 'Outsider' }, origin, 'PATCH');
    await call('/auth/access-token', alice, 404);
    await call(activate, await user('alice', false), 403, {});
    await call(activate, alice, 403, {}, 'https://other.invalid');
    assert.match((await call(activate, outsider, 303, {})).headers.get('location'), /invitation=required/);
  });

  await t.test('invitations expire, bind once and cannot be reclaimed by email', async () => {
    registry.exec("UPDATE members SET invite_until=0 WHERE email='expired@example.invalid'");
    const expired = await user('expired');
    await call(activate, expired, 303, {});
    await call(plans, expired, 403);
    for (const u of [alice, bob]) {
      assert.equal((await call(activate, u, 303, {})).headers.get('location'), origin + '/');
      await call('/api/credits', u, 403);
      const result = await call(plans, u, 200);
      assert.deepEqual(await result.json(), { plans: [] });
    }
    const replacement = await user('alice', true, 'different-account');
    await call(activate, replacement, 303, {});
    await call(plans, replacement, 403);
    assert.match(await (await call('/', alice, 200)).text(), /Build your interview plan/);
    await call(plans, alice, 403, {}, 'https://other.invalid');
    await call(token, alice, 403, {}, 'https://other.invalid');
  });

  await t.test('identical research requests stay in different private caches', async () => {
    for (const [name, cookie] of [['alice', alice], ['bob', bob]]) {
      py('-c', `
import db, sys
from tests.test_models_db_research import _make_sample_plan
conn = db.connect(sys.argv[1])
db.migrate(conn)
plan = _make_sample_plan(plan_id=sys.argv[2], cache_key=db.make_cache_key("AI Engineer", "entry_level"),
                         experience_level=db.ExperienceLevel.ENTRY_LEVEL, company=None, experience_summary="")
db.save_plan(conn, plan)
conn.close()
`, join(dir, key(name), 'interviews.db'), name + '-plan');
      const r = await (await call(plans, cookie, 200, { role: 'AI Engineer' })).json();
      assert.equal(r.cached, true);
      assert.equal(r.plan.id, name + '-plan');
      assert.ok(!('stageDataPath' in r));
    }
    const result = await (await call(plans, bob, 200)).json();
    assert.deepEqual(result.plans.map(p => p.id), ['bob-plan']);
    assert.equal(existsSync(join(dir, 'legacy.db')), false);
  });

  let first;
  await t.test('API issues a short, microphone-only grant for an owned plan', async () => {
    await call(token, bob, 404, { planId: 'alice-plan' });
    await call(token, bob, 413, { targetRole: 'x'.repeat(9000) });
    first = await (await call(token, alice, 200, {
      planId: 'alice-plan',
      llmProvider: 'grok',
      llmModel: 'grok-4.6',
    })).json();
    const claims = JSON.parse(Buffer.from(first.token.split('.')[1], 'base64url').toString());
    assert.equal(claims.video.room, first.roomName);
    assert.equal(claims.video.canPublishData, false);
    assert.deepEqual(claims.video.canPublishSources, ['microphone']);
    assert.equal(claims.video.canUpdateOwnMetadata, false);
    assert.ok(claims.exp <= Math.floor(Date.now() / 1000) + 301);
    assert.ok(Buffer.byteLength(claims.metadata) < 1024);
    assert.equal(JSON.parse(claims.metadata).runId, first.runId);
    assert.equal(JSON.parse(claims.metadata).llmProvider, 'grok');
    assert.equal(JSON.parse(claims.metadata).llmModel, 'grok-4.6');
    assert.ok(!JSON.stringify(claims).includes('@example.invalid'));

    // Provider catalog checks auth, reports availability without secrets, and skips deprecated Argon
    const catalog = await (await call('/api/providers', alice, 200)).json();
    assert.equal(catalog.defaultProvider, 'groq');
    assert.ok(!JSON.stringify(catalog).includes('local-test-only'));
    const gemini = catalog.providers.find(p => p.id === 'gemini');
    assert.equal(gemini.configured, false);
    assert.deepEqual(gemini.models.map(m => m.id), ['gemini-4-neon', 'gemini-4-carbon', 'gemini-helium']);
    // Unconfigured provider & deprecated model rejected cleanly with 400
    const missingKeyResp = await (await call(token, alice, 400, {
      planId: 'alice-plan', llmProvider: 'gemini', llmModel: 'gemini-4-neon',
    })).json();
    assert.match(missingKeyResp.error, /GEMINI_API_KEY/);
    await call(token, alice, 400, { planId: 'alice-plan', llmProvider: 'grok', llmModel: 'gemini-4-argon' });

    py('-c', `
import beta_access, sys
room = beta_access.claim_room(*sys.argv[1:5])
assert room.directory.name == sys.argv[5] and room.active()
`, first.roomName, claims.sub, 'alice-plan', first.runId, key('alice'));
  });

  await t.test('a second user cannot read the run or transcript, even with the exact ID', async () => {
    py('-c', `
import db, models, sys
conn = db.connect(sys.argv[1])
db.migrate(conn)
db.complete_run(
    conn,
    sys.argv[2],
    models.InterviewScorecard(
        overall_score=88,
        readiness_score=85,
        category_scores=models.CategoryScores(
            technical_depth=90,
            ai_system_design=72,
            communication_structure=86,
            debugging_problem_solving=84,
            ownership_impact=88,
        ),
        strengths=["Clear RAG design"],
        areas_to_improve=["Latency math"],
        next_steps=["Drill p99 budgets"],
    ),
    transcript_summary="Strong intro.",
    transcript=[
        {"role": "assistant", "text": "Walk me through your project.", "timestamp": "2026-12-28T10:00:00.000Z", "round_index": 1, "stage": "self_introduction", "stage_title": "Self Introduction"},
        {"role": "user", "text": "Alice private verbatim answer.", "timestamp": "2026-12-28T10:00:10.000Z", "round_index": 1, "stage": "self_introduction", "stage_title": "Self Introduction"},
    ],
    stage_summaries=[{"round_index": 1, "stage": "self_introduction", "summary": "Strong intro."}],
    rounds_completed=1,
    rubric_version="v2",
)
conn.close()
`, join(dir, key('alice'), 'interviews.db'), first.runId);

    const detail = runs + '?runId=' + first.runId;
    const result = await (await call(detail, alice, 200)).json();
    assert.equal(result.run.plan_id, 'alice-plan');
    assert.equal(result.run.llm_provider, 'grok');
    assert.equal(result.run.llm_model, 'grok-4.6');
    assert.equal(result.run.scorecard.category_scores.ai_system_design, 72);
    assert.equal(result.run.transcript.length, 2);
    assert.equal(result.run.transcript[1].text, 'Alice private verbatim answer.');
    assert.equal(result.run.stage_summaries.length, 1);
    await call(detail, bob, 404);
    await call(runs + '?planId=alice-plan', bob, 404);
    await call(detail + '&planId=bob-plan', alice, 404);
    assert.deepEqual(await (await call(runs, bob, 200)).json(), { runs: [] });
    assert.deepEqual(await (await call(runs + '?userId=' + key('alice'), bob, 200)).json(), { runs: [] });

    // Focused drill on Alice's plan succeeds for Alice and is denied (404) for Bob
    await call(token, bob, 404, {
      planId: 'alice-plan', totalRounds: 1, focusArea: 'AI System Design — Latency math',
    });
    const drill = await (await call(token, alice, 200, {
      planId: 'alice-plan', totalRounds: 1, startRoundIndex: 1,
      focusArea: 'AI System Design — Latency math',
    })).json();
    const drillClaims = JSON.parse(Buffer.from(drill.token.split('.')[1], 'base64url').toString());
    assert.equal(drillClaims.video.canPublishData, false);
    assert.ok(Buffer.byteLength(drillClaims.metadata) < 1024);
    assert.equal(JSON.parse(drillClaims.metadata).startRoundIndex, 1);
    const drillRun = await (await call(runs + '?runId=' + drill.runId, alice, 200)).json();
    assert.equal(drillRun.run.focus_area, 'AI System Design — Latency math');
    await call(runs + '?runId=' + drill.runId, bob, 404);
  });

  await t.test('stats dashboard and history export/import stay strictly isolated per account', async () => {
    const aliceStats = await (await call('/api/stats', alice, 200)).json();
    assert.equal(aliceStats.completedSessions, 1);
    assert.equal(aliceStats.roundsCompleted, 1);
    assert.equal(aliceStats.averageOverallScore, 88);
    assert.equal(aliceStats.categoryAverages[0].key, 'ai_system_design');
    assert.equal(aliceStats.categoryAverages[0].averageScore, 72);

    const bobStats = await (await call('/api/stats', bob, 200)).json();
    assert.equal(bobStats.completedSessions, 0);
    assert.equal(bobStats.trend.length, 0);

    // Export contains only the owner's records and zero secrets/paths/emails
    const aliceExport = await (await call('/api/history/export', alice, 200)).json();
    assert.equal(aliceExport.schemaVersion, 1);
    assert.equal(aliceExport.plans.length, 1);
    assert.ok(aliceExport.runs.length >= 1);
    const serializedExport = JSON.stringify(aliceExport);
    assert.ok(!serializedExport.includes('local-test-only'));
    assert.ok(!serializedExport.includes(dir));
    assert.ok(!serializedExport.includes('@example.invalid'));

    // Cross-origin and malformed imports rejected
    await call('/api/history/import', bob, 403, aliceExport, 'https://other.invalid');
    await call('/api/history/import', bob, 400, { schemaVersion: 99, plans: [], runs: [] });

    // Importing a bundle into Bob allocates brand-new UUIDs and never exposes or mutates Alice's records
    const imported = await (await call('/api/history/import', bob, 200, {
      ...aliceExport,
      memberId: key('alice'),
      dbPath: join(dir, key('alice'), 'interviews.db'),
    })).json();
    assert.equal(imported.importedPlans, 1);
    assert.ok(imported.importedRuns >= 1);

    // Bob's imported plan/run got fresh IDs; Bob still cannot fetch Alice's original IDs
    await call(runs + '?runId=' + first.runId, bob, 404);
    const bobPlans = await (await call(plans, bob, 200)).json();
    assert.equal(bobPlans.plans.length, 2);
    assert.ok(!bobPlans.plans.some(p => p.id === 'alice-plan'));
    const bobStatsAfter = await (await call('/api/stats', bob, 200)).json();
    assert.equal(bobStatsAfter.completedSessions, 1);
  });

  await t.test('personal bests, display alias, and private leaderboard isolate users and omit transcripts', async () => {
    // Seed a 4-round grill_me gauntlet run in Alice's DB
    py('-c', `
import db, models, sys
conn = db.connect(sys.argv[1])
db.migrate(conn)
r = db.create_run(conn, 'alice-plan', models.Difficulty.GRILL_ME, run_id='alice-gauntlet', total_rounds=4)
db.complete_run(
    conn,
    r.id,
    models.InterviewScorecard(overall_score=93, readiness_score=91, strengths=['Solid scale math']),
    transcript_summary='Secret gauntlet summary.',
    transcript=[{'role': 'user', 'text': 'Ultra secret gauntlet transcript.', 'timestamp': '2026-12-28T11:00:00.000Z', 'round_index': 1, 'stage': 'self_introduction', 'stage_title': 'Intro'}],
    rounds_completed=4,
    rubric_version='v2',
)
conn.close()
`, join(dir, key('alice'), 'interviews.db'));

    // Cross-origin PATCH rejected; owner PATCH succeeds
    await call('/api/settings', alice, 403, { displayAlias: 'EvilOrigin' }, 'https://other.invalid', 'PATCH');
    const savedAlias = await (await call('/api/settings', alice, 200, { displayAlias: 'AliceWolf' }, origin, 'PATCH')).json();
    assert.equal(savedAlias.displayAlias, 'AliceWolf');

    // Bob's settings and leaderboard never see Alice's alias or 4-round gauntlet
    const bobAlias = await (await call('/api/settings', bob, 200)).json();
    assert.equal(bobAlias.displayAlias, '');

    // Separate 1-round sprints from 4-round gauntlets
    const sprints = await (await call('/api/leaderboard?period=all_time&roundBucket=sprint_1', alice, 200)).json();
    assert.equal(sprints.displayAlias, 'AliceWolf');
    assert.equal(sprints.entries.length, 1);
    assert.equal(sprints.entries[0].roundBucket, 'sprint_1');
    assert.equal(sprints.entries[0].overallScore, 88);

    const gauntlets = await (await call('/api/leaderboard?period=all_time&roundBucket=gauntlet_4', alice, 200)).json();
    assert.equal(gauntlets.entries.length, 1);
    assert.equal(gauntlets.entries[0].roundBucket, 'gauntlet_4');
    assert.equal(gauntlets.entries[0].overallScore, 93);
    assert.equal(gauntlets.personalBests.bestGrillMe.overallScore, 93);
    assert.equal(gauntlets.personalBests.bestOneRoundSprint.overallScore, 88);
    assert.equal(gauntlets.personalBests.bestFourRoundGauntlet.overallScore, 93);

    // Privacy check: leaderboard never contains transcripts, summaries, audio, or email
    const rawBoard = JSON.stringify(gauntlets);
    assert.ok(!rawBoard.includes('Ultra secret gauntlet transcript'));
    assert.ok(!rawBoard.includes('Secret gauntlet summary'));
    assert.ok(!rawBoard.includes('transcript'));
    assert.ok(!rawBoard.includes('audio'));
    assert.ok(!rawBoard.includes('@example.invalid'));

    // Bob's 4-round gauntlet board is empty and never sees AliceWolf
    const bobGauntlets = await (await call('/api/leaderboard?period=all_time&roundBucket=gauntlet_4', bob, 200)).json();
    assert.equal(bobGauntlets.entries.length, 0);
    assert.ok(!JSON.stringify(bobGauntlets).includes('AliceWolf'));
  });

  await t.test('rate limits and revocation apply to existing sessions', async () => {
    registry.prepare('UPDATE usage SET attempts=12 WHERE member_id=? AND operation=?').run(key('alice'), 'room');
    await call(token, alice, 429, {});
    await call(token, bob, 200, {});
    py('beta_access.py', 'revoke', 'alice@example.invalid');
    await call(plans, alice, 403);
    await call(runs, alice, 403);
    await call('/api/providers', alice, 403);
    await call('/api/stats', alice, 403);
    await call('/api/history/export', alice, 403);
    await call('/api/history/import', alice, 403, { schemaVersion: 1, plans: [], runs: [] });
    await call('/api/leaderboard', alice, 403);
    await call('/api/settings', alice, 403);
    await call('/api/settings', alice, 403, { displayAlias: 'Blocked' }, origin, 'PATCH');
    await call(token, alice, 403, {});
    assert.equal(registry.prepare('SELECT 1 FROM rooms WHERE room=?').get(first.roomName), undefined);
    await call(runs, bob, 200);
  });
});
