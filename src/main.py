from fastapi import FastAPI, HTTPException,Header,Depends,Request
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from src.classifier import predict, predict_email
from src.extractor import extract
from src.gmail_auth import get_service, list_recent_emails
from dateutil import parser as dateparser
from datetime import datetime, timezone
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError
from contextlib import asynccontextmanager
from src.storage import init_db,save_email,get_email,list_emails,delete_email,delete_older_than,save_feedback,list_feedback,delete_feedback_older_than
from src.notifier import send_alert
import os
import secrets
import time
from collections import defaultdict, deque




def cleanup_old_emails():
    # Keep the database small: drop emails older than RETENTION_DAYS
    # (default 30). Set it to 0 to keep everything.
    days = int(os.getenv("RETENTION_DAYS", "30"))
    if days > 0:
        removed = delete_older_than(days)
        if removed:
            print(f"Retention: removed {removed} emails older than {days} days")
    # Corrections contain email text from other people, so they always expire.
    delete_feedback_older_than(int(os.getenv("FEEDBACK_RETENTION_DAYS", "90")))


@asynccontextmanager
async def lifespan(app):
    init_db()
    cleanup_old_emails()
    yield
app = FastAPI(lifespan=lifespan)


@app.middleware("http")
async def security_headers(request: Request, call_next):
    response = await call_next(request)
    response.headers["X-Content-Type-Options"] = "nosniff"
    response.headers["X-Frame-Options"] = "DENY"
    response.headers["Referrer-Policy"] = "no-referrer"
    response.headers["Strict-Transport-Security"] = "max-age=31536000"
    return response


MODEL_PATH = "models/classifier.pkl"

class EmailRequest(BaseModel):
    subject: str = Field(default="", max_length=1000)
    body: str = Field(max_length=20000)
    date: str | None = Field(default=None, max_length=100)
class ClassifyResponse(BaseModel):
    label: str
    confidence: float
    deadline: str | None
    actions: list[str]
    category: str | None = None


class QuickClassifyResponse(BaseModel):
    label: str
    confidence: float


class ExtractResponse(BaseModel):
    deadline: str | None
    actions: list[str]
    category: str | None = None


class FeedbackRequest(BaseModel):
    text: str = Field(max_length=5000)
    predicted_label: str = Field(max_length=20)
    correct_label: str = Field(max_length=20)


class BatchClassifyRequest(BaseModel):
    items: list[EmailRequest]


class BatchClassifyItem(BaseModel):
    label: str
    confidence: float


class BatchClassifyResponse(BaseModel):
    results: list[BatchClassifyItem]
def verify_password(x_app_password: str = Header(None)):
    # No APP_PASSWORD set (local dev) means the inbox routes are open.
    password = os.getenv("APP_PASSWORD")
    if password is None:
        return
    # compare_digest takes the same time whether the guess is close or not.
    if x_app_password is None or not secrets.compare_digest(password, x_app_password):
        raise HTTPException(status_code=401, detail="Invalid or missing password")


# Public routes are capped per visitor. Routes that call Gemini or save data get
# a low limit; local-model routes get a higher one because a whole household or
# college can share one IP address.
# In-memory: resets on restart and is per-process, which is fine for one
# Render instance.
CLASSIFY_LIMIT = 10
FAST_LIMIT = 60
CLASSIFY_WINDOW = 60  # seconds
_classify_hits = defaultdict(deque)
_fast_hits = defaultdict(deque)

# Total Gemini calls per day on the server's own key, so a bug or abuse can't
# run up a bill.
_gemini_day = {"date": None, "count": 0}


def use_gemini_quota(user_key: str | None) -> bool:
    if user_key and user_key.strip():
        return True
    today = datetime.now(timezone.utc).date()
    if _gemini_day["date"] != today:
        _gemini_day.update(date=today, count=0)
    if _gemini_day["count"] >= int(os.getenv("GEMINI_DAILY_LIMIT", "500")):
        return False
    _gemini_day["count"] += 1
    return True


