# ActionAlert AI — Upgrade & Scaling Guide

This document is a practical engineering roadmap for taking **ActionAlert AI** from a personal/demo project to a faster, more accurate, and publicly shareable product.

---

## Phase 1: Accuracy & Reliability Upgrades (\$0)

### 1. Improve the Urgency Classifier & Domain Coverage (`src/classifier.py`, `src/extractor.py`, `data/emails.csv`)
- **Current state:** `TfidfVectorizer` + `LogisticRegression` trained on 92 short, hand-labelled rows in `data/emails.csv`.
- **Upgrade:**
  - Expand `data/emails.csv` with real-world urgency categories that often get missed: **domain expirations**, **SSL certificate renewals**, **cloud/hosting billing & failed payment alerts**, **security/2FA/API key expiry notices**, and **tax/compliance deadlines** (plus noisy non-urgent newsletters/receipts so the model learns the difference).
  - Add a `category` field to `src/extractor.py` (e.g., `domain_expiry`, `billing`, `security`, `deadline`, `meeting`, `other`) so alerts and UI badges can show *what kind* of urgent email it is.
  - Tune `build_pipeline()` in `src/classifier.py` with `TfidfVectorizer(ngram_range=(1, 2), sublinear_tf=True, min_df=2)` and `LogisticRegression(class_weight="balanced")`.
  - Retrain locally with `python test_train.py` (in the same `scikit-learn` version pinned in `requirements.txt`) and commit the updated `models/classifier.pkl`.

### 2. Pass Email `Date` Header to Gemini (`src/gmail_auth.py`, `src/extractor.py`)
- **Current state:** `extract()` receives only subject + body, so relative deadlines like `"tomorrow"` or `"by Friday"` lack an anchor date.
- **Upgrade:**
  - Extract the `Date` header in `list_recent_emails()` (`src/gmail_auth.py`) and pass it into `extract()` so Gemini can return an unambiguous ISO-8601 timestamp.
  - Have `extract()` normalize deadlines to ISO-8601 when possible, making `_hours_until_deadline()` in `src/main.py` deterministic.

### 3. Replace Hard Delete with `status` (`src/storage.py`, `src/main.py`)
- **Current state:** `DELETE /history/{email_id}` removes the row from `emails`. On the next `GET /emails` poll, `get_email(id)` returns `None`, so the email can be re-classified and re-alerted.
- **Upgrade:**
  - Add a `status TEXT DEFAULT 'active'` column (`active` | `dismissed` | `done`).
  - Update `DELETE /history/{email_id}` (or add `PATCH /history/{email_id}`) to mark `status = 'dismissed'` instead of deleting the row, and filter `GET /history` by `status = 'active'`.

### 4. Migrate Gemini SDK (`requirements.txt`, `src/extractor.py`)
- **Current state:** Uses legacy `google-generativeai==0.8.6`.
- **Upgrade:** Migrate to the current `google-genai` SDK for long-term support and newer model compatibility.

### 5. Add Automated Tests (`tests/`)
- **Upgrade:** Add `pytest` tests using FastAPI `TestClient` with mocked `get_service()` and `extract()` to verify:
  - `POST /classify` validation, rate limiting (`429`), and response shape
  - `GET /emails` deduplication (cached DB rows skip `predict`/`extract`)
  - `X-App-Password` auth (`401` vs `200`)
  - `_hours_until_deadline()` timezone and `0 <= hours <= 24` window

---

## Phase 2: Latency & UX Upgrades (\$0 – \$7/month)

### 1. Eliminate Cold Starts
- **Current state:** Render's free tier spins down after 15 minutes of inactivity, causing a ~20–30s delay on the first request.
- **Upgrade:** Move the Render web service in `render.yaml` from `plan: free` to `plan: starter` (**\$7/month** on Hobby workspace) for an always-on instance.

