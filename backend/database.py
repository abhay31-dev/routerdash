"""
database.py  –  SQLite layer for RouterDash community endpoint map.
Tables:
  router_models   – one row per make/model
  endpoints       – one row per (model_id, path)
  confirmations   – one row per (endpoint_id, ip_hash) to prevent duplicate votes
"""

import sqlite3
import hashlib
import os
from contextlib import contextmanager

DB_PATH = os.environ.get("DB_PATH", "/opt/routerdash/data/routerdash.db")

SCHEMA = """
PRAGMA journal_mode=WAL;
PRAGMA foreign_keys=ON;

CREATE TABLE IF NOT EXISTS router_models (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    model         TEXT NOT NULL,
    firmware      TEXT,
    confirmed_at  TEXT,
    UNIQUE(model, firmware)
);

CREATE TABLE IF NOT EXISTS endpoints (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    model_id      INTEGER NOT NULL REFERENCES router_models(id),
    path          TEXT NOT NULL,
    label         TEXT,
    confirmations INTEGER NOT NULL DEFAULT 0,
    verified      INTEGER NOT NULL DEFAULT 0,
    created_at    TEXT DEFAULT (datetime('now')),
    updated_at    TEXT DEFAULT (datetime('now')),
    UNIQUE(model_id, path)
);

CREATE TABLE IF NOT EXISTS confirmations (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    endpoint_id   INTEGER NOT NULL REFERENCES endpoints(id),
    ip_hash       TEXT NOT NULL,
    created_at    TEXT DEFAULT (datetime('now')),
    UNIQUE(endpoint_id, ip_hash)
);

CREATE INDEX IF NOT EXISTS idx_endpoints_model ON endpoints(model_id);
CREATE INDEX IF NOT EXISTS idx_confirmations_ep ON confirmations(endpoint_id);
"""

VERIFY_THRESHOLD = 15


@contextmanager
def get_db():
    os.makedirs(os.path.dirname(DB_PATH), exist_ok=True)
    conn = sqlite3.connect(DB_PATH, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    try:
        conn.executescript(SCHEMA)
        yield conn
        conn.commit()
    except Exception:
        conn.rollback()
        raise
    finally:
        conn.close()


def hash_ip(ip: str) -> str:
    """One-way hash of IP — we never store raw IPs."""
    return hashlib.sha256(ip.encode()).hexdigest()[:32]


def get_verified_endpoints(model: str, firmware: str = None) -> list[dict]:
    """
    Return verified endpoints for a model.
    Tries exact model+firmware match first, falls back to model only.
    Returns empty list if nothing verified yet.
    """
    with get_db() as conn:
        if firmware:
            rows = conn.execute("""
                SELECT e.path, e.label, e.confirmations
                FROM endpoints e
                JOIN router_models m ON e.model_id = m.id
                WHERE m.model = ? AND m.firmware = ? AND e.verified = 1
                ORDER BY e.confirmations DESC
            """, (model, firmware)).fetchall()
            if rows:
                return [dict(r) for r in rows]

        rows = conn.execute("""
            SELECT e.path, e.label, e.confirmations
            FROM endpoints e
            JOIN router_models m ON e.model_id = m.id
            WHERE m.model = ? AND e.verified = 1
            ORDER BY e.confirmations DESC
        """, (model,)).fetchall()
        return [dict(r) for r in rows]


def get_pending_endpoints(model: str) -> list[dict]:
    """Return endpoints that exist but aren't verified yet (for reference)."""
    with get_db() as conn:
        rows = conn.execute("""
            SELECT e.path, e.label, e.confirmations
            FROM endpoints e
            JOIN router_models m ON e.model_id = m.id
            WHERE m.model = ? AND e.verified = 0
            ORDER BY e.confirmations DESC
        """, (model,)).fetchall()
        return [dict(r) for r in rows]


def submit_endpoints(model: str, firmware: str, paths: list[str], client_ip: str) -> dict:
    """
    Record a user's confirmed working endpoints.
    - Upserts model
    - Upserts each endpoint
    - Records one confirmation per (endpoint, ip_hash)
    - Marks verified when threshold reached
    Returns summary of what was recorded.
    """
    ip_hash = hash_ip(client_ip)
    newly_verified = []
    recorded = 0

    with get_db() as conn:
        # Upsert model
        conn.execute("""
            INSERT INTO router_models (model, firmware)
            VALUES (?, ?)
            ON CONFLICT(model, firmware) DO UPDATE SET firmware=excluded.firmware
        """, (model, firmware or ""))
        model_id = conn.execute(
            "SELECT id FROM router_models WHERE model=? AND firmware=?",
            (model, firmware or "")
        ).fetchone()["id"]

        for path in paths:
            # Basic path validation — must start with / and look like an API path
            if not path.startswith("/") or len(path) > 200 or " " in path:
                continue

            # Upsert endpoint
            conn.execute("""
                INSERT INTO endpoints (model_id, path)
                VALUES (?, ?)
                ON CONFLICT(model_id, path) DO NOTHING
            """, (model_id, path))

            ep = conn.execute(
                "SELECT id, confirmations, verified FROM endpoints WHERE model_id=? AND path=?",
                (model_id, path)
            ).fetchone()
            if not ep:
                continue

            ep_id = ep["id"]

            # One vote per IP per endpoint
            try:
                conn.execute(
                    "INSERT INTO confirmations (endpoint_id, ip_hash) VALUES (?, ?)",
                    (ep_id, ip_hash)
                )
                recorded += 1
                new_count = ep["confirmations"] + 1
                conn.execute(
                    "UPDATE endpoints SET confirmations=?, updated_at=datetime('now') WHERE id=?",
                    (new_count, ep_id)
                )
                # Check threshold
                if new_count >= VERIFY_THRESHOLD and not ep["verified"]:
                    conn.execute(
                        "UPDATE endpoints SET verified=1 WHERE id=?",
                        (ep_id,)
                    )
                    newly_verified.append(path)
            except sqlite3.IntegrityError:
                # Already voted for this endpoint from this IP
                pass

    return {
        "recorded": recorded,
        "newly_verified": newly_verified,
        "model": model,
        "firmware": firmware,
    }


def get_stats() -> dict:
    """Public stats for the community page."""
    with get_db() as conn:
        models    = conn.execute("SELECT COUNT(DISTINCT model) FROM router_models").fetchone()[0]
        verified  = conn.execute("SELECT COUNT(*) FROM endpoints WHERE verified=1").fetchone()[0]
        pending   = conn.execute("SELECT COUNT(*) FROM endpoints WHERE verified=0").fetchone()[0]
        total_votes = conn.execute("SELECT COUNT(*) FROM confirmations").fetchone()[0]
        top_models = conn.execute("""
            SELECT m.model, COUNT(e.id) as ep_count,
                   SUM(e.verified) as verified_count
            FROM router_models m
            JOIN endpoints e ON e.model_id = m.id
            GROUP BY m.model
            ORDER BY verified_count DESC
            LIMIT 10
        """).fetchall()
        return {
            "total_models":   models,
            "verified_paths": verified,
            "pending_paths":  pending,
            "total_votes":    total_votes,
            "top_models":     [dict(r) for r in top_models],
        }
