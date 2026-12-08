const DEFAULT_API_URL = "https://actionalert-ai.onrender.com";

async function getApiBaseUrl() {
  const stored = await chrome.storage.sync.get({ apiBaseUrl: DEFAULT_API_URL });
  return (stored.apiBaseUrl || DEFAULT_API_URL).replace(/\/+$/, "");
}

async function classifyEmail(subject, body) {
  const baseUrl = await getApiBaseUrl();
  const response = await fetch(`${baseUrl}/classify`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ subject: subject || "", body: body || "" })
  });

  if (!response.ok) {
    let detail = `HTTP ${response.status}`;
    try {
      const err = await response.json();
      if (err && err.detail) detail = err.detail;
    } catch (_) {
      // Ignore JSON parse errors on non-JSON error pages.
    }
    throw new Error(detail);
  }

  return await response.json();
}

async function classifyBatch(items) {
  const baseUrl = await getApiBaseUrl();
  const response = await fetch(`${baseUrl}/classify/batch`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ items })
  });

  if (!response.ok) {
    throw new Error(`HTTP ${response.status}`);
  }

  return await response.json();
}

async function warmUpBackend() {
  const baseUrl = await getApiBaseUrl();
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

  if (message.type === "CLASSIFY_BATCH") {
    classifyBatch(message.items || [])
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err.message || "Batch failed" }));
    return true;
  }

  if (message.type !== "CLASSIFY_EMAIL") return false;

  classifyEmail(message.subject, message.body)
    .then((data) => sendResponse({ ok: true, data }))
    .catch((err) => sendResponse({ ok: false, error: err.message || "Request failed" }));

  return true; // Keep message channel open for async response.
});

