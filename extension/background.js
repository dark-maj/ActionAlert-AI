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

// ---------- Snooze reminders (chrome.alarms + notifications) ----------

const SNOOZE_STORAGE_KEY = "aaSnoozes";
const SNOOZE_PREFIX = "aa-snooze:";

async function getSnoozes() {
  const stored = await chrome.storage.local.get({ [SNOOZE_STORAGE_KEY]: {} });
  return stored[SNOOZE_STORAGE_KEY] || {};
}

async function createSnooze({ when, subject, deadline, url }) {
  const whenMs = Number(when);
  if (!Number.isFinite(whenMs)) throw new Error("Invalid reminder time");
  const id = `${SNOOZE_PREFIX}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const snoozes = await getSnoozes();
  snoozes[id] = { subject: subject || "", deadline: deadline || null, url: url || "", when: whenMs };
  await chrome.storage.local.set({ [SNOOZE_STORAGE_KEY]: snoozes });
  await chrome.alarms.create(id, { when: Math.max(whenMs, Date.now() + 1000) });
  return { id, when: whenMs };
}

async function removeSnooze(id) {
  const snoozes = await getSnoozes();
  const info = snoozes[id];
  delete snoozes[id];
  await chrome.storage.local.set({ [SNOOZE_STORAGE_KEY]: snoozes });
  return info;
}

chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (!alarm.name.startsWith(SNOOZE_PREFIX)) return;
  const snoozes = await getSnoozes();
  const info = snoozes[alarm.name];
  if (!info) return;
  chrome.notifications.create(alarm.name, {
    type: "basic",
    iconUrl: chrome.runtime.getURL("icons/icon128.png"),
    title: "ActionAlert AI reminder",
    message: info.deadline ? `${info.subject}\nDeadline: ${info.deadline}` : info.subject || "Snoozed email",
    priority: 2,
    requireInteraction: true
  });
});

chrome.notifications.onClicked.addListener(async (notificationId) => {
  if (!notificationId.startsWith(SNOOZE_PREFIX)) return;
  const info = await removeSnooze(notificationId);
  chrome.notifications.clear(notificationId);
  if (info && info.url && info.url.startsWith("https://mail.google.com/")) {
    chrome.tabs.create({ url: info.url });
  }
});

chrome.notifications.onClosed.addListener((notificationId) => {
  if (notificationId.startsWith(SNOOZE_PREFIX)) removeSnooze(notificationId);
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message) return false;

  if (message.type === "WARM_UP") {
    warmUpBackend().then(() => sendResponse({ ok: true }));
    return true;
  }

  if (message.type === "SNOOZE") {
    createSnooze(message)
      .then((data) => sendResponse({ ok: true, data }))
      .catch((err) => sendResponse({ ok: false, error: err.message || "Could not set reminder" }));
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