### 2. Split Classification & Extraction for Instant UI
- **Current state:** `POST /classify` waits synchronously for Gemini (`~1–3s`) before returning when an email is `urgent`.
- **Upgrade:**
  - Keep `POST /classify` returning the fast local ML prediction (`<50ms`), or add a `/classify/quick` + `/extract` pair.
  - In `extension/content.js`, render the `URGENT` badge immediately from the local prediction, then stream/populate the deadline and action items once `/extract` finishes.

### 3. Show Urgency Badges Directly on the Gmail Inbox Tab (`extension/content.js`, `src/main.py`)
- **Current state:** The extension only analyzes and injects the ActionAlert card *after* you click and open an email.
- **Upgrade (two ways to surface urgency right in the Inbox list view):**
  - **Option A — Extension Inbox-Row Batching (Fastest, no extra OAuth scope):**
    - Add a lightweight `POST /classify/batch` endpoint in `src/main.py` that runs **only the local TF-IDF + Logistic Regression model** (no Gemini call, `<20ms` for 20 emails).
    - In `extension/content.js`, scan visible inbox rows (`tr.zA` — extracting sender, subject `.bog`, and snippet `.y2`), batch them in one request, and inject a compact `URGENT` pill right next to the subject in the Inbox tab.
    - Full Gemini deadline/action extraction still runs only when you open an urgent email, keeping LLM cost and latency near zero.
  - **Option B — Native Gmail Labels via API (Works on web + mobile):**
    - Upgrade `SCOPES` in `src/gmail_auth.py` from `gmail.readonly` to `gmail.modify`.
    - Have `GET /emails` automatically apply a Gmail label (e.g., `ActionAlert/Urgent`) to urgent messages so the tag appears natively in Gmail's Inbox tab everywhere.

### 4. Feedback Loop for Retraining
- **Upgrade:** Add a **"Mark Urgent / Not Urgent"** button in the dashboard (`frontend/`) and extension card (`extension/content.js`) that logs corrections to a `feedback` table in Postgres/SQLite so you can periodically export them into `data/emails.csv`.

---

## Phase 3: Publishing & Scaling to Other Users

### 1. Publish the Chrome Extension (`extension/`)
- Register a **Chrome Web Store Developer** account (**\$5 one-time fee**).
- Zip the `extension/` folder (`manifest.json`, `icons/`, `background.js`, `content.js`, `styles.css`, `popup.html`, `popup.js`).
- Publish as **Unlisted** (share via direct link) or **Public**.
- Provide a short privacy disclosure stating that opened email subject/body text is sent to `/classify` solely for real-time classification and is not stored.

### 2. Protect Your API Quota & Rate Limits
- **Current state:** `_classify_hits` in `src/main.py` is in-memory per process (`10 req/min/IP`), and `/classify` uses your `GEMINI_API_KEY`.
- **Upgrades as traffic grows:**
  - **Bring-your-own-key option:** Allow extension users to enter their own Gemini API key in `extension/popup.html` (stored in `chrome.storage.sync`) if you want zero per-user LLM cost.
  - **Distributed rate limiting:** If scaling to multiple workers/instances, move rate limiting from `_classify_hits` to Redis or a lightweight store.

### 3. Multi-User Background Alerts (Optional, Advanced)
- **Current state:** `GET /emails` + `GMAIL_TOKEN_JSON` + `TELEGRAM_CHAT_ID` is designed for a single owner.
- **Upgrade:** Supporting background Gmail polling for other users requires:
  - Per-user OAuth login & encrypted token storage in Postgres
  - Per-user Telegram chat linking or web push notifications
  - **Google OAuth App Verification** (required before external users can grant `gmail.readonly` without an "unverified app" block).

---

## Cost Summary

| Stage | Monthly Cost | One-Time Cost | What You Get |
|---|---|---|---|
| **Personal / Friends** | \$0 | \$0 | Render Free + Neon Free + Gemini Free + unpacked Chrome extension |
| **Public Extension (Always-On)** | ~\$7/mo | \$5 | Render Starter (no cold starts) + Chrome Web Store listing |
| **High-Traffic Public App** | \$7/mo + Gemini usage | \$5 | Pay-as-you-go Gemini Flash tokens (or user-supplied keys) |

