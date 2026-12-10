# 🔔 ActionAlert AI

ActionAlert AI reads your Gmail inbox, flags the emails that need action, pulls out the deadline and the to-dos, and sends you a Telegram alert when something urgent is due within 24 hours.

**Live demo:** <https://actionalert-ai.onrender.com>. The classifier is public, so you can paste any email and try it. The owner's inbox dashboard is at `/?owner` and needs the owner password. The free Render plan sleeps when idle, so the first request can take about 30 seconds.

---

## Tech Stack

| Layer | Technology |
|---|---|
| **Backend & API** | Python (`3.10+`, tested on `3.14`), FastAPI, Uvicorn, Pydantic |
| **Urgency Classifier** | `scikit-learn` (`TfidfVectorizer` + `LogisticRegression`, serialized with `joblib`) |
| **Action & Deadline Extraction** | Google Gemini (`gemini-3.5-flash` via `google-genai`, JSON mode; override with `GEMINI_MODEL`) |
| **Email & Notifications** | Gmail API (`google-api-python-client`, `gmail.readonly`), Telegram Bot API |
| **Storage** | PostgreSQL (`psycopg` + `psycopg_pool`, e.g. Neon) in production; SQLite locally |
| **Frontend** | Vanilla HTML, CSS, and JavaScript (`frontend/`), served via FastAPI `StaticFiles` |
| **Deployment** | Render (`render.yaml`, `Procfile`) |

---

## Features

- **Two-stage AI pipeline:** a fast local TF-IDF + Logistic Regression classifier (`scikit-learn`) labels each email `urgent` or `not_urgent` with a confidence score, checking long emails in short parts so footers don't hide a deadline; only `urgent` emails are sent to Gemini (`gemini-3.5-flash`) to extract deadlines, action items, and a category (`domain_expiry`, `billing`, `security`, `deadline`, `meeting`, `other`) as structured JSON. The email's `Date` header is passed along so relative deadlines like "tomorrow" resolve to a real date.
- **Gmail integration:** read-only OAuth access (`gmail.readonly`) fetches and classifies your latest emails.
- **Telegram alerts:** urgent emails with a deadline in the next 24h are pushed to your phone once per email (with a console fallback if Telegram is unconfigured).
- **Inbox dashboard:** history table with a label filter, urgent-row highlighting, a "Fetch new emails" button, and per-row dismiss. Dismissed emails are kept with `status = 'dismissed'` and hidden, so they aren't re-classified or re-alerted on the next fetch.
- **Feedback loop:** the Chrome extension's card lets you correct a label; corrections are stored in a `feedback` table (readable at `GET /feedback`) to fold back into `data/emails.csv`.
- **Persistent storage:** PostgreSQL (Neon, pooled via `psycopg_pool`) in production when `DATABASE_URL` is set, or SQLite locally, sharing the same SQL queries.
- **Retention:** emails older than `RETENTION_DAYS` (default `30`) are cleaned up automatically on startup and on `/emails` runs.
- **Auth & rate limiting:** `/emails`, `/history`, and `DELETE /history/{id}` require an `X-App-Password` header (verified with `secrets.compare_digest` when `APP_PASSWORD` is set). `/classify`, `/classify/quick`, `/classify/batch`, `/extract`, and `POST /feedback` stay public. Local-model routes (`/classify/quick`, `/classify/batch`) allow 60 requests/minute per client IP; the others allow 10. `GEMINI_DAILY_LIMIT` caps total Gemini calls per day on the server's key.
- **Permission first:** the extension sends nothing until the user turns it on. Gemini and sharing corrections are separate, optional choices. Emails that look like login codes or password resets are skipped. See `frontend/privacy.html`.
- **Bring your own key:** send an `X-Gemini-Api-Key` header (set in the extension popup) to use your own Gemini key instead of the server's.

---

## Architecture

