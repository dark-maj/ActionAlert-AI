import re
from contextlib import contextmanager

from src import storage


class FakePostgres:
    """Mimics the Postgres rule that one failed statement aborts the whole transaction."""

    def __init__(self, columns):
        self.columns = set(columns)
        self.aborted = False

    def execute(self, sql, params=None):
        if self.aborted:
            raise RuntimeError("current transaction is aborted")
        m = re.match(r"ALTER TABLE emails ADD COLUMN (IF NOT EXISTS )?(\w+)", sql.strip())
        if m:
            if m.group(2) in self.columns and not m.group(1):
                self.aborted = True
                raise RuntimeError("column already exists")
            self.columns.add(m.group(2))


def test_init_db_restarts_on_postgres_when_columns_exist(monkeypatch):
    db = FakePostgres({"id", "subject"})

    @contextmanager
    def fake_connect():
        db.aborted = False
        yield db

    monkeypatch.setenv("DATABASE_URL", "postgresql://fake")
    monkeypatch.setattr(storage, "connect", fake_connect)
    storage.init_db()  # first start adds the columns
    storage.init_db()  # later starts must not fail
    assert {"category", "status"} <= db.columns


def test_init_db_upgrades_old_sqlite_and_restarts(tmp_path, monkeypatch):
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.setenv("DB_PATH", str(tmp_path / "old.db"))
    with storage.connect() as conn:
        conn.execute("CREATE TABLE emails(id TEXT PRIMARY KEY, label TEXT, classified_at TEXT)")
    storage.init_db()
    storage.init_db()
    with storage.connect() as conn:
        cols = {row["name"] for row in conn.execute("PRAGMA table_info(emails)")}
    assert {"category", "status"} <= cols
