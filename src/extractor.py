import os
import json
import google.generativeai as genai
from dotenv import load_dotenv

load_dotenv()
genai.configure(api_key=os.getenv("GEMINI_API_KEY"))

EMPTY_RESULT = {"deadline": None, "actions": [], "category": None}
VALID_CATEGORIES = {"domain_expiry", "billing", "security", "deadline", "meeting", "other"}


def extract(email_text:str)->dict:
    """Return {"deadline": str|None, "actions": [str], "category": str|None}. Never raises:
    if Gemini fails or returns something unusable we fall back to an empty result,
    so a bad LLM reply can't turn /classify into a 500."""
    prompt = f"""You are an email assistant. Analyze the email below and extract:
  1. deadline: any date or time mentioned (as a string), or null if none
  2. actions: a list of things the recipient needs to do (empty list if none)
  3. category: one of "domain_expiry", "billing", "security", "deadline", "meeting", or "other"

  Respond ONLY with valid JSON in this exact format:
  {{"deadline": "...", "actions": ["...", "..."], "category": "..."}}

  Email:
  {email_text}"""

    try:
        model=genai.GenerativeModel("gemini-3.5-flash")
        # Ask for raw JSON so Gemini doesn't wrap it in ``` fences or add prose.
        response = model.generate_content(
            prompt,
            generation_config={"response_mime_type": "application/json"},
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