```
                    ┌──────────────────────────────┐
 Browser ──────────▶│ FastAPI (src/main.py)        │
 (frontend/)        │                              │
                    │  /classify ─┐                │
                    │  /emails  ──┼─▶ classifier ──┼──▶ urgent? ──▶ Gemini (gemini-3.5-flash)
 cron-job.org ─────▶│  /history   │   (TF-IDF+LR)  │                 (deadline, actions)
 (/health, /emails) │  /health    │                │                        │
                    └─────────────┼────────────────┘                        ▼
                                  │                       deadline <= 24h ─▶ Telegram
                     Gmail API ◀──┘ (/emails only)
                                  │
                                  ▼
                     Postgres (Neon)  /  SQLite (local)
```

| File | Role |
|---|---|
| `src/main.py` | FastAPI app, lifespan startup, routes, password check, rate limiting, alert logic |
| `src/classifier.py` | Text cleaning, TF-IDF + Logistic Regression training and prediction |
| `src/extractor.py` | Gemini (`gemini-3.5-flash`) prompt for JSON deadline and action-item extraction |
| `src/gmail_auth.py` | Gmail OAuth (`GMAIL_TOKEN_JSON` or `token.json`) and recent email fetching |
| `src/storage.py` | Dual Postgres (`psycopg_pool`) / SQLite storage with unified SQL |
| `src/notifier.py` | Telegram Bot API alerts with console fallback |
| `frontend/index.html` | Dashboard & classifier UI markup |
| `frontend/styles.css` | Dashboard & classifier styling |
| `frontend/app.js` | Client-side logic for `/classify`, `/emails`, and `/history` (no build step) |
| `extension/` | Manifest V3 Chrome extension for live Gmail urgency badges & action cards |
| `models/classifier.pkl` | Serialized scikit-learn pipeline |
| `data/emails.csv` | Labelled training dataset |
| `test_train.py` | Retrains `models/classifier.pkl` from `data/emails.csv` |
| `render.yaml` / `Procfile` | Render deployment configuration |

---

## API

| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/classify` | public (10 req/min/IP) | Body `{"subject": "...", "body": "...", "date": "..."}` (`date` optional) → label, confidence, deadline, actions, category. Optional `X-Gemini-Api-Key` header |
| `POST` | `/classify/quick` | public (60 req/min/IP) | Local model only, no Gemini (<50ms) → label, confidence |
| `POST` | `/extract` | public (10 req/min/IP) | Gemini only → deadline, actions, category. Optional `X-Gemini-Api-Key` header |
| `POST` | `/classify/batch` | public (60 req/min/IP) | Body `{"items": [{"subject", "body"}, ...]}` (max 50), local model only → list of label, confidence |
| `POST` | `/feedback` | public (10 req/min/IP) | Body `{"text", "predicted_label", "correct_label"}` → saves a label correction |
| `GET` | `/feedback?limit=100` | `X-App-Password` | Saved label corrections, newest first |
| `GET` | `/emails?n=10` | `X-App-Password` | Fetch, classify, save, and alert on the latest `n` Gmail emails |
| `GET` | `/history?limit=50&label=urgent` | `X-App-Password` | Saved active emails, newest first |
| `DELETE` | `/history/{id}` | `X-App-Password` | Dismiss one saved email (soft delete) |
| `GET / HEAD` | `/health` | public | Health check (`{"Status": "ok"}`) used by Render and keep-alive pings |

---

## Run locally

Requires Python 3.10+.

```bash
git clone https://github.com/dark-maj/ActionAlert-AI.git
cd ActionAlert-AI
python -m venv venv
venv\Scripts\activate          # macOS/Linux: source venv/bin/activate
pip install -r requirements.txt
```

1. Create a `.env` file (see the table below). `GEMINI_API_KEY` is the only value the classifier page needs.
2. For the Gmail features, download an OAuth **Desktop app** client from Google Cloud as `credentials.json` into the project root. The first fetch opens a browser to sign in and saves `token.json`.
3. Start the server:

   ```bash
   python -m uvicorn src.main:app --reload
   ```

4. Open <http://127.0.0.1:8000>.

To retrain the classifier after editing `data/emails.csv`, run `python test_train.py`.

To fold label corrections from the extension back into the model, run:

```bash
python scripts/retrain_from_feedback.py --dry-run   # preview
python scripts/retrain_from_feedback.py             # merge into data/emails.csv and retrain
```

It reads `GET /feedback` (using `APP_PASSWORD` from `.env`; override the server with `--api-url` or `ACTIONALERT_API_URL`), appends new texts, relabels existing ones (newest correction wins), and retrains `models/classifier.pkl` only when something changed.

---

## Environment variables

| Variable | Required | Description |
|---|---|---|
| `GEMINI_API_KEY` | yes | Google AI Studio key for deadline and action extraction |
| `GEMINI_DAILY_LIMIT` | no | Most Gemini calls per day on the server's key from the public routes, default `500` |
| `FEEDBACK_RETENTION_DAYS` | no | Delete shared corrections older than this many days, default `90` |
| `GEMINI_MODEL` | no | Gemini model name, default `gemini-3.5-flash` |
| `APP_PASSWORD` | in production | Owner password for `/emails`, `/history` and delete. If unset, those routes are open |
| `GMAIL_TOKEN_JSON` | in production | Contents of `token.json`. Locally the file is used instead |
| `DATABASE_URL` | no | Postgres connection string (e.g. Neon, with `?sslmode=require`). If unset, SQLite is used |
| `DB_PATH` | no | SQLite file path, default `data/actionalert.db` |
| `TELEGRAM_BOT_TOKEN` | no | Bot token from @BotFather. If unset, alerts are printed to the console |
| `TELEGRAM_CHAT_ID` | no | Your chat ID (send the bot a message, then check `getUpdates`) |
| `RETENTION_DAYS` | no | Delete saved emails older than this many days, default `30`. `0` keeps everything |
| `TIMEZONE` | no | IANA timezone name (e.g. `Asia/Kolkata`, default `UTC`) used for naive deadline timestamps |

Never commit `.env`, `credentials.json` or `token.json`; they're in `.gitignore`.

---

## Chrome Extension (Gmail)

The `extension/` folder contains a Manifest V3 Chrome extension that classifies opened emails directly inside Gmail (`mail.google.com`) using your `/classify` endpoint.

1. Open `chrome://extensions` in Chrome and enable **Developer mode**.
2. Click **Load unpacked** and select the `extension/` folder.
3. A setup page opens. Choose what the extension may do, then refresh Gmail.
4. **Inbox tags:** each visible email gets **URGENT** or **Not urgent**, or no tag when the model isn't sure. Urgent rows have **+ To-do** and **Calendar** buttons.
5. **Opened emails:** a card shows the urgency and, if you allowed Gemini, the deadline and action items. You can correct the tag, add it to your to-do list or calendar, or set a reminder.
6. **To-do list:** click the extension icon. Tasks are sorted by deadline and stay in your browser.
7. **Settings (second tab):** change permissions, mute senders or mark them always urgent, or delete your data. A sender rule can be a word (`unstop`), a domain (`example.com`), an address prefix (`billing@`) or a full address. The server address and your own Gemini key are under Advanced.

---

## Deploy (Render)

`render.yaml` defines the service: `pip install -r requirements.txt`, then `uvicorn src.main:app`, with `/health` as the health check. Set the secret variables above in Render → Environment.

Optional cron-job.org jobs:
- `GET /health` every 10 minutes keeps the free instance awake.
- `GET /emails?n=10` every 30 minutes, with the header `X-App-Password`, checks the inbox automatically, so urgent alerts reach Telegram without opening the dashboard.

---

## Limitations and next steps

- The classifier is trained on a small hand-labelled set (122 emails: 60 urgent, 62 not urgent), so treat its confidence as a rough signal. More labelled data, including exported `/feedback` corrections, is the biggest improvement available.
- The Google OAuth app is unverified, which is fine for a single owner but not for other users.
- Ideas: a Telegram chat bot (paste an email and get the classification back), feedback buttons on the web dashboard, and native Gmail labels via the `gmail.modify` scope. See `UPGRADE_GUIDE.md` for the full roadmap.

---

## License

MIT, see [LICENSE](LICENSE).