def client_ip(request: Request):
    # Behind Render's proxy request.client.host is the proxy; the real client
    # is the first entry of X-Forwarded-For.
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def _check_limit(all_hits, limit: int, request: Request):
    now = time.monotonic()
    hits = all_hits[client_ip(request)]
    while hits and now - hits[0] > CLASSIFY_WINDOW:
        hits.popleft()
    if len(hits) >= limit:
        raise HTTPException(
            status_code=429,
            detail="Too many requests - please wait a minute and try again.",
        )
    hits.append(now)


def rate_limit_classify(request: Request):
    _check_limit(_classify_hits, CLASSIFY_LIMIT, request)


def rate_limit_fast(request: Request):
    _check_limit(_fast_hits, FAST_LIMIT, request)


def _get_app_tz():
    tz_name = os.getenv("TIMEZONE", "UTC")
    try:
        return ZoneInfo(tz_name)
    except ZoneInfoNotFoundError:
        return timezone.utc


def _hours_until_deadline(deadline: str | None) -> float | None:
    """Parse a deadline string into hours from now in the configured timezone."""
    if not deadline:
        return None
    try:
        deadline_dt = dateparser.parse(deadline, fuzzy=True)
        if not deadline_dt:
            return None
        tz = _get_app_tz()
        if deadline_dt.tzinfo is None:
            deadline_dt = deadline_dt.replace(tzinfo=tz)
        return (deadline_dt - datetime.now(tz)).total_seconds() / 3600
    except Exception:
        return None


@app.post("/classify",dependencies=[Depends(rate_limit_classify)])
def classifier(req:EmailRequest, x_gemini_api_key: str | None = Header(None)):
    text = (req.subject + " " + req.body).strip()
    if not text:
        raise HTTPException(status_code=400, detail="Email body cannot be empty")
    if not os.path.exists(MODEL_PATH):
        raise HTTPException(status_code=503, detail="Model file not available")
    label, confidence = predict_email(req.subject, req.body)
    # Only pay for the slow Gemini call when the cheap model says it matters,
    # same as /emails does.
    extracted = {"deadline": None, "actions": [], "category": None}
    if label == "urgent" and use_gemini_quota(x_gemini_api_key):
        extracted = extract(text, email_date=req.date, api_key=x_gemini_api_key)
    deadline = extracted.get("deadline")
    return ClassifyResponse(
          label=label,
          confidence=round(float(confidence), 2),
          deadline=deadline,
          actions=extracted.get("actions", []),
          category=extracted.get("category"),
    )


@app.post("/classify/quick", response_model=QuickClassifyResponse, dependencies=[Depends(rate_limit_fast)])
def classify_quick(req: EmailRequest):
    """Fast local-only classification (<50ms) so the UI can render immediately."""
    text = (req.subject + " " + req.body).strip()
    if not text:
        raise HTTPException(status_code=400, detail="Email body cannot be empty")
    if not os.path.exists(MODEL_PATH):
        raise HTTPException(status_code=503, detail="Model file not available")
    label, confidence = predict_email(req.subject, req.body)
    return QuickClassifyResponse(label=label, confidence=round(float(confidence), 2))


@app.post("/extract", response_model=ExtractResponse, dependencies=[Depends(rate_limit_classify)])
def extract_details(req: EmailRequest, x_gemini_api_key: str | None = Header(None)):
    """Extract deadline, action items, and category via Gemini."""
    text = (req.subject + " " + req.body).strip()
    if not text:
        raise HTTPException(status_code=400, detail="Email body cannot be empty")
    if not use_gemini_quota(x_gemini_api_key):
        raise HTTPException(status_code=429, detail="Today's limit for finding deadlines was reached. Try again tomorrow.")
    extracted = extract(text, email_date=req.date, api_key=x_gemini_api_key)
    return ExtractResponse(
        deadline=extracted.get("deadline"),
        actions=extracted.get("actions", []),
        category=extracted.get("category"),
    )


