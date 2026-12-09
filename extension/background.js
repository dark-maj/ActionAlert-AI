const DEFAULT_API_URL = "https://actionalert-ai.onrender.com";

async function getSettings() {
  const stored = await chrome.storage.sync.get({
    apiBaseUrl: DEFAULT_API_URL,
    geminiApiKey: ""
  });
  return {
    baseUrl: (stored.apiBaseUrl || DEFAULT_API_URL).replace(/\/+$/, ""),
    geminiApiKey: (stored.geminiApiKey || "").trim()
  };
}

async function postJson(path, payload, includeGeminiKey = false) {
  const { baseUrl, geminiApiKey } = await getSettings();
  const headers = { "Content-Type": "application/json" };
  if (includeGeminiKey && geminiApiKey) {
    headers["X-Gemini-Api-Key"] = geminiApiKey;
  }

  const response = await fetch(`${baseUrl}${path}`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload)
  });

  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const err = await response.json();
      if (err && err.detail) detail = err.detail;
    } catch (_) {
      // Ignore non-JSON error pages.
    }
    const error = new Error(detail);
    error.status = response.status;
    throw error;
  }

  return await response.json();
}

async function warmUpBackend() {
  const { baseUrl } = await getSettings();
  try {
    await fetch(`${baseUrl}/health`, { method: "GET" });
  } catch (_) {
    // Best-effort warm-up; ignore errors.
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message) return false;

  if (message.type === "WARM_UP") {
    warmUpBackend().then(() => sendResponse({ ok: true }));
    return true;
  }

  const routes = {
    CLASSIFY_EMAIL: () =>
      postJson("/classify", { subject: message.subject || "", body: message.body || "" }, true),
    CLASSIFY_QUICK: () =>
      postJson("/classify/quick", { subject: message.subject || "", body: message.body || "" }),
    EXTRACT_DETAILS: () =>
      postJson("/extract", { subject: message.subject || "", body: message.body || "" }, true),
    CLASSIFY_BATCH: () =>
      postJson("/classify/batch", { items: message.items || [] }),
    SUBMIT_FEEDBACK: () =>
      postJson("/feedback", {
        text: message.text || "",
        predicted_label: message.predicted_label || "",
        correct_label: message.correct_label || ""
      })
  };

  const handler = routes[message.type];
  if (!handler) return false;

  handler()
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) =>
      sendResponse({ ok: false, status: err.status || 0, error: err.message || "Request failed" })
    );

  return true; // Keep message channel open for async response.
});
