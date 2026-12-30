"""Offline invitations and one-use room assignments for a single-host MockMate beta."""

from __future__ import annotations

import argparse
from contextlib import closing
from dataclasses import dataclass
import os
from pathlib import Path
import re
import sqlite3
import time
import uuid

ROOT = Path(__file__).resolve().parent


def private_dir() -> Path:
    raw = os.getenv("MOCKMATE_PRIVATE_DIR", "").strip()
    base = Path(raw) if raw else ROOT / "data" / "private-beta"
    if not base.is_absolute() or base.resolve().is_relative_to(ROOT / "frontend"):
        raise ValueError("Use an absolute private storage directory outside frontend.")
    return base.resolve()


def registry(*, initialize: bool = False) -> sqlite3.Connection:
    directory = private_dir()
    if initialize:
        directory.mkdir(parents=True, mode=0o700, exist_ok=True)
    if directory.stat().st_mode & 0o077:
        raise PermissionError("Beta directory must be private (mode 0700).")
    db_path = directory / "access.sqlite"
    conn = sqlite3.connect(db_path.as_uri() + ("?mode=rwc" if initialize else "?mode=rw"),
                           uri=True, timeout=5)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys=ON")
    if initialize:
        conn.executescript((ROOT / "beta" / "001_access.sql").read_text())
    return conn


def set_access(action: str, email: str, admin: bool = False) -> None:
    email = email.strip().lower()
    if len(email) > 254 or not email.isascii() or not re.fullmatch(r"[^@\s]+@[^@\s]+", email):
        raise ValueError("Enter one complete email address.")
    now = int(time.time())
    with closing(registry(initialize=True)) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        member = conn.execute("SELECT * FROM members WHERE email=?", (email,)).fetchone()
        if action == "invite":
            if member and member["claimed_at"] is not None:
                raise ValueError("Account already bound. Use restore for a revoked member.")
            if member:
                conn.execute("UPDATE members SET invite_until=?, revoked_at=NULL, is_admin=? "
                             "WHERE email=?", (now + 48 * 3600, int(admin), email))
            else:
                conn.execute("INSERT INTO members(id,email,invite_until,is_admin) VALUES(?,?,?,?)",
                             (str(uuid.uuid4()), email, now + 48 * 3600, int(admin)))
        elif action == "revoke" and member:
            conn.execute("UPDATE members SET revoked_at=? WHERE id=?", (now, member["id"]))
            conn.execute("DELETE FROM rooms WHERE member_id=?", (member["id"],))
        elif action == "restore" and member and member["claimed_at"] and member["revoked_at"]:
            conn.execute("UPDATE members SET revoked_at=NULL WHERE id=?", (member["id"],))
        else:
            raise ValueError("No matching member in the requested state.")


@dataclass(frozen=True)
class Assignment:
    directory: Path
    room: str
    participant: str
    plan_id: str | None
    run_id: str | None

    @property
    def db_path(self) -> Path:
        return self.directory / "interviews.db"

    def active(self) -> bool:
        with closing(registry()) as conn:
            return conn.execute(
                """SELECT 1 FROM rooms r JOIN members m ON m.id=r.member_id
                   WHERE r.room=? AND r.participant=? AND r.member_id=?
                   AND m.revoked_at IS NULL AND r.claimed_at IS NOT NULL
                   AND r.claimed_at+7200 > unixepoch()""",
                (self.room, self.participant, self.directory.name),
            ).fetchone() is not None


def claim_room(room: str, participant: str, plan_id: str | None, run_id: str | None) -> Assignment:
    """Resolve an opaque LiveKit identity on the server. Metadata never selects a file."""
    if not room or not participant:
        raise PermissionError("Missing room assignment.")
    with closing(registry()) as conn, conn:
        conn.execute("BEGIN IMMEDIATE")
        row = conn.execute(
            """SELECT r.member_id FROM rooms r JOIN members m ON m.id=r.member_id
               WHERE r.room=? AND r.participant=? AND r.plan_id IS ? AND r.run_id IS ?
               AND r.claimed_at IS NULL AND r.join_until > unixepoch()
               AND m.claimed_at IS NOT NULL AND m.revoked_at IS NULL""",
            (room, participant, plan_id, run_id),
        ).fetchone()
        if row is None:
            raise PermissionError("No active room assignment.")
        identifier = str(uuid.UUID(row["member_id"]))
        directory = private_dir() / identifier
        if directory.is_symlink() or identifier != row["member_id"]:
            raise PermissionError("Invalid member directory.")
        assignment = Assignment(directory, room, participant, plan_id, run_id)
        if plan_id:
            with closing(sqlite3.connect(assignment.db_path.as_uri() + "?mode=ro", uri=True)) as db:
                valid = db.execute(
                    """SELECT 1 FROM interview_runs r JOIN interview_plans p ON p.id=r.plan_id
                       WHERE r.id=? AND p.id=? AND r.status='in_progress'""",
                    (run_id, plan_id),
                ).fetchone()
                if not valid:
                    raise PermissionError("No matching interview.")
        conn.execute("UPDATE rooms SET claimed_at=unixepoch() WHERE room=?", (room,))
        return assignment


if __name__ == "__main__":
    from dotenv import load_dotenv
    load_dotenv(ROOT / ".env")
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["invite", "revoke", "restore"])
    parser.add_argument("email", help="Email of one tester, registered or new")
    parser.add_argument("--admin", action="store_true", help="Allow the invitee to view provider balances")
    args = parser.parse_args()
    if args.admin and args.action != "invite":
        parser.error("--admin only applies to new or pending invitations.")
    try:
        set_access(args.action, args.email, args.admin)
    except ValueError as error:
        parser.error(str(error))
    if args.action == "invite":
        print("Approved for 48 hours. Share the ordinary app URL privately. No email was sent.")
    else:
        print("Access updated.")
