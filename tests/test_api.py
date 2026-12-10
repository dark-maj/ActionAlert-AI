from datetime import datetime, timedelta, timezone
from fastapi.testclient import TestClient
import pytest

import src.main as main_mod
from src import storage


@pytest.fixture()
def client(tmp_path, monkeypatch):
    db_file = tmp_path / "test.db"
    monkeypatch.setenv("DB_PATH", str(db_file))
    monkeypatch.delenv("DATABASE_URL", raising=False)
    monkeypatch.delenv("APP_PASSWORD", raising=False)
    monkeypatch.setenv("TIMEZONE", "UTC")
    main_mod._classify_hits.clear()
    main_mod._fast_hits.clear()
    main_mod._gemini_day.update(date=None, count=0)
    storage.init_db()
    with TestClient(main_mod.app) as c:
        yield c


def test_health_get_and_head(client):
    assert client.get("/health").status_code == 200
    assert client.get("/health").json() == {"Status": "ok"}
    assert client.head("/health").status_code == 200


def test_classify_quick_and_batch(client):
    r_quick = client.post(
        "/classify/quick",
        json={"subject": "Urgent server down", "body": "Please fix immediately before 5 PM today"},
    )
    assert r_quick.status_code == 200
    data = r_quick.json()
    assert data["label"] == "urgent"
    assert 0.0 <= data["confidence"] <= 1.0

    r_batch = client.post(
        "/classify/batch",
        json={
            "items": [
                {"subject": "Domain expiring", "body": "Renew immediately to avoid downtime"},
                {"subject": "Weekly digest", "body": "Here is your weekly newsletter update"},
            ]
        },
    )
    assert r_batch.status_code == 200
    results = r_batch.json()["results"]
    assert len(results) == 2
    assert results[0]["label"] == "urgent"


def test_extract_passes_date_and_byok_header(client, monkeypatch):
    captured = {}

    def fake_extract(text, email_date=None, api_key=None):
        captured["email_date"] = email_date
        captured["api_key"] = api_key
        return {"deadline": "2026-12-10T17:00:00Z", "actions": ["Renew domain"], "category": "domain_expiry"}

    monkeypatch.setattr(main_mod, "extract", fake_extract)

    res = client.post(
        "/extract",
        json={"subject": "Domain expiring", "body": "Renew tomorrow", "date": "Wed, 9 Dec 2026 10:00:00 +0000"},
        headers={"X-Gemini-Api-Key": "user-key-123"},
    )
    assert res.status_code == 200
    assert res.json()["category"] == "domain_expiry"
    assert captured["email_date"] == "Wed, 9 Dec 2026 10:00:00 +0000"
    assert captured["api_key"] == "user-key-123"


def test_emails_deduplication_and_soft_dismiss(client, monkeypatch):
    monkeypatch.setenv("APP_PASSWORD", "secret123")
    monkeypatch.setattr(main_mod, "get_service", lambda: object())

    soon = (datetime.now(timezone.utc) + timedelta(hours=3)).isoformat()
    sample_emails = [
        {
            "id": "msg-1",
            "subject": "Server down",
            "from": "ops@example.com",
            "date": "Wed, 9 Dec 2026 10:00:00 +0000",
            "snippet": "Fix immediately",
            "body": "Production server is down please fix immediately",
        }
    ]
    monkeypatch.setattr(main_mod, "list_recent_emails", lambda svc, n=10: sample_emails)

    extract_calls = []
    alerts = []

    def fake_extract(text, email_date=None, api_key=None):
        extract_calls.append(text)
        return {"deadline": soon, "actions": ["Restart server"], "category": "other"}

    monkeypatch.setattr(main_mod, "extract", fake_extract)
    monkeypatch.setattr(main_mod, "send_alert", lambda msg: alerts.append(msg))

    # Auth required
    assert client.get("/emails").status_code == 401

    # First fetch classifies, extracts, saves, and alerts once
    r1 = client.get("/emails", headers={"X-App-Password": "secret123"})
    assert r1.status_code == 200
    assert len(extract_calls) == 1
    assert len(alerts) == 1

    # Second fetch hits DB cache and does NOT re-call Gemini or Telegram
    r2 = client.get("/emails", headers={"X-App-Password": "secret123"})
    assert r2.status_code == 200
    assert len(extract_calls) == 1
    assert len(alerts) == 1

    # Soft-dismiss hides from /history, and subsequent /emails still skips it
    d = client.delete("/history/msg-1", headers={"X-App-Password": "secret123"})
    assert d.status_code == 200
    hist = client.get("/history", headers={"X-App-Password": "secret123"}).json()["emails"]
    assert hist == []

    client.get("/emails", headers={"X-App-Password": "secret123"})
    assert len(extract_calls) == 1


def test_feedback_endpoint(client, monkeypatch):
    monkeypatch.setenv("APP_PASSWORD", "secret123")
    res = client.post(
        "/feedback",
        json={"text": "Domain expires tomorrow", "predicted_label": "not_urgent", "correct_label": "urgent"},
    )
    assert res.status_code == 200
    assert res.json()["saved"] is True

    fb = client.get("/feedback", headers={"X-App-Password": "secret123"})
    assert fb.status_code == 200
    assert len(fb.json()["feedback"]) == 1
    assert fb.json()["feedback"][0]["correct_label"] == "urgent"


