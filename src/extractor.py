import os
import json
from google import genai
from google.genai import types
from dotenv import load_dotenv

load_dotenv()

EMPTY_RESULT = {"deadline": None, "actions": [], "category": None}
VALID_CATEGORIES = {"domain_expiry", "billing", "security", "deadline", "meeting", "other"}


def extract(
    email_text: str,
    email_date: str | None = None,
    api_key: str | None = None,
) -> dict:
    """Return {"deadline": str|None, "actions": [str], "category": str|None}.
    Never raises: if Gemini fails or returns something unusable we fall back to an
    empty result, so a bad LLM reply can't turn /classify or /extract into a 500.
    """
    key = (api_key or "").strip() or os.getenv("GEMINI_API_KEY")
    if not key:
        return dict(EMPTY_RESULT)

    date_context = f"\n  Email Date: {email_date}" if email_date else ""
    prompt = f"""You are an email assistant. Analyze the email below and extract:
  1. deadline: any date or time mentioned (prefer ISO-8601 if resolvable from Email Date, otherwise as a string), or null if none
  2. actions: a list of things the recipient needs to do (empty list if none)
  3. category: one of "domain_expiry", "billing", "security", "deadline", "meeting", or "other"

  Respond ONLY with valid JSON in this exact format:
  {{"deadline": "...", "actions": ["...", "..."], "category": "..."}}{date_context}

  Email:
  {email_text}"""

    try:
        client = genai.Client(api_key=key)
        model_name = os.getenv("GEMINI_MODEL", "gemini-3.5-flash")
        response = client.models.generate_content(
            model=model_name,
            contents=prompt,
            config=types.GenerateContentConfig(response_mime_type="application/json"),
        )
        data = json.loads(response.text)
    except Exception as e:
        print(f"[EXTRACT] Gemini extraction failed ({type(e).__name__})")
        return dict(EMPTY_RESULT)

    if not isinstance(data, dict):
        return dict(EMPTY_RESULT)

    # Normalise the shape so callers can trust the types.
    deadline = data.get("deadline")
    if not isinstance(deadline, str) or not deadline.strip():
        deadline = None
    actions = data.get("actions")
    if not isinstance(actions, list):
        actions = []
    actions = [str(a) for a in actions if a]
    category = data.get("category")
    if not isinstance(category, str) or category not in VALID_CATEGORIES:
        category = "other"

    return {"deadline": deadline, "actions": actions, "category": category}
