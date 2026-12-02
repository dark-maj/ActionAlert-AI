from fastapi import FastAPI, HTTPException,Header,Depends,Request
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel
from src.classifier import predict
from src.extractor import extract
from src.gmail_auth import get_service, list_recent_emails
from dateutil import parser as dateparser
from datetime import datetime, timezone
from contextlib import asynccontextmanager
from src.storage import init_db,save_email,get_email,list_emails,delete_email,delete_older_than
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


@asynccontextmanager
async def lifespan(app):
    init_db()
    cleanup_old_emails()
    yield
app = FastAPI(lifespan=lifespan)


MODEL_PATH = "models/classifier.pkl"

class EmailRequest(BaseModel):
    subject: str = ""
    body: str
class ClassifyResponse(BaseModel):
    label: str
    confidence: float
    deadline: str | None
    actions: list[str]
def verify_password(x_app_password: str = Header(None)):
    # No APP_PASSWORD set (local dev) means the inbox routes are open.
    password = os.getenv("APP_PASSWORD")
    if password is None:
        return
    # compare_digest takes the same time whether the guess is close or not.
    if x_app_password is None or not secrets.compare_digest(password, x_app_password):
        raise HTTPException(status_code=401, detail="Invalid or missing password")


# /classify is public and calls Gemini, so cap how often one visitor can hit it.
# In-memory: resets on restart and is per-process, which is fine for one
# Render instance.
CLASSIFY_LIMIT = 10
CLASSIFY_WINDOW = 60  # seconds
_classify_hits = defaultdict(deque)


def client_ip(request: Request):
    # Behind Render's proxy request.client.host is the proxy; the real client
    # is the first entry of X-Forwarded-For.
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def rate_limit_classify(request: Request):
    now = time.monotonic()
    hits = _classify_hits[client_ip(request)]
    while hits and now - hits[0] > CLASSIFY_WINDOW:
        hits.popleft()
    if len(hits) >= CLASSIFY_LIMIT:
        raise HTTPException(
            status_code=429,
            detail="Too many requests - please wait a minute and try again.",
        )
    hits.append(now)


@app.post("/classify",dependencies=[Depends(rate_limit_classify)])
def classifier(req:EmailRequest):
    text = (req.subject + " " + req.body).strip()
    if not text:
        raise HTTPException(status_code=400, detail="Email body cannot be empty")
    if not os.path.exists(MODEL_PATH):
        raise HTTPException(status_code=503, detail="Model file not available")
    label, confidence = predict(text)
    # Only pay for the slow Gemini call when the cheap model says it matters,
    # same as /emails does.
    extracted = {"deadline": None, "actions": []}
    if str(label[0]) == "urgent":
        extracted = extract(text)
    deadline = extracted.get("deadline")
    if str(label[0]) == "urgent" and deadline:
        try:
            deadline_dt = dateparser.parse(deadline, fuzzy=True)
            if deadline_dt:
                deadline_dt = deadline_dt.replace(tzinfo=timezone.utc)
                hours_until = (deadline_dt - datetime.now(timezone.utc)).total_seconds() / 3600
                if hours_until <= 24:
                    print(f"[ALERT] Urgent email - deadline in {hours_until:.1f}h: {deadline}")
        except Exception:
            pass
    return ClassifyResponse(
          label=str(label[0]),
          confidence=round(float(confidence), 2),
          deadline=deadline,
          actions=extracted.get("actions", [])
    )

@app.get("/emails",dependencies=[Depends(verify_password)])
def get_emails(n: int = 10):
    try:
        service = get_service()
    except Exception as e:
        raise HTTPException(status_code=503, detail=f"Gmail auth failed: {e}")

    raw_emails = list_recent_emails(service, n=n)
    results = []
    for email in raw_emails:
        text = (email["subject"] + " " + email["body"]).strip()
        label, confidence = predict(text)

        deadline = None
        actions = []
        if str(label[0]) == "urgent":
            extracted = extract(text)
            deadline = extracted.get("deadline")
            actions = extracted.get("actions", [])

        # Only alert the first time we see an email, so repeated fetches
        # (and the 30-min cron) don't resend the same alert.
        is_new = get_email(email["id"]) is None
        if str(label[0]) == "urgent" and deadline and is_new:
            try:
                deadline_dt = dateparser.parse(deadline, fuzzy=True)
                if deadline_dt:
                    deadline_dt = deadline_dt.replace(tzinfo=timezone.utc)
                    hours_until = (deadline_dt - datetime.now(timezone.utc)).total_seconds() / 3600
                    if hours_until <= 24:
                        send_alert(
                            f"🚨 Urgent email - deadline in {hours_until:.1f}h\n"
                            f"From: {email['from']}\n"
                            f"Subject: {email['subject']}\n"
                            f"Deadline: {deadline}"
                        )
            except Exception:
                pass

        result={
            "id": email["id"],
            "subject": email["subject"],
            "from": email["from"],
            "snippet": email["snippet"],
            "label": str(label[0]),
            "confidence": round(float(confidence), 2),
            "deadline": deadline,
            "actions": actions,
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


@app.get("/health")
def get_health():
    return {"Status":"ok"}

app.mount("/", StaticFiles(directory="frontend", html=True), name="frontend")



    
    

