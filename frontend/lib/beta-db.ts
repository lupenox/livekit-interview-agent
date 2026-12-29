import 'server-only';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { resolveRepoRoot } from './db';

export type Principal = { issuer: string; subject: string; email: string };
export type Member = { id: string; admin: boolean; dbPath: string };

function privateDirectory() {
  const repo = resolveRepoRoot();
  const dir = process.env.MOCKMATE_PRIVATE_DIR?.trim() || path.join(repo, 'data', 'private-beta');
  if (!path.isAbsolute(dir)) throw new Error('Private directory must be absolute.');
  const root = fs.realpathSync(/* turbopackIgnore: true */ dir);
  const publicTree = path.join(repo, 'frontend');
  if (root === publicTree || root.startsWith(publicTree + path.sep) || (fs.statSync(/* turbopackIgnore: true */ root).mode & 0o077)) {
    throw new Error('Invalid private directory.');
  }
  return root;
}

function registry<T>(fn: (db: DatabaseSync, root: string) => T) {
  const root = privateDirectory();
  const file = path.join(root, 'access.sqlite');
  if (!fs.lstatSync(/* turbopackIgnore: true */ file).isFile()) throw new Error('Missing private registry.');
  const db = new DatabaseSync(file, { timeout: 5000 });
  try {
    db.exec('PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000;');
    return fn(db, root);
  } finally {
    db.close();
  }
}

export function activate(p: Principal) {
  return registry(db => {
    const result = db.prepare(`
      UPDATE members SET issuer=?, subject=?, claimed_at=unixepoch()
      WHERE email=? AND claimed_at IS NULL AND revoked_at IS NULL
        AND invite_until > unixepoch()
        AND NOT EXISTS (SELECT 1 FROM members WHERE issuer=? AND subject=?)
    `).run(p.issuer, p.subject, p.email, p.issuer, p.subject);
    return result.changes === 1;
  });
}

export function membership(p: Principal): Member | null {
  return registry((db, root) => {
    const row = db.prepare(`
      SELECT id, is_admin FROM members
      WHERE issuer=? AND subject=? AND email=? AND revoked_at IS NULL AND claimed_at IS NOT NULL
    `).get(p.issuer, p.subject, p.email);
    if (!row) return null;
    if (typeof row.id !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(row.id)) {
      throw new Error('Invalid private account.');
    }
    const dir = path.join(root, row.id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.realpathSync(/* turbopackIgnore: true */ dir) !== dir) throw new Error('Invalid private account directory.');
    return { id: row.id, admin: row.is_admin === 1, dbPath: path.join(dir, 'interviews.db') };
  });
}

export function takeQuota(member: Member, operation: 'research' | 'room') {
  const maxPerHour = operation === 'research' ? 6 : 12;
  return registry(db => db.prepare(`
    INSERT INTO usage(member_id, operation, hour, attempts)
    SELECT id, ?, unixepoch()/3600, 1 FROM members WHERE id=? AND revoked_at IS NULL
    ON CONFLICT(member_id, operation) DO UPDATE SET
      attempts=CASE WHEN hour=excluded.hour THEN attempts+1 ELSE 1 END, hour=excluded.hour
    WHERE hour<>excluded.hour OR attempts < ?
  `).run(operation, member.id, maxPerHour).changes === 1);
}

export function assignRoom(member: Member, room: string, identity: string,
                           planId: string | null, runId: string | null) {
  registry(db => {
    db.prepare('DELETE FROM rooms WHERE join_until < unixepoch()-7200').run();
    const result = db.prepare(`
      INSERT INTO rooms(room, participant, plan_id, run_id, member_id, join_until)
      SELECT ?, ?, ?, ?, id, unixepoch()+300 FROM members
      WHERE id=? AND revoked_at IS NULL AND claimed_at IS NOT NULL
    `).run(room, identity, planId, runId, member.id);
    if (result.changes !== 1) throw new Error('Room unavailable.');
  });
}
