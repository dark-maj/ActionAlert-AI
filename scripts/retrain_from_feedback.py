"""Pull label corrections from GET /feedback, merge them into data/emails.csv,
and retrain models/classifier.pkl.

Usage (from the project root):
    python scripts/retrain_from_feedback.py              # merge + retrain
    python scripts/retrain_from_feedback.py --dry-run    # show what would change
    python scripts/retrain_from_feedback.py --api-url http://127.0.0.1:8000

Reads APP_PASSWORD (and optionally ACTIONALERT_API_URL) from the environment or .env.
"""

import argparse
import csv
import json
import os
import re
import sys
import urllib.error
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
CSV_PATH = ROOT / "data" / "emails.csv"
DEFAULT_API_URL = "https://actionalert-ai.onrender.com"
VALID_LABELS = {"urgent", "not_urgent"}


def normalize(text: str) -> str:
    """Collapse whitespace so the CSV stays one row per email."""
    return re.sub(r"\s+", " ", text or "").strip()


def dedupe_key(text: str) -> str:
    return normalize(text).lower()


def fetch_feedback(api_url: str, password: str, limit: int) -> list[dict]:
    req = urllib.request.Request(
        f"{api_url.rstrip('/')}/feedback?limit={limit}",
        headers={"X-App-Password": password, "Accept": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=60) as resp:
        return json.load(resp).get("feedback", [])


def merge_feedback(rows: list[dict], feedback: list[dict]) -> tuple[list[dict], int, int]:
    """Merge corrections into training rows.

    New texts are appended; a text already in the CSV gets its label replaced by
    the correction. When the same text was corrected more than once, the newest
    correction wins. Returns (rows, added, updated).
    """
    index = {dedupe_key(r["text"]): i for i, r in enumerate(rows)}
    added = updated = 0
    for fb in sorted(feedback, key=lambda f: f.get("created_at") or ""):
        label = fb.get("correct_label")
        text = normalize(fb.get("text", ""))
        if label not in VALID_LABELS or not text:
            continue
        key = dedupe_key(text)
        if key in index:
            row = rows[index[key]]
            if row["label"] != label:
                row["label"] = label
                updated += 1
        else:
            index[key] = len(rows)
            rows.append({"text": text, "label": label})
            added += 1
    return rows, added, updated


def read_rows(path: Path) -> list[dict]:
    with path.open(newline="", encoding="utf-8-sig") as f:
        return [{"text": r["text"], "label": r["label"]} for r in csv.DictReader(f)]


def write_rows(path: Path, rows: list[dict]) -> None:
    with path.open("w", newline="", encoding="utf-8") as f:
        writer = csv.DictWriter(f, fieldnames=["text", "label"], lineterminator="\n")
        writer.writeheader()
        writer.writerows(rows)


def retrain() -> None:
    import pandas as pd

    sys.path.insert(0, str(ROOT))
    os.chdir(ROOT)  # src.classifier saves to a path relative to the project root
    from src.classifier import train

    train(pd.read_csv(CSV_PATH))


def main() -> int:
    try:
        from dotenv import load_dotenv

        load_dotenv(ROOT / ".env")
    except ImportError:
        pass

    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--api-url", default=os.getenv("ACTIONALERT_API_URL", DEFAULT_API_URL))
    parser.add_argument("--limit", type=int, default=1000, help="max feedback rows to fetch")
    parser.add_argument("--dry-run", action="store_true", help="show changes without writing or retraining")
    parser.add_argument("--no-train", action="store_true", help="update the CSV but skip retraining")
    parser.add_argument("--force-train", action="store_true", help="retrain even if nothing changed")
    args = parser.parse_args()

    password = os.getenv("APP_PASSWORD", "")
    try:
        feedback = fetch_feedback(args.api_url, password, args.limit)
    except urllib.error.HTTPError as e:
        hint = " (check APP_PASSWORD)" if e.code == 401 else ""
        print(f"Could not fetch feedback: HTTP {e.code}{hint}", file=sys.stderr)
        return 1
    except urllib.error.URLError as e:
        print(f"Could not reach {args.api_url}: {e.reason}", file=sys.stderr)
        return 1
    except TimeoutError:
        print(f"{args.api_url} timed out (a sleeping Render instance can take ~30s; try again)", file=sys.stderr)
        return 1

    rows = read_rows(CSV_PATH)
    before = len(rows)
    rows, added, updated = merge_feedback(rows, feedback)
    counts = {lbl: sum(r["label"] == lbl for r in rows) for lbl in sorted(VALID_LABELS)}
    print(
        f"{len(feedback)} corrections fetched: {added} new rows, {updated} relabelled. "
        f"Dataset {before} -> {len(rows)} rows ({counts})."
    )

    changed = bool(added or updated)
    if args.dry_run:
        print("Dry run: nothing written.")
        return 0
    if changed:
        write_rows(CSV_PATH, rows)
        print(f"Updated {CSV_PATH.relative_to(ROOT)}")
    if args.no_train:
        return 0
    if changed or args.force_train:
        retrain()
        print("Retrained models/classifier.pkl")
    else:
        print("No changes, skipping retrain.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
