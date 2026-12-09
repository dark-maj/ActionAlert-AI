import os
import json
from google.auth.transport.requests import Request
from google.oauth2.credentials import Credentials
from googleapiclient.discovery import build
from google_auth_oauthlib.flow import InstalledAppFlow
SCOPES = ["https://www.googleapis.com/auth/gmail.readonly"]
def get_service():
    creds=None
    token_env = os.getenv("GMAIL_TOKEN_JSON")
    if token_env:
        creds = Credentials.from_authorized_user_info(json.loads(token_env), SCOPES)
    elif os.path.exists("token.json"):
        creds=Credentials.from_authorized_user_file("token.json",SCOPES)

    if not creds or not creds.valid:
        if creds and creds.expired and creds.refresh_token:
            creds.refresh(Request())
        elif token_env:
            raise RuntimeError("GMAIL_TOKEN_JSON is set but the credentials are invalid and cannot be refreshed")
        else:
            flow = InstalledAppFlow.from_client_secrets_file("credentials.json", SCOPES)
            creds = flow.run_local_server(port=0)

    if not token_env:
        with open("token.json", "w") as f:
            f.write(creds.to_json())

    service = build("gmail", "v1", credentials=creds)
    return service
import base64
import html
import re


def _decode_b64(data: str) -> str:
    return base64.urlsafe_b64decode(data).decode("utf-8", errors="replace")


def _strip_html(raw_html: str) -> str:
    text = re.sub(r"<(script|style)[^>]*>.*?</\1>", " ", raw_html, flags=re.IGNORECASE | re.DOTALL)
    text = re.sub(r"<[^>]+>", " ", text)
    return re.sub(r"\s+", " ", html.unescape(text)).strip()


def _find_part_body(payload: dict, target_mime: str) -> str:
    if payload.get("mimeType") == target_mime:
        data = payload.get("body", {}).get("data")
        if data:
            return _decode_b64(data)
    for part in payload.get("parts", []):
        found = _find_part_body(part, target_mime)
        if found:
            return found
    return ""


def _extract_body(payload: dict) -> str:
    """Return the plain-text body of a Gmail message payload, or stripped HTML if no plain text exists."""
    # Single-part message: body sits directly on the payload.
    data = payload.get("body", {}).get("data")
    if data:
        raw = _decode_b64(data)
        return _strip_html(raw) if payload.get("mimeType") == "text/html" else raw

    # Multipart message: walk nested parts, preferring text/plain over text/html.
    plain = _find_part_body(payload, "text/plain")
    if plain:
        return plain

    html_body = _find_part_body(payload, "text/html")
    return _strip_html(html_body) if html_body else ""


def list_recent_emails(service, n: int = 10) -> list[dict]:
      """Fetch the n most recent emails from the user's inbox.

      Returns a list of dicts: {id, subject, from, snippet, body}.
      """
      resp = service.users().messages().list(userId="me", maxResults=n).execute()
      messages = resp.get("messages", [])

      results = []
      for m in messages:
          msg = service.users().messages().get(
              userId="me", id=m["id"], format="full"
          ).execute()

          headers = msg.get("payload", {}).get("headers", [])
          subject = next((h["value"] for h in headers if h["name"].lower() == "subject"), "")
          sender = next((h["value"] for h in headers if h["name"].lower() == "from"), "")
          date = next((h["value"] for h in headers if h["name"].lower() == "date"), "")

          body = _extract_body(msg.get("payload", {}))

          results.append({
              "id": msg["id"],
              "subject": subject,
              "from": sender,
              "date": date,
              "snippet": msg.get("snippet", ""),
              "body": body or msg.get("snippet", ""),  # fall back to snippet if body extraction fails
          })

      return results
    