def test_hours_until_deadline_rejects_past_deadlines(monkeypatch):
    monkeypatch.setenv("TIMEZONE", "UTC")
    past = (datetime.now(timezone.utc) - timedelta(hours=2)).isoformat()
    future = (datetime.now(timezone.utc) + timedelta(hours=5)).isoformat()

    past_hours = main_mod._hours_until_deadline(past)
    future_hours = main_mod._hours_until_deadline(future)
    assert past_hours is not None and past_hours < 0
    assert future_hours is not None and 0 <= future_hours <= 24


def test_inbox_checks_do_not_use_up_the_gemini_limit(client, monkeypatch):
    monkeypatch.setattr(main_mod, "extract", lambda *a, **k: {"deadline": None, "actions": [], "category": None})
    body = {"subject": "Hi", "body": "Pay today"}
    for _ in range(main_mod.CLASSIFY_LIMIT + 5):
        assert client.post("/classify/quick", json=body).status_code == 200
    for _ in range(main_mod.CLASSIFY_LIMIT):
        assert client.post("/extract", json=body).status_code == 200
    assert client.post("/extract", json=body).status_code == 429


def test_daily_gemini_cap_spares_people_using_their_own_key(client, monkeypatch):
    monkeypatch.setenv("GEMINI_DAILY_LIMIT", "1")
    monkeypatch.setattr(main_mod, "extract", lambda *a, **k: {"deadline": None, "actions": [], "category": None})
    body = {"subject": "Hi", "body": "Pay today"}
    assert client.post("/extract", json=body).status_code == 200
    assert client.post("/extract", json=body).status_code == 429
    assert client.post("/extract", json=body, headers={"X-Gemini-Api-Key": "mine"}).status_code == 200


def test_oversized_email_is_rejected_and_headers_are_set(client):
    res = client.post("/classify/quick", json={"subject": "", "body": "x" * 20001})
    assert res.status_code == 422
    assert res.headers["X-Frame-Options"] == "DENY"


def test_old_feedback_expires(client):
    storage.save_feedback("old email text", "urgent", "not_urgent")
    old = (datetime.now(timezone.utc) - timedelta(days=91)).isoformat()
    with storage.connect() as conn:
        conn.execute("UPDATE feedback SET created_at = ?", (old,))
    storage.save_feedback("new email text", "urgent", "not_urgent")
    main_mod.cleanup_old_emails()
    assert [f["text"] for f in storage.list_feedback()] == ["new email text"]


FOOTER = (
    " You are receiving this email because you have an account with us. Visit our help center for"
    " articles and guides. Follow us for news and updates. Manage your preferences or unsubscribe."
    " Privacy policy. Copyright 2026 All rights reserved."
)


def test_demo_finds_urgent_emails_despite_footers(client, monkeypatch):
    monkeypatch.setattr(main_mod, "extract", lambda *a, **k: {"deadline": None, "actions": [], "category": None})
    bill = "Your electricity bill is due tomorrow at 5 PM. Please pay today to avoid disconnection."
    buried = (
        "Hello, your credit card statement is ready to view online in your account at any time."
        " Payment is due tomorrow. Pay immediately to avoid a late fee."
    )
    cases = [
        ("Electricity bill overdue", bill, "urgent"),
        ("Your monthly statement", buried, "urgent"),
        ("Weekly newsletter", "Here are the top stories this week and articles to read.", "not_urgent"),
    ]
    for subject, body, expected in cases:
        res = client.post("/classify", json={"subject": subject, "body": body + FOOTER * 3})
        assert res.json()["label"] == expected, subject
        assert 0.5 <= res.json()["confidence"] <= 1


def test_dashboard_corrects_saved_emails_once_but_not_dismissed_ones(client, monkeypatch):
    body = "Your electricity bill is due tomorrow at 5 PM. Please pay today to avoid disconnection." + FOOTER
    emails = [
        {"id": i, "subject": "Electricity bill overdue", "from": "a@b.c", "date": "", "snippet": "", "body": body}
        for i in ("saved", "dismissed")
    ]
    for e in emails:
        storage.save_email({**e, "label": "not_urgent", "confidence": 0.6, "actions": []})
    storage.delete_email("dismissed")
    calls = []

    def fake_extract(text, **kwargs):
        calls.append(text)
        return {"deadline": None, "actions": ["Pay"], "category": "billing"}

    monkeypatch.setattr(main_mod, "extract", fake_extract)
    monkeypatch.setattr(main_mod, "get_service", lambda: object())
    monkeypatch.setattr(main_mod, "list_recent_emails", lambda svc, n=10: emails)
    client.get("/emails")
    client.get("/emails")
    assert len(calls) == 1
    assert [(e["id"], e["label"]) for e in client.get("/history").json()["emails"]] == [("saved", "urgent")]


def test_split_parts_keeps_every_word_of_text_without_full_stops():
    from src.classifier import PART_CHARS, split_parts

    text = "word " * 200 + "x" * 250
    parts = split_parts(text)
    assert "".join(parts).replace(" ", "") == text.replace(" ", "")
    assert all(len(p) <= PART_CHARS for p in parts if "word" in p)
    assert split_parts("  ") == []