@app.post("/classify/batch", response_model=BatchClassifyResponse, dependencies=[Depends(rate_limit_fast)])
def classify_batch(req: BatchClassifyRequest):
    """Fast local-only batch classification for Gmail inbox list rows (no Gemini calls)."""
    if len(req.items) > 50:
        raise HTTPException(status_code=400, detail="Batch size cannot exceed 50 items")
    if not os.path.exists(MODEL_PATH):
        raise HTTPException(status_code=503, detail="Model file not available")

    results = []
    for item in req.items:
        text = (item.subject + " " + item.body).strip()
        if not text:
            results.append(BatchClassifyItem(label="not_urgent", confidence=0.0))
            continue
        label, confidence = predict(text)
        results.append(
            BatchClassifyItem(
                label=str(label[0]),
                confidence=round(float(confidence), 2),
            )
        )
    return BatchClassifyResponse(results=results)

@app.get("/emails",dependencies=[Depends(verify_password)])
def get_emails(n: int = 10):
    try:
        service = get_service()
    except Exception as e:
        raise HTTPException(status_code=503, detail=f"Gmail auth failed: {e}")

    raw_emails = list_recent_emails(service, n=n)
    results = []
    for email in raw_emails:
        # Skip already-classified emails before calling Gemini so repeated polls
        # don't burn LLM quota or re-send alerts.
        existing = get_email(email["id"])
        if existing is not None and (existing["label"] == "urgent" or existing.get("status") == "dismissed"):
            results.append(existing)
            continue

        text = (email["subject"] + " " + email["body"]).strip()
        label, confidence = predict_email(email["subject"], email["body"])
        # Saved as not urgent: keep it, unless the current check now finds it urgent.
        if existing is not None and label != "urgent":
            results.append(existing)
            continue

        deadline = None
        actions = []
        category = None
        if label == "urgent":
            extracted = extract(text, email_date=email.get("date"))
            deadline = extracted.get("deadline")
            actions = extracted.get("actions", [])
            category = extracted.get("category")

        hours_until = _hours_until_deadline(deadline) if label == "urgent" else None
        if hours_until is not None and 0 <= hours_until <= 24:
            send_alert(
                f"🚨 Urgent email - deadline in {hours_until:.1f}h\n"
                f"From: {email['from']}\n"
                f"Subject: {email['subject']}\n"
                f"Deadline: {deadline}"
            )

        result={
            "id": email["id"],
            "subject": email["subject"],
            "from": email["from"],
            "snippet": email["snippet"],
            "label": label,
            "confidence": round(float(confidence), 2),
            "deadline": deadline,
            "actions": actions,
            "category": category,
        }
        save_email(result)
        results.append(result)

    cleanup_old_emails()
    return {"emails": results}
@app.get("/history",dependencies=[Depends(verify_password)])
def get_history(limit: int = 50 ,label:str=None):
    emails=list_emails(limit=limit,label=label)
    return {"emails":emails}

@app.delete("/history/{email_id}",dependencies=[Depends(verify_password)])
def remove_email(email_id: str):
    if not delete_email(email_id):
        raise HTTPException(status_code=404, detail="Email not found")
    return {"deleted": email_id}


@app.post("/feedback", dependencies=[Depends(rate_limit_classify)])
def submit_feedback(req: FeedbackRequest):
    if req.correct_label not in {"urgent", "not_urgent"}:
        raise HTTPException(status_code=400, detail="correct_label must be 'urgent' or 'not_urgent'")
    if not req.text.strip():
        raise HTTPException(status_code=400, detail="text cannot be empty")
    fid = save_feedback(req.text.strip()[:2000], req.predicted_label, req.correct_label)
    return {"saved": True, "id": fid}


@app.get("/feedback", dependencies=[Depends(verify_password)])
def get_feedback(limit: int = 100):
    return {"feedback": list_feedback(limit=limit)}


@app.api_route("/health", methods=["GET", "HEAD"])
def get_health():
    return {"Status":"ok"}

app.mount("/", StaticFiles(directory="frontend", html=True), name="frontend")



    
    

