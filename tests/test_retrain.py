import importlib.util
from pathlib import Path

_spec = importlib.util.spec_from_file_location(
    "retrain_from_feedback",
    Path(__file__).resolve().parent.parent / "scripts" / "retrain_from_feedback.py",
)
retrain = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(retrain)


def test_merge_appends_new_and_relabels_existing():
    rows = [
        {"text": "Your invoice is overdue pay now", "label": "not_urgent"},
        {"text": "Weekly newsletter", "label": "not_urgent"},
    ]
    feedback = [
        {"text": "your  invoice is overdue\npay now", "correct_label": "urgent", "created_at": "2026-12-01"},
        {"text": "Domain expires tomorrow", "correct_label": "urgent", "created_at": "2026-12-02"},
        {"text": "Weekly newsletter", "correct_label": "not_urgent", "created_at": "2026-12-03"},
        {"text": "bad label", "correct_label": "maybe", "created_at": "2026-12-04"},
        {"text": "   ", "correct_label": "urgent", "created_at": "2026-12-05"},
    ]
    merged, added, updated = retrain.merge_feedback(rows, feedback)
    assert (added, updated) == (1, 1)
    assert merged[0]["label"] == "urgent"
    assert merged[-1] == {"text": "Domain expires tomorrow", "label": "urgent"}


def test_newest_correction_wins():
    feedback = [
        {"text": "Server alert", "correct_label": "not_urgent", "created_at": "2026-12-09T10:00:00"},
        {"text": "Server alert", "correct_label": "urgent", "created_at": "2026-12-08T10:00:00"},
    ]
    merged, added, _ = retrain.merge_feedback([], feedback)
    assert added == 1
    assert merged == [{"text": "Server alert", "label": "not_urgent"}]


def test_csv_round_trip_keeps_commas(tmp_path):
    path = tmp_path / "emails.csv"
    rows = [{"text": "Pay now, or lose access", "label": "urgent"}]
    retrain.write_rows(path, rows)
    assert retrain.read_rows(path) == rows
