import sqlite3, json, os, uuid
from datetime import datetime, timedelta, timezone
from contextlib import contextmanager

# If DATABASE_URL is set (Render + Neon) we use Postgres, otherwise a local
# SQLite file. All SQL below is written once and works on both.

_pool = None


def use_postgres():
    return bool(os.getenv("DATABASE_URL"))


def get_db_path():
    return os.getenv("DB_PATH", "data/actionalert.db")


def _get_pool():
    # One pool per process, created on first use. Reusing connections avoids a
    # new TLS handshake to Neon for every query; check= replaces connections
    # Neon closed while the database was idle.
    global _pool
    if _pool is None:
        from psycopg.rows import dict_row
        from psycopg_pool import ConnectionPool
        _pool = ConnectionPool(
            os.getenv("DATABASE_URL"),
            min_size=1,
            max_size=5,
            kwargs={"row_factory": dict_row},
            check=ConnectionPool.check_connection,
            open=True,
        )
    return _pool


@contextmanager
def connect():
    """Yield a connection; commit on success, roll back on error."""
    if use_postgres():
        with _get_pool().connection() as conn:
            yield conn
    else:
        path = get_db_path()
        folder = os.path.dirname(path)
        if folder:
            os.makedirs(folder, exist_ok=True)
        conn = sqlite3.connect(path)
        conn.row_factory = sqlite3.Row
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            raise
        finally:
            conn.close()


def _q(sql):
    # SQLite uses ? placeholders, psycopg uses %s.
    return sql.replace("?", "%s") if use_postgres() else sql


def _ensure_column(conn, table, column, col_type):
    """Add a column if it doesn't exist yet (works on both SQLite and Postgres)."""
    if use_postgres():
        # Don't try/except here: a failed statement aborts the whole Postgres
        # transaction, so everything after it in init_db() would fail too.
        conn.execute(f"ALTER TABLE {table} ADD COLUMN IF NOT EXISTS {column} {col_type}")
        return
    existing = {row["name"] for row in conn.execute(f"PRAGMA table_info({table})")}
    if column not in existing:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {column} {col_type}")


def init_db():
    with connect() as conn:
        conn.execute("""
        CREATE TABLE IF NOT EXISTS emails(
            id            TEXT PRIMARY KEY,
            subject       TEXT,
            sender        TEXT,
            snippet       TEXT,
            label         TEXT,
            confidence    DOUBLE PRECISION,
            deadline      TEXT,
            actions       TEXT,
            category      TEXT,
            status        TEXT DEFAULT 'active',
            classified_at TEXT
        )""")
        _ensure_column(conn, "emails", "category", "TEXT")
        _ensure_column(conn, "emails", "status", "TEXT DEFAULT 'active'")
        # /history sorts by classified_at and filters by label; retention
        # cleanup also scans classified_at.
        conn.execute("CREATE INDEX IF NOT EXISTS idx_emails_classified_at ON emails(classified_at)")
        conn.execute("CREATE INDEX IF NOT EXISTS idx_emails_label ON emails(label)")

        conn.execute("""
        CREATE TABLE IF NOT EXISTS feedback(
            id              TEXT PRIMARY KEY,
            text            TEXT,
            predicted_label TEXT,
            correct_label   TEXT,
            created_at      TEXT
        )""")


def save_email(email):
    now = datetime.now(timezone.utc).isoformat()
    action_json = json.dumps(email.get("actions", []))

    # Upsert: insert a new email, or refresh the classification of one we have
    # already seen. classified_at keeps the time we first saw it.
    with connect() as conn:
        conn.execute(_q("""
            INSERT INTO emails(id, subject, sender, snippet, label, confidence, deadline, actions, category, status, classified_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(id) DO UPDATE SET
                subject    = excluded.subject,
                sender     = excluded.sender,
                snippet    = excluded.snippet,
                label      = excluded.label,
                confidence = excluded.confidence,
                deadline   = excluded.deadline,
                actions    = excluded.actions,
                category   = excluded.category
            """),
            (email["id"], email["subject"], email["from"], email["snippet"], email["label"],
             email["confidence"], email.get("deadline"), action_json, email.get("category"),
             email.get("status", "active"), now),
        )


def _row_to_dict(row):
    data = dict(row)
    data["actions"] = json.loads(data["actions"])
    return data


def get_email(email_id):
    with connect() as conn:
        row = conn.execute(_q("SELECT * FROM emails WHERE id = ?"), (email_id,)).fetchone()
    if row is None:
        return None
    return _row_to_dict(row)


def delete_email(email_id):
    """Soft-dismiss an email so /emails won't re-fetch or re-alert on it."""
    with connect() as conn:
        cur = conn.execute(
            _q("UPDATE emails SET status = 'dismissed' WHERE id = ? AND (status IS NULL OR status = 'active')"),
            (email_id,),
        )
        return cur.rowcount > 0


def delete_older_than(days):
    """Delete emails classified more than `days` ago; returns how many."""
    # classified_at is always a UTC isoformat() string, so comparing the
    # strings sorts the same way as comparing the dates.
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
    with connect() as conn:
        cur = conn.execute(_q("DELETE FROM emails WHERE classified_at < ?"), (cutoff,))
        return cur.rowcount


def delete_feedback_older_than(days):
    cutoff = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat()
    with connect() as conn:
        return conn.execute(_q("DELETE FROM feedback WHERE created_at < ?"), (cutoff,)).rowcount


def list_emails(limit=50, label=None):
    sql = "SELECT * FROM emails WHERE (status IS NULL OR status = 'active')"
    params = []
    if label:
        sql += " AND label = ?"
        params.append(label)
    sql += " ORDER BY classified_at DESC LIMIT ?"
    params.append(limit)
    with connect() as conn:
        rows = conn.execute(_q(sql), params).fetchall()
    return [_row_to_dict(row) for row in rows]


def save_feedback(text: str, predicted_label: str, correct_label: str) -> str:
    """Store a user label correction for future model retraining."""
    fid = uuid.uuid4().hex
    now = datetime.now(timezone.utc).isoformat()
    with connect() as conn:
        conn.execute(
            _q("INSERT INTO feedback(id, text, predicted_label, correct_label, created_at) VALUES (?, ?, ?, ?, ?)"),
            (fid, text, predicted_label, correct_label, now),
        )
    return fid


def list_feedback(limit: int = 100) -> list[dict]:
    with connect() as conn:
        rows = conn.execute(
            _q("SELECT * FROM feedback ORDER BY created_at DESC LIMIT ?"),
            (limit,),
        ).fetchall()
    return [dict(row) for row in rows]
